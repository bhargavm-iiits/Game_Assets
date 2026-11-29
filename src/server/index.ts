import type { Server } from 'node:http';
import { createContext } from './context.ts';
import { createApp } from './app.ts';
import { startWorker, type WorkerHandle } from './jobs.ts';
import { purgeOldEvents } from './analytics.ts';
import { importAll, summarize } from './importer.ts';
import { closeAll } from './db.ts';

async function main(): Promise<void> {
  const ctx = createContext();
  const { cfg } = ctx;
  if (process.env.FORMROOM_IMPORT_ON_START === '1') {
    const report = await importAll(ctx, (s) => console.log(s));
    console.log(summarize(report));
  }
  purgeOldEvents(ctx);
  setInterval(() => purgeOldEvents(ctx), 6 * 3600_000).unref();
  const app = createApp(ctx);
  const server: Server = app.listen(cfg.port, () => {
    console.log(`MyAssets running at http://localhost:${cfg.port}  (data: ${cfg.dataDir})`);
    if (!cfg.production && cfg.ownerPassword === 'formroom-owner') console.log('Owner password (local default): formroom-owner  -> set FORMROOM_OWNER_PASSWORD to change it');
  });
  server.requestTimeout = 0; // large uploads/downloads
  let worker: WorkerHandle | null = null;
  if (cfg.inprocessWorker) worker = startWorker(ctx, { log: (s) => console.log(s) });
  const shutdown = async () => {
    console.log('Shutting down...');
    server.close();
    server.closeAllConnections();
    await worker?.stop();
    closeAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});