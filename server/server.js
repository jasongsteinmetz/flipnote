// Entry point: node server/server.js
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const env = process.env;
const port = Number(env.PORT || 3000);
const dataDir = env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url));

let app;
try {
  app = createApp({
    passcode: env.FLIPNOTE_PASSCODE || '',
    trustProxy: env.TRUST_PROXY !== '0',
    dbFile: join(dataDir, 'flipnote.db'),
    maxBooks: Number(env.MAX_BOOKS || 2000),
    sendsPerHour: Number(env.SENDS_PER_HOUR || 30),
    sendsPerMinute: Number(env.SENDS_PER_MINUTE || 6),
  });
} catch (e) {
  if (e.code === 'ERR_SQLITE_ERROR' || e.code === 'EACCES') {
    console.error(`Cannot open the database in ${dataDir}: ${e.message}.`);
    console.error(`In Docker, make sure the mounted data folder exists and is writable by uid ${process.getuid?.() ?? 1000} (e.g. sudo chown 1000:1000 data).`);
    process.exit(1);
  }
  throw e;
}
const { server, locked, close } = app;

server.listen(port, () => {
  console.log(`Flipnote listening on :${port} (data in ${dataDir})`);
  if (!locked) console.warn('FLIPNOTE_PASSCODE is not set: anyone who can reach this server can send and read the mailbox.');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`${sig} received, shutting down`);
    close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
