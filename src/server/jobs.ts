// Durable background jobs (SQLite-backed): bounded retries, idempotent processing, restart-safe.
import type { Ctx } from './pipeline.ts';
import { processVersion, ValidationError } from './pipeline.ts';
import { newId, type JobRow } from './db.ts';

const STALE_MS = 10 * 60 * 1000;

export function enqueueProcess(ctx: Ctx, versionId: string, opts: { reset?: boolean } = {}): void {
  const t = Date.now();
  ctx.db.prepare(
    `INSERT INTO jobs (id, version_id, kind, status, attempts, max_attempts, run_after, created_at, updated_at)
     VALUES (?, ?, 'process', 'queued', 0, 3, ?, ?, ?)
     ON CONFLICT(version_id, kind) DO UPDATE SET status = 'queued', run_after = excluded.run_after, updated_at = excluded.updated_at,
       attempts = CASE WHEN ? THEN 0 ELSE jobs.attempts END, last_error = NULL, locked_at = NULL`,
  ).run(newId('j'), versionId, t, t, t, opts.reset ? 1 : 0);
  ctx.db.prepare("UPDATE versions SET status = 'processing', error = NULL, updated_at = ? WHERE id = ? AND status <> 'published'").run(t, versionId);
}

/** Jobs left 'running' by a crashed worker are requeued. */
export function recoverStaleJobs(ctx: Ctx, staleMs = STALE_MS): number {
  const r = ctx.db.prepare("UPDATE jobs SET status = 'queued', locked_at = NULL WHERE status = 'running' AND locked_at < ?").run(Date.now() - staleMs);
  return Number(r.changes);
}

function claim(ctx: Ctx): JobRow | undefined {
  const t = Date.now();
  return ctx.db.prepare(
    `UPDATE jobs SET status = 'running', locked_at = ?, attempts = attempts + 1, updated_at = ?
     WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY created_at LIMIT 1)
     RETURNING *`,
  ).get(t, t, t) as JobRow | undefined;
}

export async function runOneJob(ctx: Ctx): Promise<boolean> {
  const job = claim(ctx);
  if (!job) return false;
  try {
    await processVersion(ctx, job.version_id);
    ctx.db.prepare("UPDATE jobs SET status = 'done', last_error = NULL, locked_at = NULL, updated_at = ? WHERE id = ?").run(Date.now(), job.id);
  } catch (e) {
    const msg = (e as Error).message;
    const permanent = e instanceof ValidationError || job.attempts >= job.max_attempts;
    const t = Date.now();
    if (permanent) {
      ctx.db.prepare("UPDATE jobs SET status = 'failed', last_error = ?, locked_at = NULL, updated_at = ? WHERE id = ?").run(msg, t, job.id);
      ctx.db.prepare("UPDATE versions SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status <> 'published'").run(msg, t, job.version_id);
    } else {
      const backoff = 500 * 2 ** (job.attempts - 1);
      ctx.db.prepare("UPDATE jobs SET status = 'queued', last_error = ?, locked_at = NULL, run_after = ?, updated_at = ? WHERE id = ?").run(msg, t + backoff, t, job.id);
      ctx.db.prepare('UPDATE versions SET error = ?, updated_at = ? WHERE id = ?').run(`Retrying after error: ${msg}`, t, job.version_id);
    }
  }
  return true;
}

export interface WorkerHandle {
  stop(): Promise<void>;
}

export function startWorker(ctx: Ctx, opts: { pollMs?: number; log?: (s: string) => void } = {}): WorkerHandle {
  const pollMs = opts.pollMs ?? 400;
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const n = recoverStaleJobs(ctx);
  if (n) opts.log?.(`[worker] requeued ${n} stale job(s)`);
  const loop = async () => {
    while (!stopped) {
      let worked = false;
      try {
        worked = await runOneJob(ctx);
      } catch (e) {
        opts.log?.(`[worker] error: ${(e as Error).message}`);
      }
      if (!worked) await new Promise((r) => setTimeout(r, pollMs));
    }
  };
  running = loop();
  return {
    async stop() {
      stopped = true;
      await running;
    },
  };
}