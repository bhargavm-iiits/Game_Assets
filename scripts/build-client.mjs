// Bundles the browser code (three.js viewer is code-split and only loaded on asset pages)
// and copies the Draco decoder used by compressed GLB previews.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outdir = path.join(root, 'public/js');
fs.rmSync(outdir, { recursive: true, force: true });
await build({
  entryPoints: [path.join(root, 'src/client/main.ts'), path.join(root, 'src/client/admin.ts'), path.join(root, 'src/client/convert-page.ts')],
  bundle: true,
  splitting: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
  outdir,
  logLevel: 'warning',
});
const dracoSrc = path.join(root, 'node_modules/three/examples/jsm/libs/draco/gltf');
const dracoDst = path.join(root, 'public/draco');
fs.mkdirSync(dracoDst, { recursive: true });
for (const f of fs.readdirSync(dracoSrc)) fs.copyFileSync(path.join(dracoSrc, f), path.join(dracoDst, f));
console.log('client built -> public/js, draco decoder -> public/draco');