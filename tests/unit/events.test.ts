import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv, applyEnv } from '../helpers/env.ts';

applyEnv(fixtureEnv('unit-events'));
const { createContext } = await import('../../src/server/context.ts');
const { recordEvent, publicCounters, dashboard, viewerHash } = await import('../../src/server/analytics.ts');
const ctx = createContext();
const t = Date.now();
ctx.db.prepare("INSERT INTO assets (id, slug, collection_id, collection, title, published_version_id, created_at, updated_at) VALUES ('a1', 'one', 'c1', 'C1', 'One', 'v1', ?, ?), ('a2', 'two', 'c2', 'C2', 'Two', 'v2', ?, ?)").run(t, t, t, t);
const base = { assetId: 'a1', collectionId: 'c1' };

test('counters start at zero', () => {
  assert.deepEqual(publicCounters(ctx, 'a1'), { views: 0, downloads: 0 });
});

test('event writes are idempotent by event id', () => {
  assert.equal(recordEvent(ctx, { ...base, id: 'd-aaaaaaaaaaaaaaaaaaaa', kind: 'download', viewerId: 'viewer-one-xxxxxxxxx' }), true);
  assert.equal(recordEvent(ctx, { ...base, id: 'd-aaaaaaaaaaaaaaaaaaaa', kind: 'download', viewerId: 'viewer-one-xxxxxxxxx' }), false);
  assert.equal(publicCounters(ctx, 'a1').downloads, 1);
  assert.equal(recordEvent(ctx, { ...base, id: 'd-bbbbbbbbbbbbbbbbbbbb', kind: 'download', viewerId: 'viewer-one-xxxxxxxxx' }), true, 'a second deliberate download counts');
  assert.equal(publicCounters(ctx, 'a1').downloads, 2);
});

test('malformed event ids are rejected', () => {
  assert.equal(recordEvent(ctx, { ...base, id: 'x', kind: 'view', viewerId: null }), false);
});

test('concurrent duplicate events from separate connections count once', () => {
  const other = new DatabaseSync(ctx.cfg.dbPath);
  other.exec('PRAGMA busy_timeout = 5000');
  const ins = 'INSERT OR IGNORE INTO events (id, kind, asset_id, collection_id, viewer_hash, format, created_at, day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
  let changes = 0;
  for (let i = 0; i < 20; i++) {
    const db = i % 2 ? other : ctx.db;
    changes += Number(db.prepare(ins).run('d-cccccccccccccccccccc', 'download', 'a1', 'c1', null, 'glb', t, '2026-01-01').changes);
  }
  other.close();
  assert.equal(changes, 1);
});

test('unique viewers: same browser twice = 1, new browser = 2; views = 3', () => {
  for (const [id, vid] of [['v-11111111111111111111', 'browser-A-aaaaaaaaaa'], ['v-22222222222222222222', 'browser-A-aaaaaaaaaa'], ['v-33333333333333333333', 'browser-B-bbbbbbbbbb']]) {
    recordEvent(ctx, { assetId: 'a2', collectionId: 'c2', id, kind: 'view', viewerId: vid });
  }
  const d = dashboard(ctx, { assetId: 'a2' });
  assert.equal(d.totals.views, 3);
  assert.equal(d.totals.uniqueViewers, 2);
});

test('viewer ids are pseudonymised per asset and never stored raw', () => {
  const h1 = viewerHash('s', 'browser-A-aaaaaaaaaa', 'a1');
  const h2 = viewerHash('s', 'browser-A-aaaaaaaaaa', 'a2');
  assert.notEqual(h1, h2);
  const raw = ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE viewer_hash LIKE '%browser%'").get() as { n: number };
  assert.equal(raw.n, 0);
});

test('dashboard filters by collection and date range', () => {
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(dashboard(ctx, { collectionId: 'c2' }).rows.length, 1);
  assert.equal(dashboard(ctx, { from: '2099-01-01' }).totals.views, 0);
  assert.equal(dashboard(ctx, { from: today, to: today, collectionId: 'c2' }).totals.views, 3);
});