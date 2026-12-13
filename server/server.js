// Entry point: node server/server.js
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { makeGenerator } from './generate.js';

const env = process.env;
const port = Number(env.PORT || 3000);
const dataDir = env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url));
const model = env.FLIPNOTE_MODEL || 'claude-opus-5-5';
// AI flipbooks are on when an Anthropic API key is configured
const generator = env.ANTHROPIC_API_KEY ? makeGenerator({ model }) : null;

let app;
try {
  app = createApp({
    passcode: env.FLIPNOTE_PASSCODE || '',
    trustProxy: env.TRUST_PROXY !== '0',
    dbFile: join(dataDir, 'flipnote.db'),
    maxBooks: Number(env.MAX_BOOKS || 2000),
    sendsPerHour: Number(env.SENDS_PER_HOUR || 30),
    sendsPerMinute: Number(env.SENDS_PER_MINUTE || 6),
    generator,
    generateDaily: Number(env.AI_FLIPBOOKS_PER_DAY || 20),
    generatePerHour: Number(env.AI_FLIPBOOKS_PER_HOUR || 6),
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
  console.log(generator ? `AI flipbooks on (${model})` : 'AI flipbooks off (set ANTHROPIC_API_KEY to turn them on)');
  if (generator && !locked) console.warn('AI flipbooks are on without a passcode: anyone who can reach this server can spend your API credit.');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`${sig} received, shutting down`);
    close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
