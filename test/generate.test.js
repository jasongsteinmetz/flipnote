import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { shapeToStroke, toBook, GenerateError } from '../server/generate.js';

const quiet = { error() {}, log() {} };

test('shape strings become strokes', () => {
  const l = shapeToStroke('L graphite fine 10 20 20 30');
  assert.deepEqual(l, { c: '#24252f', w: 3, p: '1428283c' }); // (10,20) (20,30) at 0.25 px, base36
  // long straight segments get both ends pinned so corners stay sharp after smoothing
  assert.equal(shapeToStroke('L graphite fine 0 0 100 0').p.length, 16);
  const c = shapeToStroke('C red bold 0 0 10 0 10 10');
  assert.equal(c.c, '#c23b2c');
  assert.equal(c.w, 7);
  assert.equal(c.p.length, 16); // closed: first point repeated
  const e = shapeToStroke('E blue fine 160 120 20 20');
  assert.ok(e.p.length >= 13 * 4);
  // out-of-page points are clamped, not dropped
  assert.ok(shapeToStroke('L green fine -50 10 400 300'));
  for (const bad of ['', 'X graphite fine 1 2 3 4', 'L purple fine 1 2 3 4', 'L graphite huge 1 2 3 4', 'L graphite fine 1 2 3', 'E graphite fine 1 2 3', 'L graphite fine 1 2 a 4', 'E red fine 10 10 0 5', 42]) {
    assert.equal(shapeToStroke(bad), null, String(bad));
  }
});

test('toBook trims to the page count and drops bad shapes', () => {
  const out = { fps: 30, frames: Array.from({ length: 14 }, (_, i) => ({ caption: 'hi\u0007 there ' + i, shapes: ['E graphite fine 160 60 18 18', 'nonsense'] })) };
  const book = toBook(out, 12);
  assert.equal(book.frames.length, 12);
  assert.equal(book.fps, 16);
  assert.equal(book.frames[0].s.length, 1);
  assert.equal(book.frames[0].t, 'hi  there 0');
  assert.throws(() => toBook({ fps: 6, frames: [{ caption: '', shapes: ['bad'] }] }, 8), /empty/);
});

async function start(opts) {
  const app = createApp({ passcode: 'pw', log: quiet, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ passcode: 'pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const gen = (body, c = cookie) => fetch(base + '/api/generate', { method: 'POST', headers: { 'content-type': 'application/json', cookie: c }, body: JSON.stringify(body) });
  const lines = async (r) => (await r.text()).trim().split('\n').map((l) => JSON.parse(l));
  return { app, base, cookie, gen, lines };
}

test('generation is off without a generator', async () => {
  const s = await start({});
  assert.equal((await (await fetch(s.base + '/api/session')).json()).generate, false);
  assert.equal((await s.gen({ message: 'hi' })).status, 404);
  await s.app.close();
});

test('generate streams progress then the book', async () => {
  let asked;
  const generator = async ({ message, pages, onProgress }) => {
    asked = { message, pages };
    for (let i = 1; i <= pages; i++) onProgress(i);
    return toBook({ fps: 6, frames: Array.from({ length: pages }, () => ({ caption: 'Happy birthday', shapes: ['E graphite fine 160 60 18 18'] })) }, pages);
  };
  const s = await start({ generator });
  assert.equal((await (await fetch(s.base + '/api/session', { headers: { cookie: s.cookie } })).json()).generate, true);
  assert.equal((await s.gen({ message: 'hi' }, '')).status, 401);
  assert.equal((await s.gen({ message: '' })).status, 400);
  assert.equal((await s.gen({ message: 'x'.repeat(201) })).status, 400);

  const r = await s.gen({ message: 'Happy birthday Mom!', pages: 8 });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /ndjson/);
  const out = await s.lines(r);
  assert.deepEqual(asked, { message: 'Happy birthday Mom!', pages: 8 });
  assert.deepEqual(out[0], { progress: 0, pages: 8 });
  assert.equal(out.filter((o) => 'progress' in o).length, 9);
  const { book } = out.at(-1);
  assert.equal(book.fps, 6);
  assert.equal(book.frames.length, 8);
  assert.equal(book.frames[0].t, 'Happy birthday');

  // out-of-range page counts fall back to the default (12)
  await s.lines(await s.gen({ message: 'hi', pages: 40 }));
  assert.equal(asked.pages, 12);
  await s.app.close();
});

test('daily cap, refunds when nothing was billed, and errors as lines', async () => {
  let mode = 'ok';
  const generator = async ({ pages }) => {
    if (mode === 'down') throw new GenerateError('The drawing service is busy. Try again in a minute.', 503);
    if (mode === 'refuse') throw new GenerateError('That message could not be drawn. Try different words.', 422);
    return toBook({ fps: 6, frames: [{ caption: '', shapes: ['E graphite fine 160 60 18 18'] }] }, pages);
  };
  const s = await start({ generator, generateDaily: 2, generatePerHour: 100 });

  mode = 'down';
  let out = await s.lines(await s.gen({ message: 'a' }));
  assert.match(out.at(-1).error, /busy/);
  mode = 'refuse';
  out = await s.lines(await s.gen({ message: 'b' }));
  assert.match(out.at(-1).error, /could not be drawn/);
  mode = 'ok';
  out = await s.lines(await s.gen({ message: 'c' }));
  assert.ok(out.at(-1).book); // the 503 was refunded, the refusal was not: this is #2
  const r = await s.gen({ message: 'd' });
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /used up/);
  await s.app.close();
});

test('per-visitor generate limit', async () => {
  const generator = async ({ pages }) => toBook({ fps: 6, frames: [{ caption: '', shapes: ['E graphite fine 1 1 1 1'] }] }, pages);
  const s = await start({ generator, generatePerHour: 2 });
  const codes = [];
  for (let i = 0; i < 3; i++) { const r = await s.gen({ message: 'hi' }); codes.push(r.status); await r.text(); }
  assert.deepEqual(codes, [200, 200, 429]);
  await s.app.close();
});
