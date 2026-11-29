// Privacy-preserving, idempotent analytics.
//  - view: one per meaningful asset-page open (client-confirmed, event id minted per page render)
//  - download: one per logical download, recorded when the server finishes sending the final byte
//  - unique viewer: distinct pseudonymous browser per asset within the selected period;
//    the cookie id is HMAC'd with the server secret and the asset id, so raw ids are never stored
//    and viewers cannot be linked across assets. No names, IPs or fingerprints are collected.
import crypto from 'node:crypto';
import type { Ctx } from './pipeline.ts';
import { tx } from './db.ts';

export const EVENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function viewerHash(secret: string, viewerId: string | null, assetId: string): string | null {
  if (!viewerId) return null;
  return crypto.createHmac('sha256', secret).update(`${viewerId}:${assetId}`).digest('base64url').slice(0, 22);
}

function day(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function recordEvent(
  ctx: Ctx,
  e: { id: string; kind: 'view' | 'download'; assetId: string; collectionId: string; viewerId: string | null; format?: string | null; at?: number },
): boolean {
  if (!EVENT_ID_RE.test(e.id)) return false;
  const at = e.at ?? Date.now();
  return tx(ctx.db, () => {
    const r = ctx.db
      .prepare('INSERT OR IGNORE INTO events (id, kind, asset_id, collection_id, viewer_hash, format, created_at, day) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.id, e.kind, e.assetId, e.collectionId, viewerHash(ctx.cfg.secret, e.viewerId, e.assetId), e.format ?? null, at, day(at));
    if (Number(r.changes) === 0) return false;
    const col = e.kind === 'view' ? 'views' : 'downloads';
    ctx.db.prepare(`INSERT INTO counters (asset_id, ${col}) VALUES (?, 1) ON CONFLICT(asset_id) DO UPDATE SET ${col} = ${col} + 1`).run(e.assetId);
    return true;
  });
}

export function publicCounters(ctx: Ctx, assetId: string): { views: number; downloads: number } {
  const r = ctx.db.prepare('SELECT views, downloads FROM counters WHERE asset_id = ?').get(assetId) as { views: number; downloads: number } | undefined;
  return r ?? { views: 0, downloads: 0 };
}

export interface DashboardFilter {
  from?: string; // YYYY-MM-DD inclusive
  to?: string; // YYYY-MM-DD inclusive
  collectionId?: string;
  assetId?: string;
}

export interface DashboardRow {
  assetId: string;
  slug: string;
  title: string;
  collection: string;
  views: number;
  uniqueViewers: number;
  downloads: number;
}

export function dashboard(ctx: Ctx, f: DashboardFilter): { totals: { views: number; uniqueViewers: number; downloads: number }; rows: DashboardRow[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.from) {
    where.push('e.day >= ?');
    args.push(f.from);
  }
  if (f.to) {
    where.push('e.day <= ?');
    args.push(f.to);
  }
  if (f.collectionId) {
    where.push('a.collection_id = ?');
    args.push(f.collectionId);
  }
  if (f.assetId) {
    where.push('a.id = ?');
    args.push(f.assetId);
  }
  const join = `LEFT JOIN events e ON e.asset_id = a.id${where.filter((w) => w.startsWith('e.')).length ? ' AND ' + where.filter((w) => w.startsWith('e.')).join(' AND ') : ''}`;
  const aWhere = where.filter((w) => w.startsWith('a.'));
  const eArgs = args.slice(0, where.filter((w) => w.startsWith('e.')).length);
  const aArgs = args.slice(eArgs.length);
  const rows = ctx.db
    .prepare(
      `SELECT a.id AS assetId, a.slug, a.title, a.collection,
        COALESCE(SUM(CASE WHEN e.kind = 'view' THEN 1 ELSE 0 END), 0) AS views,
        COUNT(DISTINCT CASE WHEN e.kind = 'view' THEN e.viewer_hash END) AS uniqueViewers,
        COALESCE(SUM(CASE WHEN e.kind = 'download' THEN 1 ELSE 0 END), 0) AS downloads
       FROM assets a ${join}
       WHERE a.published_version_id IS NOT NULL ${aWhere.length ? 'AND ' + aWhere.join(' AND ') : ''}
       GROUP BY a.id
       ORDER BY views DESC, downloads DESC, a.title`,
    )
    .all(...eArgs, ...aArgs) as unknown as DashboardRow[];
  const totals = rows.reduce(
    (t, r) => ({ views: t.views + r.views, uniqueViewers: t.uniqueViewers + r.uniqueViewers, downloads: t.downloads + r.downloads }),
    { views: 0, uniqueViewers: 0, downloads: 0 },
  );
  return { totals, rows };
}

/** Delete raw events older than the retention window. Public all-time counters are kept. */
export function purgeOldEvents(ctx: Ctx): number {
  const cutoff = day(Date.now() - ctx.cfg.retentionDays * 86400_000);
  return Number(ctx.db.prepare('DELETE FROM events WHERE day < ?').run(cutoff).changes);
}

export function newEventId(): string {
  return crypto.randomBytes(16).toString('base64url');
}