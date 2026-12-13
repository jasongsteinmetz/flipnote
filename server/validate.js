// Server-side checks for a flipbook sent from the client.
// Everything is rebuilt from whitelisted fields; nothing from the request is stored as-is.

export const LIMITS = {
  name: 30,          // matches the From / To inputs
  note: 200,         // matches the note textarea
  caption: 40,       // matches the caption input
  indexNote: 80,     // note length kept in the mailbox index
  frames: 300,
  strokes: 2000,     // per page
  points: 200000,    // encoded chars per stroke
  bytes: 240 * 1024, // serialised frames, same limit the client shows
};

// C0/C1 controls, zero-width and bidi override characters
const BAD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤⁦-⁩﻿]/;
const NEWLINE = /[\n\r\t]/;
const HEX = /^#[0-9a-f]{6}$/i;
const B36 = /^[0-9a-z]*$/;

class Invalid extends Error {}
const fail = (m) => { throw new Invalid(m); };
const len = (s) => [...s].length;

function text(v, field, max, { required = false, multiline = false } = {}) {
  if (v == null) v = '';
  if (typeof v !== 'string') fail(`${field} must be text`);
  const s = v.normalize('NFC').trim();
  if (required && !s) fail(`${field} is required`);
  if (len(s) > max) fail(`${field} is too long (max ${max})`);
  if (BAD.test(s) || (!multiline && NEWLINE.test(s))) fail(`${field} has characters that aren't allowed`);
  return s;
}

function frame(f, i) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) fail(`page ${i + 1} is malformed`);
  if (!Array.isArray(f.s)) fail(`page ${i + 1} has no strokes list`);
  if (f.s.length > LIMITS.strokes) fail(`page ${i + 1} has too many strokes`);
  return {
    t: text(f.t, `caption on page ${i + 1}`, LIMITS.caption),
    s: f.s.map((s) => {
      if (!s || typeof s !== 'object') fail(`page ${i + 1} has a malformed stroke`);
      const c = s.c === 'e' ? 'e' : typeof s.c === 'string' && HEX.test(s.c) ? s.c.toLowerCase() : fail(`page ${i + 1} has a bad colour`);
      const w = typeof s.w === 'number' && Number.isFinite(s.w) && s.w >= 0.5 && s.w <= 40 ? Math.round(s.w * 100) / 100 : fail(`page ${i + 1} has a bad line width`);
      const p = typeof s.p === 'string' && s.p.length <= LIMITS.points && s.p.length % 4 === 0 && B36.test(s.p) ? s.p : fail(`page ${i + 1} has bad stroke points`);
      return { c, w, p };
    }),
  };
}

/** Returns { book, flip } ready to store, or throws Invalid with a user-facing message. */
export function validateSend(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('The request was malformed');
  const from = text(body.from, 'From', LIMITS.name, { required: true });
  const to = text(body.to, 'To', LIMITS.name, { required: true });
  const note = text(body.note, 'Note', LIMITS.note, { multiline: true });
  const fps = Number.isInteger(body.fps) && body.fps >= 2 && body.fps <= 16 ? body.fps : fail('Speed must be 2 to 16 pages a second');
  const frames = validateFrames(body.frames);
  const created = Date.now();
  return {
    book: { from, to, note, fps, frames, created },
    flip: { from, to, note: [...note].slice(0, LIMITS.indexNote).join(''), created, pages: frames.length, thumb: frames[0] },
  };
}

export function validateFrames(list) {
  if (!Array.isArray(list) || !list.length) fail('A flipbook needs at least one page');
  if (list.length > LIMITS.frames) fail(`A flipbook can have at most ${LIMITS.frames} pages`);
  const frames = list.map(frame);
  if (JSON.stringify(frames).length > LIMITS.bytes) fail('This flipbook is too big to send. Try fewer pages or simpler drawings.');
  return frames;
}

/** The message someone types for an AI-made flipbook. */
export function validateMessage(v, max) {
  return text(v, 'Message', max, { required: true, multiline: true });
}

export { Invalid };
