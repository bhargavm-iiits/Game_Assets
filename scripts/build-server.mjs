// Production build of the server, worker and import CLI into dist/ (dependencies stay external).
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', sourcemap: true, logLevel: 'warning' };
await build({ ...common, entryPoints: { server: path.join(root, 'src/server/index.ts'), worker: path.join(root, 'src/worker/index.ts'), import: path.join(root, 'src/cli/import.ts') }, outdir: path.join(root, 'dist') });
console.log('server built -> dist/server.js, dist/worker.js, dist/import.js');