import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixtureEnv, applyEnv } from '../helpers/env.ts';

const env = fixtureEnv('unit-jobs');
applyEnv(env);
const { createContext } = await import('../../src/server/context.ts');
const { enqueueProcess, runOneJob, recoverStaleJobs } = await import('../../src/server/jobs.ts');
const { publishVersion } = await import('../../src/server/pipeline.ts');
const { newId, getVersion } = await import('../../src/server/db.ts');
const ctx = createContext();
const fx = path.join(path.dirname(env.FORMROOM_CONFIG_DIR), 'models');

function uploadVersion(files: { src: string; name: string; role: 'model' | 'companion'; format?: string }[], redistributable = true, assetId?: string): { assetId: string; versionId: string } {
  const t = Date.now();
  const aId = assetId ?? newId('a');
  if (!assetId) {
    ctx.db.prepare("INSERT INTO assets (id, slug, collection_id, collection, title, visibility, origin, created_at, updated_at) VALUES (?, ?, 'uploads', 'Uploads', 'Uploaded Crate', 'private', 'upload', ?, ?)").run(aId, `uploaded-crate-${aId}`, t, t);
  }
  const vId = newId('v');
  const seq = (ctx.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM versions WHERE asset_id = ?').get(aId) as { n: number }).n;
  const meta = { title: 'Uploaded Crate', description: '', collectionId: 'uploads', collection: 'Uploads', license: 'CC0', credits: 'me', redistributable, aliases: [], tags: [] };
  ctx.db.prepare("INSERT INTO versions (id, asset_id, seq, status, origin, meta, created_at, updated_at) VALUES (?, ?, ?, 'uploaded', 'upload', ?, ?, ?)").run(vId, aId, seq, JSON.stringify(meta), t, t);
  for (const f of files) {
    const rel = `uploads/${vId}/${f.name}`;
    fs.copyFileSync(f.src, ctx.storage.storePath(rel));
    ctx.db.prepare('INSERT INTO files (id, version_id, role, format, name, store_key, size, mime) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(newId('f'), vId, f.role, f.format ?? null, f.name, `store:${rel}`, fs.statSync(f.src).size, 'application/octet-stream');
  }
  return { assetId: aId, versionId: vId };
}

async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const worked = await runOneJob(ctx);
    if (!worked) {
      const pending = ctx.db.prepare("SELECT MIN(run_after) AS t FROM jobs WHERE status = 'queued'").get() as { t: number | null };
      if (pending.t === null) return;
      await new Promise((r) => setTimeout(r, Math.max(0, pending.t! - Date.now()) + 5));
    }
  }
}

test('uploaded glTF with flat companions is processed into one package per format', async () => {
  const { versionId } = uploadVersion([
    { src: path.join(fx, 'crate/Demo_Crate.gltf'), name: 'Demo_Crate.gltf', role: 'model', format: 'gltf' },
    { src: path.join(fx, 'crate/Demo_Crate.bin'), name: 'Demo_Crate.bin', role: 'companion' },
    { src: path.join(path.dirname(fx), 'images/crate/textures/demo_crate_basecolor.png'), name: 'demo_crate_basecolor.png', role: 'companion' },
  ]);
  enqueueProcess(ctx, versionId);
  await drain();
  const v = getVersion(ctx.db, versionId)!;
  assert.equal(v.status, 'ready', v.error ?? '');
  const pk = ctx.db.prepare('SELECT format FROM packages WHERE version_id = ?').all(versionId) as { format: string }[];
  assert.deepEqual(pk.map((p) => p.format), ['gltf']);
});

test('a recoverable failure is retried and yields exactly one package per format', async () => {
  const { versionId } = uploadVersion([{ src: path.join(fx, 'crate/Demo_Crate.glb'), name: 'Demo_Crate.glb', role: 'model', format: 'glb' }]);
  ctx.db.prepare("INSERT INTO meta (key, value) VALUES (?, '2') ON CONFLICT(key) DO UPDATE SET value = '2'").run(`fault:${versionId}`);
  enqueueProcess(ctx, versionId);
  await drain();
  const job = ctx.db.prepare('SELECT status, attempts FROM jobs WHERE version_id = ?').get(versionId) as { status: string; attempts: number };
  assert.equal(job.status, 'done');
  assert.equal(job.attempts, 3);
  enqueueProcess(ctx, versionId, { reset: true }); // processing again is idempotent
  await drain();
  const n = ctx.db.prepare('SELECT COUNT(*) AS n FROM packages WHERE version_id = ?').get(versionId) as { n: number };
  assert.equal(n.n, 1);
  const files = ctx.db.prepare('SELECT COUNT(*) AS n FROM files WHERE version_id = ?').get(versionId) as { n: number };
  assert.equal(files.n, 2, 'model + one extracted texture, no duplicates');
});

test('an invalid upload fails with a useful message and does not retry', async () => {
  const bad = path.join(fx, 'broken/partial_tree.glb');
  const { versionId } = uploadVersion([{ src: bad, name: 'partial_tree.glb', role: 'model', format: 'glb' }]);
  enqueueProcess(ctx, versionId);
  await drain();
  const v = getVersion(ctx.db, versionId)!;
  assert.equal(v.status, 'failed');
  assert.match(v.error!, /Incomplete GLB/);
  const job = ctx.db.prepare('SELECT attempts FROM jobs WHERE version_id = ?').get(versionId) as { attempts: number };
  assert.equal(job.attempts, 1);
});

test('stale running jobs are requeued after a worker crash', () => {
  const { versionId } = uploadVersion([{ src: path.join(fx, 'crate/Demo_Crate.glb'), name: 'Demo_Crate.glb', role: 'model', format: 'glb' }]);
  enqueueProcess(ctx, versionId);
  ctx.db.prepare("UPDATE jobs SET status = 'running', locked_at = 1 WHERE version_id = ?").run(versionId);
  assert.equal(recoverStaleJobs(ctx), 1);
});

test('publishing a new version keeps the old one live until it is ready', async () => {
  const first = uploadVersion([{ src: path.join(fx, 'crate/Demo_Crate.glb'), name: 'Demo_Crate.glb', role: 'model', format: 'glb' }]);
  enqueueProcess(ctx, first.versionId);
  await drain();
  publishVersion(ctx, first.versionId);
  const second = uploadVersion([{ src: path.join(fx, 'corn/corn_smut.glb'), name: 'corn_smut.glb', role: 'model', format: 'glb' }], true, first.assetId);
  enqueueProcess(ctx, second.versionId);
  const live = () => (ctx.db.prepare('SELECT published_version_id AS p FROM assets WHERE id = ?').get(first.assetId) as { p: string }).p;
  assert.equal(live(), first.versionId);
  assert.throws(() => publishVersion(ctx, second.versionId), /Ready for review/);
  await drain();
  assert.equal(live(), first.versionId, 'still the old version after processing');
  publishVersion(ctx, second.versionId);
  assert.equal(live(), second.versionId);
  assert.equal(getVersion(ctx.db, first.versionId)!.status, 'superseded');
});

test('uploads without redistribution rights cannot be published', async () => {
  const u = uploadVersion([{ src: path.join(fx, 'crate/Demo_Crate.glb'), name: 'Demo_Crate.glb', role: 'model', format: 'glb' }], false);
  enqueueProcess(ctx, u.versionId);
  await drain();
  assert.throws(() => publishVersion(ctx, u.versionId), /license/);
});