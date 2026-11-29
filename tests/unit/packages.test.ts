import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureEnv, applyEnv } from '../helpers/env.ts';
import { readZip } from '../helpers/zip.ts';
import { CHECKER } from '../fixtures/make-fixtures.ts';

applyEnv(fixtureEnv('unit-packages'));
const { createContext } = await import('../../src/server/context.ts');
const { importAll } = await import('../../src/server/importer.ts');
const ctx = createContext();

before(async () => {
  await importAll(ctx);
});

async function pkg(slug: string, format: string): Promise<Map<string, Buffer>> {
  const r = ctx.db.prepare('SELECT p.store_key FROM assets a JOIN packages p ON p.version_id = a.published_version_id WHERE a.slug = ? AND p.format = ?').get(slug, format) as { store_key: string } | undefined;
  assert.ok(r, `package ${slug}/${format} exists`);
  return readZip(ctx.storage.resolvePath(r.store_key)!);
}

test('GLB package: model, extracted original maps, credits and readme', async () => {
  const z = await pkg('demo-crate', 'glb');
  const names = [...z.keys()].sort();
  assert.deepEqual(names, ['demo-crate-glb/CREDITS.txt', 'demo-crate-glb/Demo_Crate.glb', 'demo-crate-glb/README.txt', 'demo-crate-glb/textures/00_checker_basecolor.png']);
  assert.equal(z.get('demo-crate-glb/Demo_Crate.glb')!.toString('latin1', 0, 4), 'glTF');
  assert.ok(z.get('demo-crate-glb/textures/00_checker_basecolor.png')!.equals(CHECKER), 'embedded map is extracted byte-for-byte');
  assert.match(z.get('demo-crate-glb/CREDITS.txt')!.toString(), /License: CC0-1\.0/);
});

test('glTF package preserves dependency paths and uses the explicitly referenced texture', async () => {
  const z = await pkg('demo-crate', 'gltf');
  const gltf = JSON.parse(z.get('demo-crate-gltf/Demo_Crate.gltf')!.toString());
  for (const uri of [gltf.buffers[0].uri, gltf.images[0].uri]) assert.ok(z.has(`demo-crate-gltf/${uri}`), `${uri} resolves inside the package`);
  assert.ok(z.get('demo-crate-gltf/textures/demo_crate_basecolor.png')!.equals(CHECKER), 'not the same-named magenta texture');
});

test('STL package is geometry only and says so', async () => {
  const z = await pkg('demo-crate', 'stl');
  assert.deepEqual([...z.keys()].sort(), ['demo-crate-stl/CREDITS.txt', 'demo-crate-stl/Demo_Crate.stl', 'demo-crate-stl/README.txt']);
  assert.match(z.get('demo-crate-stl/README.txt')!.toString(), /geometry only/);
});

test('OBJ package includes its MTL and referenced map', async () => {
  const z = await pkg('clay-pot', 'obj');
  assert.ok(z.has('clay-pot-obj/clay_pot.obj') && z.has('clay-pot-obj/clay_pot.mtl') && z.has('clay-pot-obj/clay_pot_diffuse.png'));
});

test('no package is built for an asset without recorded rights', () => {
  const r = ctx.db.prepare("SELECT COUNT(*) AS n FROM assets a JOIN packages p ON p.version_id = a.published_version_id WHERE a.slug = 'secret-seedling'").get() as { n: number };
  assert.equal(r.n, 0);
  const a = ctx.db.prepare("SELECT visibility, license FROM assets WHERE slug = 'secret-seedling'").get() as { visibility: string; license: string };
  assert.equal(a.visibility, 'local');
  assert.equal(a.license, 'Not recorded');
});