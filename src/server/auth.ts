// Owner authentication: single owner password, server-side sessions, signed HttpOnly cookie.
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { Ctx } from './pipeline.ts';

export const SESSION_COOKIE = 'fr_session';
export const VIEWER_COOKIE = 'fr_vid';
const SESSION_TTL = 7 * 86400_000;

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function sign(secret: string, value: string): string {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function checkPassword(ctx: Ctx, password: string): boolean {
  if (!ctx.cfg.ownerPassword) return false;
  return safeEqual(password, ctx.cfg.ownerPassword);
}

function secureFlag(req: Request): string {
  return req.secure || req.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
}

export function createSession(ctx: Ctx, req: Request, res: Response): void {
  const id = crypto.randomBytes(24).toString('base64url');
  const t = Date.now();
  ctx.db.prepare('INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)').run(id, t, t + SESSION_TTL);
  res.append('Set-Cookie', `${SESSION_COOKIE}=${id}.${sign(ctx.cfg.secret, id)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}${secureFlag(req)}`);
}

export function isOwner(ctx: Ctx, req: Request): boolean {
  const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!raw) return false;
  const [id, sig] = raw.split('.');
  if (!id || !sig || !safeEqual(sig, sign(ctx.cfg.secret, id))) return false;
  const row = ctx.db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(id) as { expires_at: number } | undefined;
  return !!row && row.expires_at > Date.now();
}

export function destroySession(ctx: Ctx, req: Request, res: Response): void {
  const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const id = raw?.split('.')[0];
  if (id) ctx.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag(req)}`);
}

/**
 * Pseudonymous viewer id for unique-viewer analytics. Not set when the browser sends
 * Global Privacy Control or Do Not Track; such visits still count as views but not as unique viewers.
 */
export function ensureViewerId(req: Request, res: Response): string | null {
  if (req.get('sec-gpc') === '1' || req.get('dnt') === '1') return null;
  const existing = parseCookies(req.headers.cookie)[VIEWER_COOKIE];
  if (existing && /^[A-Za-z0-9_-]{16,64}$/.test(existing)) return existing;
  const id = crypto.randomBytes(16).toString('base64url');
  res.append('Set-Cookie', `${VIEWER_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${400 * 86400}${secureFlag(req)}`);
  return id;
}

export function readViewerId(req: Request): string | null {
  if (req.get('sec-gpc') === '1' || req.get('dnt') === '1') return null;
  const v = parseCookies(req.headers.cookie)[VIEWER_COOKIE];
  return v && /^[A-Za-z0-9_-]{16,64}$/.test(v) ? v : null;
}