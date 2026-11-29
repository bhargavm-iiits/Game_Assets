import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type Db = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  source_key TEXT UNIQUE,
  collection_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  license TEXT NOT NULL DEFAULT '',
  credits TEXT NOT NULL DEFAULT '',
  redistributable INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'local',
  origin TEXT NOT NULL DEFAULT 'import',
  published_version_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id),
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  origin TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  fingerprint TEXT,
  preview_file_id TEXT,
  formats TEXT NOT NULL DEFAULT '[]',
  textures TEXT NOT NULL DEFAULT '[]',
  issues TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  thumb_key TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_at INTEGER,
  UNIQUE(asset_id, seq)
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES versions(id),
  role TEXT NOT NULL,
  format TEXT,
  name TEXT NOT NULL,
  store_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  label TEXT,
  UNIQUE(version_id, name)
);

CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES versions(id),
  format TEXT NOT NULL,
  store_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  entries TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  UNIQUE(version_id, format)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES versions(id),
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  run_after INTEGER NOT NULL,
  locked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(version_id, kind)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  viewer_hash TEXT,
  format TEXT,
  created_at INTEGER NOT NULL,
  day TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_asset_kind ON events(asset_id, kind, day);
CREATE INDEX IF NOT EXISTS events_day ON events(day);

CREATE TABLE IF NOT EXISTS counters (
  asset_id TEXT PRIMARY KEY,
  views INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const dbs = new Map<string, DatabaseSync>();

export function openDb(file: string): DatabaseSync {
  const existing = dbs.get(file);
  if (existing) return existing;
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  dbs.set(file, db);
  return db;
}

export function closeAll(): void {
  for (const db of dbs.values()) db.close();
  dbs.clear();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------- typed rows ----------

export interface AssetRow {
  id: string;
  slug: string;
  source_key: string | null;
  collection_id: string;
  collection: string;
  title: string;
  description: string;
  aliases: string;
  tags: string;
  license: string;
  credits: string;
  redistributable: number;
  visibility: 'public' | 'local' | 'private';
  origin: string;
  published_version_id: string | null;
  created_at: number;
  updated_at: number;
}

export type VersionStatus = 'uploaded' | 'processing' | 'ready' | 'published' | 'failed' | 'superseded';

export interface VersionMeta {
  title: string;
  description: string;
  collectionId: string;
  collection: string;
  license: string;
  credits: string;
  redistributable: boolean;
  aliases: string[];
  tags: string[];
}

export interface FormatEntry {
  format: string;
  fileId: string | null;
  available: boolean;
  reason?: string;
  size?: number;
  /** Set when this format was produced by a verified conversion (value = source format). */
  derivedFrom?: string;
}

export interface TextureEntry {
  fileId: string;
  name: string;
  label: string;
  slot: string;
  material: string;
  mime: string;
}

export interface VersionRow {
  id: string;
  asset_id: string;
  seq: number;
  status: VersionStatus;
  origin: string;
  meta: string;
  fingerprint: string | null;
  preview_file_id: string | null;
  formats: string;
  textures: string;
  issues: string;
  error: string | null;
  thumb_key: string | null;
  size: number;
  created_at: number;
  updated_at: number;
  published_at: number | null;
}

export interface FileRow {
  id: string;
  version_id: string;
  role: 'model' | 'companion' | 'texture' | 'buffer';
  format: string | null;
  name: string;
  store_key: string;
  size: number;
  mime: string;
  label: string | null;
}

export interface PackageRow {
  id: string;
  version_id: string;
  format: string;
  store_key: string;
  filename: string;
  size: number;
  sha256: string;
  entries: string;
  created_at: number;
}

export interface JobRow {
  id: string;
  version_id: string;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  run_after: number;
  locked_at: number | null;
}

export function getAsset(db: Db, id: string): AssetRow | undefined {
  return db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as AssetRow | undefined;
}
export function getAssetBySlug(db: Db, slug: string): AssetRow | undefined {
  return db.prepare('SELECT * FROM assets WHERE slug = ?').get(slug) as AssetRow | undefined;
}
export function getVersion(db: Db, id: string): VersionRow | undefined {
  return db.prepare('SELECT * FROM versions WHERE id = ?').get(id) as VersionRow | undefined;
}
export function getFiles(db: Db, versionId: string): FileRow[] {
  return db.prepare('SELECT * FROM files WHERE version_id = ? ORDER BY name').all(versionId) as unknown as FileRow[];
}
export function getFile(db: Db, id: string): FileRow | undefined {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
}
export function getPackages(db: Db, versionId: string): PackageRow[] {
  return db.prepare('SELECT * FROM packages WHERE version_id = ? ORDER BY format').all(versionId) as unknown as PackageRow[];
}

export function uniqueSlug(db: Db, base: string, ownId?: string): string {
  let slug = base;
  for (let i = 2; ; i++) {
    const row = db.prepare('SELECT id FROM assets WHERE slug = ?').get(slug) as { id: string } | undefined;
    if (!row || row.id === ownId) return slug;
    slug = `${base}-${i}`;
  }
}

export function nextSeq(db: Db, assetId: string): number {
  const r = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM versions WHERE asset_id = ?').get(assetId) as { n: number };
  return r.n;
}