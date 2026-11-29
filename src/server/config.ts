import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SourceRoot {
  id: string;
  title: string;
  modelsRoot: string;
  imagesRoot: string | null;
}

export interface FormatDef {
  id: string;
  label: string;
  extensions: string[];
  mime: string;
  previewable: boolean;
  textures: 'embedded' | 'external' | 'none';
  note: string;
}

export interface ImportRules {
  ignoreDirectories: string[];
  excludePrefixes: { prefix: string; reason: string }[];
  unsupportedExtensions: string[];
  maxPreviewBytes: number;
  titleSuffixes?: { prefix: string; suffix: string; unlessContains: string[] }[];
  noiseFolders?: string[];
}

export interface AssetOverride {
  title?: string;
  description?: string;
  aliases?: string[];
  tags?: string[];
}

export interface RightsEntry {
  license: string;
  credits: string;
  redistributable: boolean;
}

export interface Config {
  appRoot: string;
  configDir: string;
  port: number;
  dataDir: string;
  dbPath: string;
  storeDir: string;
  sources: SourceRoot[];
  ownerPassword: string;
  secret: string;
  showLocal: boolean;
  inprocessWorker: boolean;
  maxUploadBytes: number;
  retentionDays: number;
  publicUrl: string;
  testHooks: boolean;
  production: boolean;
  formats: FormatDef[];
  defaultFormat: string;
  /** Formats shown in the download menu and packaged. Other originals stay stored but are not offered. */
  offeredFormats: string[];
  importRules: ImportRules;
  overrides: Record<string, AssetOverride>;
  rights: Record<string, RightsEntry>;
}

const here = path.dirname(fileURLToPath(import.meta.url));

function findAppRoot(): string {
  let dir = here;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'config'))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

function loadDotEnv(root: string): void {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export const DEFAULT_SOURCES =
  'vr-plant-treatment|Plant Treatment VR|D:\\3D-Projection\\3D_assets\\VR-Plant-Treatment|D:\\3D-Projection\\Images\\VR-Plant-Treatment;' +
  'teaching-and-learning|Teaching and Learning|D:\\3D-Projection\\3D_assets\\Teaching-and-Learning_V1|D:\\3D-Projection\\Images\\Teaching-and-Learning_V1';

export function parseSources(spec: string): SourceRoot[] {
  return spec
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [id, title, modelsRoot, imagesRoot] = s.split('|').map((x) => x.trim());
      if (!id || !title || !modelsRoot) throw new Error(`Invalid FORMROOM_SOURCES entry: ${s}`);
      return { id, title, modelsRoot, imagesRoot: imagesRoot || null };
    });
}

let cached: Config | null = null;

export function loadConfig(): Config {
  const appRoot = findAppRoot();
  loadDotEnv(appRoot);
  const env = (k: string, d: string): string => process.env[k] ?? d;
  const production = env('NODE_ENV', 'development') === 'production';
  const dataDir = path.resolve(appRoot, env('FORMROOM_DATA_DIR', './data'));
  const configDir = path.resolve(appRoot, env('FORMROOM_CONFIG_DIR', './config'));
  const formatsPath = fs.existsSync(path.join(configDir, 'formats.json')) ? path.join(configDir, 'formats.json') : path.join(appRoot, 'config/formats.json');
  const formatsFile = readJson<{ default: string; offered?: string[]; formats: FormatDef[] }>(formatsPath, { default: 'glb', formats: [] });
  const port = Number(env('PORT', '3000'));
  const cfg: Config = {
    appRoot,
    configDir,
    port,
    dataDir,
    dbPath: path.join(dataDir, 'formroom.sqlite'),
    storeDir: path.join(dataDir, 'store'),
    sources: parseSources(env('FORMROOM_SOURCES', DEFAULT_SOURCES)),
    ownerPassword: env('FORMROOM_OWNER_PASSWORD', production ? '' : 'formroom-owner'),
    secret: env('FORMROOM_SECRET', production ? '' : 'dev-secret-change-me'),
    showLocal: env('FORMROOM_SHOW_LOCAL', production ? '0' : '1') === '1',
    inprocessWorker: env('FORMROOM_INPROCESS_WORKER', '1') === '1',
    maxUploadBytes: Number(env('FORMROOM_MAX_UPLOAD_MB', '1024')) * 1024 * 1024,
    retentionDays: Number(env('FORMROOM_RETENTION_DAYS', '400')),
    publicUrl: env('FORMROOM_PUBLIC_URL', `http://localhost:${port}`),
    testHooks: env('FORMROOM_TEST_HOOKS', '0') === '1',
    production,
    formats: formatsFile.formats,
    defaultFormat: formatsFile.default,
    offeredFormats: formatsFile.offered ?? formatsFile.formats.map((f) => f.id),
    importRules: readJson<ImportRules>(path.join(configDir, 'import-rules.json'), {
      ignoreDirectories: [],
      excludePrefixes: [],
      unsupportedExtensions: [],
      maxPreviewBytes: 160_000_000,
    }),
    overrides: readJson<{ assets: Record<string, AssetOverride> }>(path.join(configDir, 'catalog-overrides.json'), { assets: {} }).assets,
    rights: readJson<{ assets: Record<string, RightsEntry> }>(path.join(configDir, 'rights.json'), { assets: {} }).assets,
  };
  if (production && (!cfg.ownerPassword || !cfg.secret)) {
    throw new Error('FORMROOM_OWNER_PASSWORD and FORMROOM_SECRET are required when NODE_ENV=production');
  }
  fs.mkdirSync(cfg.storeDir, { recursive: true });
  cached = cfg;
  return cfg;
}

export function getConfig(): Config {
  return cached ?? loadConfig();
}

export function formatForExtension(cfg: Config, ext: string): FormatDef | undefined {
  const e = ext.toLowerCase();
  return cfg.formats.find((f) => f.extensions.includes(e));
}

export function formatById(cfg: Config, id: string): FormatDef | undefined {
  return cfg.formats.find((f) => f.id === id);
}