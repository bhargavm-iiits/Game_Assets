// `npm run repackage` - rebuild the download packages of every published version (e.g. after changing credits text).
// Packages are written to a temp file and renamed, so downloads in progress are never served a half-written ZIP.
import { createContext } from '../server/context.ts';
import { processVersion } from '../server/pipeline.ts';
import { closeAll } from '../server/db.ts';

const ctx = createContext();
const only = process.argv.slice(2);
const rows = ctx.db.prepare('SELECT a.slug, a.published_version_id AS v FROM assets a WHERE a.published_version_id IS NOT NULL ORDER BY a.slug').all() as { slug: string; v: string }[];
const rowsToDo = rows.filter((r) => !only.length || only.includes(r.slug));
const t0 = Date.now();
let n = 0;
for (const r of rowsToDo) {
  try {
    await processVersion(ctx, r.v);
    n++;
  } catch (e) {
    console.log(`failed ${r.slug}: ${(e as Error).message}`);
  }
}
console.log(`repackaged ${n}/${rowsToDo.length} assets in ${Math.round((Date.now() - t0) / 1000)}s`);
closeAll();