// Flipnote HTTP server: serves index.html and a small JSON API.
import http from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openDb } from './db.js';
import { validateSend, validateFrames, validateMessage, Invalid } from './validate.js';
import { PAGES, MESSAGE_MAX, GenerateError } from './generate.js';

const ID = /^[a-z0-9]{12,32}$/;
const COOKIE = 'fn_auth';
const MAX_BODY = 320 * 1024;

export function createApp(opts = {}) {
  const cfg = {
    passcode: opts.passcode ?? '',
    trustProxy: opts.trustProxy ?? true,
    dbFile: opts.dbFile ?? ':memory:',
    maxBooks: opts.maxBooks ?? 2000,
    sendsPerHour: opts.sendsPerHour ?? 30,
    sendsPerMinute: opts.sendsPerMinute ?? 6,
    generator: opts.generator ?? null, // async ({ message, pages, onProgress, signal }) => { fps, frames }
    generateDaily: opts.generateDaily ?? 20, // AI flipbooks per day, whole server
    generatePerHour: opts.generatePerHour ?? 6, // per visitor address
    htmlFile: opts.htmlFile ?? new URL('../index.html', import.meta.url),
    log: opts.log ?? console,
  };
  const db = openDb(cfg.dbFile, { maxBooks: cfg.maxBooks });
  const locked = cfg.passcode.length > 0;

  // ---- page + content security policy (the inline script is allowed by hash) ----
  // browsers hash inline scripts after turning CRLF into LF, so serve LF (a Windows checkout may have CRLF)
  const html = readFileSync(cfg.htmlFile, 'utf8').replace(/\r\n?/g, '\n');
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  const csp = [
    "default-src 'self'",
    `script-src ${hashes.join(' ') || "'none'"}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "media-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  const pageHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': csp,
  };

  // ---- passcode session: a stateless HMAC cookie that changes when the passcode does ----
  const key = db.meta('cookie_key', () => randomBytes(32).toString('hex'));
  const token = createHmac('sha256', key).update('flipnote-v1:' + cfg.passcode).digest('base64url');
  const same = (a, b) => {
    const x = createHash('sha256').update(String(a)).digest();
    const y = createHash('sha256').update(String(b)).digest();
    return timingSafeEqual(x, y);
  };
  const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => {
    const i = c.indexOf('=');
    return [c.slice(0, i), c.slice(i + 1)];
  }));
  const authed = (req) => !locked || same(cookies(req)[COOKIE] || '', token);
  const https = (req) => cfg.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const cookie = (req, value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https(req) ? '; Secure' : ''}`;

  // ---- client address (NPMplus sets X-Real-IP and X-Forwarded-For) ----
  const ip = (req) => {
    if (cfg.trustProxy) {
      const real = req.headers['x-real-ip'];
      if (typeof real === 'string' && real) return real.trim();
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
    }
    return req.socket.remoteAddress || '?';
  };

  // ---- fixed-window rate limits per address ----
  const buckets = new Map();
  const limit = (name, req, max, windowMs) => {
    const k = name + '|' + ip(req);
    const now = Date.now();
    let b = buckets.get(k);
    if (!b || now >= b.reset) buckets.set(k, (b = { n: 0, reset: now + windowMs }));
    b.n++;
    return b.n <= max ? 0 : Math.ceil((b.reset - now) / 1000);
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (now >= b.reset) buckets.delete(k);
  }, 60_000);
  sweep.unref();

  // ---- live mailbox via server-sent events ----
  const streams = new Set();
  const heartbeat = setInterval(() => { for (const s of streams) s.write(': hb\n\n'); }, 25_000);
  heartbeat.unref();
  const announce = (flip) => {
    const msg = `event: flip\ndata: ${JSON.stringify(flip)}\n\n`;
    for (const s of streams) s.write(msg);
  };

  // ---- helpers ----
  const base = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  };
  const send = (res, status, body, headers = {}) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      ...base,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(data);
  };
  const tooMany = (res, wait) => send(res, 429, { error: 'Too many requests. Try again in a little while.' }, { 'retry-after': String(wait) });
  const readJson = (req) => new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(Object.assign(new Error('Send JSON'), { status: 415 }));
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BODY) return reject(Object.assign(new Error('That is too big to send.'), { status: 413 }));
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('That is too big to send.'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { reject(Object.assign(new Error('The request was malformed'), { status: 400 })); }
    });
    req.on('error', reject);
  });
  // a browser always sends Origin on cross-site POSTs; refuse ones that don't match this host
  const sameOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      const host = (cfg.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
      return new URL(o).host === host;
    } catch { return false; }
  };
  const newId = () => Date.now().toString(36) + [...randomBytes(14)].map((b) => (b % 36).toString(36)).join('');

  // ---- routes ----
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const m = req.method;

    if (path === '/health') {
      try { return send(res, 200, { ok: db.ping() }); } catch { return send(res, 503, { ok: false }); }
    }

    if ((path === '/' || path === '/index.html') && (m === 'GET' || m === 'HEAD')) {
      res.writeHead(200, { ...base, ...pageHeaders });
      return res.end(m === 'HEAD' ? undefined : html);
    }

    if (!path.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    if (m !== 'GET' && m !== 'HEAD' && !sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });

    if (path === '/api/session') {
      if (m === 'GET') return send(res, 200, { locked, authed: authed(req), generate: !!cfg.generator });
      if (m === 'POST') {
        const wait = limit('login', req, 8, 15 * 60_000);
        if (wait) return tooMany(res, wait);
        const body = await readJson(req);
        if (!locked) return send(res, 200, { locked, authed: true, generate: !!cfg.generator });
        if (typeof body?.passcode !== 'string' || !same(body.passcode, cfg.passcode)) return send(res, 401, { error: 'That passcode is not right.' });
        return send(res, 200, { locked, authed: true, generate: !!cfg.generator }, { 'set-cookie': cookie(req, token, 60 * 60 * 24 * 365) });
      }
      if (m === 'DELETE') return send(res, 200, { locked, authed: !locked, generate: !!cfg.generator }, { 'set-cookie': cookie(req, '', 0) });
    }

    if (path === '/api/flips' && m === 'GET') {
      if (!authed(req)) return send(res, 401, { error: 'Enter the passcode to open the mailbox.' });
      return send(res, 200, { flips: db.mailbox(60) });
    }

    if (path === '/api/events' && m === 'GET') {
      if (!authed(req)) return send(res, 401, { error: 'Enter the passcode to open the mailbox.' });
      if (streams.size >= 500) return send(res, 503, { error: 'Too many open mailboxes' });
      res.writeHead(200, {
        ...base,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no', // tells nginx (NPMplus) not to buffer the stream
        connection: 'keep-alive',
      });
      res.write('retry: 5000\n: open\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }

    const bm = path.match(/^\/api\/books\/([^/]+)$/);
    if (bm && m === 'GET') {
      // anyone with a link can watch it; ids are long and random, and lookups are rate-limited
      const wait = limit('read', req, 120, 60_000);
      if (wait) return tooMany(res, wait);
      const id = bm[1];
      const book = ID.test(id) ? db.book(id) : null;
      if (!book) return send(res, 404, { error: 'That flipbook could not be found.' });
      return send(res, 200, { id, book });
    }

    if (path === '/api/books' && m === 'POST') {
      if (!authed(req)) return send(res, 401, { error: 'Enter the passcode to send flipbooks.' });
      const wait = limit('send-min', req, cfg.sendsPerMinute, 60_000) || limit('send-hour', req, cfg.sendsPerHour, 60 * 60_000);
      if (wait) return tooMany(res, wait);
      const { book, flip } = validateSend(await readJson(req));
      const id = newId();
      db.send(id, book, flip);
      announce({ id, ...flip });
      return send(res, 201, { id });
    }

    // AI flipbook: a message in, pages out. The reply is newline-delimited JSON so the page can
    // show progress: {"progress":n,"pages":N} lines, then {"book":{fps,frames}} or {"error":"..."}.
    if (path === '/api/generate' && m === 'POST') {
      if (!cfg.generator) return send(res, 404, { error: 'AI flipbooks are not set up on this server.' });
      if (!authed(req)) return send(res, 401, { error: 'Enter the passcode to make AI flipbooks.' });
      const wait = limit('generate', req, cfg.generatePerHour, 60 * 60_000);
      if (wait) return tooMany(res, wait);
      const body = await readJson(req);
      const message = validateMessage(body?.message, MESSAGE_MAX);
      const pages = Number.isInteger(body?.pages) && body.pages >= PAGES.min && body.pages <= PAGES.max ? body.pages : PAGES.default;
      const day = 'generate:' + new Date().toISOString().slice(0, 10);
      if (!db.take(day, cfg.generateDaily)) return send(res, 429, { error: "Today's AI flipbooks are used up. Try again tomorrow, or draw one by hand." });

      res.writeHead(200, { ...base, 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      const line = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); }); // the visitor left: stop paying for it
      const keepAlive = setInterval(() => line({ wait: true }), 10_000); // keeps the proxy from timing out
      line({ progress: 0, pages });
      try {
        const out = await cfg.generator({ message, pages, signal: ac.signal, onProgress: (n) => line({ progress: n, pages }) });
        line({ book: { fps: out.fps, frames: validateFrames(out.frames) } });
      } catch (e) {
        if (e instanceof GenerateError && e.status === 503) db.give(day); // nothing was drawn or billed
        if (!(e instanceof GenerateError) && !ac.signal.aborted) cfg.log.error(e);
        line({ error: e instanceof GenerateError || e instanceof Invalid ? e.message : 'Something went wrong while drawing. Try again.' });
      } finally {
        clearInterval(keepAlive);
        res.end();
      }
      return;
    }

    return send(res, m === 'GET' ? 404 : 405, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      if (e instanceof Invalid) return send(res, 400, { error: e.message });
      if (e.status) return send(res, e.status, { error: e.message });
      cfg.log.error(e);
      send(res, 500, { error: 'Something went wrong on the server.' });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(sweep);
    for (const s of streams) s.end();
    db.close();
  });
  const close = () => new Promise((r) => {
    for (const s of streams) s.end();
    server.close(() => r());
    server.closeAllConnections?.();
  });
  return { server, db, locked, close };
}
