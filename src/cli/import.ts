// `npm run import` - scan the configured source roots and update the catalog (repeatable, idempotent).
import { createContext } from '../server/context.ts';
import { importAll, summarize } from '../server/importer.ts';
import { closeAll } from '../server/db.ts';

const ctx = createContext();
const started = Date.now();
const report = await importAll(ctx, (s) => console.log(s));
console.log(summarize(report));
console.log(`Report: ${ctx.cfg.dataDir}/import-report.json  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
closeAll();