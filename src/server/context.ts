import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { Storage } from './storage.ts';
import type { Ctx } from './pipeline.ts';

export function createContext(): Ctx {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  return { cfg, db, storage: new Storage(cfg, db) };
}