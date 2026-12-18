import { loadConfig } from './config.js';
import { createStore } from './store.js';
import { createBrain } from './brain.js';
import { createTts } from './tts.js';
import { createOutbox } from './outbox.js';
import { createApp } from './app.js';
import { createJobs } from './jobs.js';
import { createDues } from './dues.js';
import { ESSENTIAL_LINES } from './lines.js';
import { log } from './log.js';

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error(e.message); process.exit(1); }
const store = createStore(cfg), brain = createBrain(cfg), tts = createTts(cfg);
store.dues = createDues({ cfg, store });
const outbox = createOutbox({ cfg, store, brain });

for (let i = 1; ; i++) {
  try { await store.migrate(); break; } catch (err) {
    if (i === 15) { log.error('database_unreachable', { err }); process.exit(1); }
    await new Promise((r) => setTimeout(r, 2000));
  }
}
if ((await tts.missingLines()).length) {
  log.info('building_recordings');
  await tts.buildLines().catch((err) => log.error('recordings_failed', { err }));
  const still = (await tts.missingLines()).filter((c) => ESSENTIAL_LINES.includes(c));
  if (still.length) log.error('essential_recordings_missing', { still, fix: 'npm run build-lines' });
}

const { server, sessions, drain } = createApp({ cfg, store, brain, tts, outbox });
const jobs = createJobs({ cfg, store, tts, sessions });
server.listen(cfg.port, () => log.info('ready', { port: cfg.port, mode: cfg.call.answerMode, brain: cfg.brain.mode }));
outbox.start();
jobs.start();

let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  log.info('stopping');
  jobs.stop();
  await drain();
  outbox.stop();
  await store.pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('unhandledRejection', (err) => log.error('unhandled', { err }));
