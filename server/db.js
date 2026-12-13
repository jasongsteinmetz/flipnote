// SQLite storage using Node's built-in node:sqlite (no native modules to compile).
// Two tables mirror the artifact database: books/<id> (full flipbook) and flips/<id> (mailbox index).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file, { maxBooks = 2000 } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, created INTEGER NOT NULL, doc TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS flips (id TEXT PRIMARY KEY, created INTEGER NOT NULL, doc TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS flips_created ON flips(created DESC);
    CREATE INDEX IF NOT EXISTS books_created ON books(created);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
  `);

  const q = {
    insBook: db.prepare('INSERT INTO books (id, created, doc) VALUES (?, ?, ?)'),
    insFlip: db.prepare('INSERT INTO flips (id, created, doc) VALUES (?, ?, ?)'),
    getBook: db.prepare('SELECT doc FROM books WHERE id = ?'),
    list: db.prepare('SELECT id, doc FROM flips ORDER BY created DESC, id DESC LIMIT ?'),
    count: db.prepare('SELECT COUNT(*) n FROM books'),
    oldest: db.prepare('SELECT id FROM books ORDER BY created ASC LIMIT ?'),
    delBook: db.prepare('DELETE FROM books WHERE id = ?'),
    delFlip: db.prepare('DELETE FROM flips WHERE id = ?'),
    getMeta: db.prepare('SELECT v FROM meta WHERE k = ?'),
    setMeta: db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING'),
    ping: db.prepare('SELECT 1 ok'),
    bump: db.prepare('INSERT INTO counters (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n'),
    unbump: db.prepare('UPDATE counters SET n = MAX(n - 1, 0) WHERE k = ?'),
  };

  return {
    /** Stores a new flipbook; ids are server-made, so nothing can be overwritten. */
    send(id, book, flip) {
      db.exec('BEGIN IMMEDIATE');
      try {
        q.insBook.run(id, book.created, JSON.stringify(book));
        q.insFlip.run(id, flip.created, JSON.stringify(flip));
        // keep the disk bounded: drop the oldest flipbooks past maxBooks
        const over = Number(q.count.get().n) - maxBooks;
        if (over > 0) for (const r of q.oldest.all(over)) { q.delBook.run(r.id); q.delFlip.run(r.id); }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    book(id) {
      const r = q.getBook.get(id);
      return r ? JSON.parse(r.doc) : null;
    },
    mailbox(limit = 60) {
      return q.list.all(limit).map((r) => ({ id: r.id, ...JSON.parse(r.doc) }));
    },
    meta(k, make) {
      const r = q.getMeta.get(k);
      if (r) return r.v;
      q.setMeta.run(k, make());
      return q.getMeta.get(k).v;
    },
    /** Adds one to a counter unless that would pass limit; returns true if it was counted. */
    take(k, limit) {
      if (Number(q.bump.get(k).n) <= limit) return true;
      q.unbump.run(k);
      return false;
    },
    give(k) { q.unbump.run(k); },
    ping: () => q.ping.get().ok === 1,
    close: () => db.close(),
  };
}
