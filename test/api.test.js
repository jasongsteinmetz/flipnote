import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

const PASS = 'test-passcode';
let app, base;

before(async () => {
  app = createApp({ passcode: PASS, sendsPerMinute: 1000, sendsPerHour: 1000, log: { error() {} } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

const json = (method, path, body, headers = {}) => fetch(base + path, {
  method,
  headers: { 'content-type': 'application/json', ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const book = (over = {}) => ({
  from: 'Ana', to: 'Ben', note: 'hi', fps: 8,
  frames: [{ t: 'one', s: [{ c: '#24252F', w: 3, p: '0a0b0c0d' }] }, { t: '', s: [] }],
  ...over,
});
async function login() {
  const r = await json('POST', '/api/session', { passcode: PASS });
  assert.equal(r.status, 200);
  return r.headers.get('set-cookie').split(';')[0];
}

test('health and page', async () => {
  assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true });
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'sha256-/);
  assert.match(await r.text(), /<title>Flipnote/);
  assert.equal((await fetch(base + '/server/app.js')).status, 404);
});

test('mailbox and sending need the passcode', async () => {
  assert.deepEqual(await (await fetch(base + '/api/session')).json(), { locked: true, authed: false, generate: false });
  assert.equal((await fetch(base + '/api/flips')).status, 401);
  assert.equal((await fetch(base + '/api/events')).status, 401);
  assert.equal((await json('POST', '/api/books', book())).status, 401);
  assert.equal((await json('POST', '/api/session', { passcode: 'nope' })).status, 401);
});

test('send, list and open by link', async () => {
  const c = await login();
  assert.match(c, /^fn_auth=/);
  const r = await json('POST', '/api/books', book(), { cookie: c });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  assert.match(id, /^[a-z0-9]{20,}$/);

  const { flips } = await (await fetch(base + '/api/flips', { headers: { cookie: c } })).json();
  assert.equal(flips[0].id, id);
  assert.equal(flips[0].pages, 2);
  assert.equal(flips[0].thumb.s[0].c, '#24252f');

  // a link opens without the passcode
  const got = await (await fetch(base + '/api/books/' + id)).json();
  assert.equal(got.book.from, 'Ana');
  assert.equal(got.book.frames.length, 2);
  assert.equal((await fetch(base + '/api/books/doesnotexist0000')).status, 404);
  assert.equal((await fetch(base + '/api/books/..%2F..%2Fetc')).status, 404);
});

test('server-side validation', async () => {
  const c = await login();
  const bad = async (over, re) => {
    const r = await json('POST', '/api/books', book(over), { cookie: c });
    assert.equal(r.status, 400, JSON.stringify(over).slice(0, 80));
    assert.match((await r.json()).error, re);
  };
  await bad({ from: '' }, /From is required/);
  await bad({ to: 'x'.repeat(31) }, /too long/);
  await bad({ to: 'a‮b' }, /aren't allowed/);
  await bad({ note: 'n'.repeat(201) }, /too long/);
  await bad({ fps: 40 }, /Speed/);
  await bad({ frames: [] }, /at least one page/);
  await bad({ frames: [{ t: '', s: [{ c: 'red', w: 3, p: '' }] }] }, /colour/);
  await bad({ frames: [{ t: '', s: [{ c: '#000000', w: 3, p: '0a0' }] }] }, /points/);
  await bad({ frames: [{ t: '', s: [{ c: '#000000', w: 3, p: 'ZZZZ' }] }] }, /points/);
  await bad({ frames: [{ t: '<b>'.repeat(20), s: [] }] }, /too long/);
  // ~250 KB of strokes: over the 240 KB limit
  const big = Array.from({ length: 30 }, () => ({ t: '', s: [{ c: '#000000', w: 3, p: 'a0a0'.repeat(2100) }] }));
  await bad({ frames: big }, /too big/);
  // unknown fields are dropped, not stored
  const r = await json('POST', '/api/books', book({ admin: true, frames: [{ t: 'x', s: [], evil: 1 }] }), { cookie: c });
  const { id } = await r.json();
  const got = (await (await fetch(base + '/api/books/' + id)).json()).book;
  assert.equal(got.admin, undefined);
  assert.equal(got.frames[0].evil, undefined);
});

test('body size, content type and cross-site checks', async () => {
  const c = await login();
  assert.equal((await json('POST', '/api/books', 'x'.repeat(400 * 1024), { cookie: c })).status, 413);
  const r = await fetch(base + '/api/books', { method: 'POST', headers: { cookie: c, 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
  assert.equal((await json('POST', '/api/books', book(), { cookie: c, origin: 'https://evil.example' })).status, 403);
});

test('live updates over server-sent events', async () => {
  const c = await login();
  const ac = new AbortController();
  const r = await fetch(base + '/api/events', { headers: { cookie: c }, signal: ac.signal });
  assert.equal(r.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = r.body.getReader();
  await json('POST', '/api/books', book({ to: 'Live' }), { cookie: c });
  let text = '';
  while (!text.includes('event: flip')) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /"to":"Live"/);
  ac.abort();
});

test('send rate limit', async () => {
  const lim = createApp({ passcode: '', log: { error() {} } });
  await new Promise((r) => lim.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${lim.server.address().port}/api/books`;
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(book()) })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 201, 429, 429]);
  await lim.close();
});
