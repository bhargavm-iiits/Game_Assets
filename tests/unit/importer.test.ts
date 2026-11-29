import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixtureEnv, applyEnv } from '../helpers/env.ts';

applyEnv(fixtureEnv('unit-importer'));
const { createContext } = await import('../../src/server/context.ts');
const { importAll } = await import('../../src/server/importer.ts');
const ctx = createContext();
type Report = Awaited<ReturnType<typeof importAll>>;
let first: Report;

before(async () => {
  first = await importAll(ctx);
});

test('imports valid models with formats and previews', () => {
  const slugs = first.imported.map((i) => i.slug).sort();
  assert.deepEqual(slugs, [
    'analytics-pot', 'clay-pot', 'corn-common-rust', 'corn-gray-leaf-spot', 'corn-northern-leaf-blight', 'corn-smut', 'demo-crate',
    'integrity-pail', 'large-terrain', 'maize-plant', 'secret-seedling', 'unrenderable-sprout', 'watering-can',
  ]);
  const crate = first.imported.find((i) => i.slug === 'demo-crate')!;
  assert.deepEqual(crate.formats.sort(), ['glb', 'gltf', 'stl']);
  const rows = ctx.db.prepare('SELECT v.preview_file_id FROM assets a JOIN versions v ON v.id = a.published_version_id').all() as { preview_file_id: string | null }[];
  assert.ok(rows.every((r) => r.preview_file_id), 'every fixture has a web preview');
});

test('skips partial, LFS, unsupported and broken files with exact reasons', () => {
  const reasons = Object.fromEntries(first.skipped.map((s) => [s.path, s.reason]));
  assert.match(reasons['fixtures:broken/partial_tree.glb'], /Incomplete GLB/);
  assert.match(reasons['fixtures:broken/lfs_bush.glb'], /Git LFS pointer/);
  assert.match(reasons['fixtures:broken/greenhouse.blend'], /Unsupported format \.blend/);
  assert.match(reasons['fixtures:broken/hedge.glb.part'], /Incomplete download/);
  assert.match(reasons['fixtures:broken/missing_maps'], /Missing referenced file: nowhere\.bin/);
  assert.ok(!first.imported.some((i) => /lonely|cache/i.test(i.slug)), 'no asset from a texture alone or from cache folders');
});

test('reimport keeps stable URLs and creates no duplicates', async () => {
  const before = ctx.db.prepare('SELECT id, slug FROM assets ORDER BY slug').all();
  const second = await importAll(ctx);
  assert.equal(second.totals.new, 0);
  assert.equal(second.totals.updated, 0);
  assert.equal(second.totals.unchanged, 13);
  assert.deepEqual(ctx.db.prepare('SELECT id, slug FROM assets ORDER BY slug').all(), before);
  const versions = ctx.db.prepare('SELECT COUNT(*) AS n FROM versions').get() as { n: number };
  assert.equal(versions.n, 13);
});

test('glTF textures resolve by explicit reference, not by basename', () => {
  const a = ctx.db.prepare("SELECT published_version_id AS v FROM assets WHERE slug = 'demo-crate'").get() as { v: string };
  const tex = ctx.db.prepare("SELECT store_key FROM files WHERE version_id = ? AND name LIKE '%demo_crate_basecolor.png'").all(a.v) as { store_key: string }[];
  assert.equal(tex.length, 1);
  assert.equal(tex[0].store_key, 'src:fixtures:images:crate/textures/demo_crate_basecolor.png');
});

test('texture maps carry accurate labels; untextured models report none', () => {
  const row = (slug: string) => ctx.db.prepare('SELECT v.textures FROM assets a JOIN versions v ON v.id = a.published_version_id WHERE a.slug = ?').get(slug) as { textures: string };
  const crate = JSON.parse(row('demo-crate').textures);
  assert.equal(crate.length, 1);
  assert.equal(crate[0].label, 'Base color');
  assert.equal(crate[0].material, 'Demo Crate material');
  assert.deepEqual(JSON.parse(row('corn-smut').textures), []);
  const pot = JSON.parse(row('clay-pot').textures);
  assert.equal(pot[0].label, 'Base color (diffuse)');
});

test('the import report is written', () => {
  assert.ok(fs.existsSync(`${ctx.cfg.dataDir}/import-report.json`));
});