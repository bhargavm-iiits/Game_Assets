// Standalone processing worker: `npm run worker` (set FORMROOM_INPROCESS_WORKER=0 on the web process).
import { createContext } from '../server/context.ts';
import { startWorker } from '../server/jobs.ts';
import { closeAll } from '../server/db.ts';

const ctx = createContext();
console.log(`[worker] started; database ${ctx.cfg.dbPath}`);
const w = startWorker(ctx, { log: (s) => console.log(s) });
const stop = async () => {
  await w.stop();
  closeAll();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {
  const counts = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all() as { status: string; n: number }[];
  console.log(`[worker] jobs: ${counts.map((c) => `${c.status}=${c.n}`).join(' ') || 'none'}`);
}, 60_000).unref();