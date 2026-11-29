// Read-side catalog helpers: visibility rules and view models.
import type { Ctx } from './pipeline.ts';
import type { AssetRow, FileRow, FormatEntry, PackageRow, TextureEntry, VersionRow } from './db.ts';
import { getFile, getPackages, getVersion } from './db.ts';
import type { Searchable } from './search.ts';
import type { FormatDef } from './config.ts';

export function isVisible(ctx: Ctx, a: AssetRow, owner: boolean): boolean {
  if (!a.published_version_id) return false;
  if (a.visibility === 'public') return true;
  if (a.visibility === 'local') return owner || ctx.cfg.showLocal;
  return owner;
}

export function visibleAssets(ctx: Ctx, owner: boolean): AssetRow[] {
  const rows = ctx.db.prepare('SELECT * FROM assets WHERE published_version_id IS NOT NULL ORDER BY title').all() as unknown as AssetRow[];
  return rows.filter((a) => isVisible(ctx, a, owner));
}

export interface CardVM extends Searchable {
  thumbUrl: string | null;
  formatLabel: string;
  previewable: boolean;
}

export function toCard(ctx: Ctx, a: AssetRow, version?: VersionRow): CardVM {
  const v = version ?? (a.published_version_id ? getVersion(ctx.db, a.published_version_id) : undefined);
  const formats = v ? (JSON.parse(v.formats) as FormatEntry[]).filter((f) => f.available) : [];
  const primary = formats.find((f) => f.format === ctx.cfg.defaultFormat) ?? formats[0];
  const def = ctx.cfg.formats.find((f) => f.id === primary?.format);
  return {
    id: a.id,
    slug: a.slug,
    title: a.title,
    collection: a.collection,
    aliases: JSON.parse(a.aliases) as string[],
    tags: JSON.parse(a.tags) as string[],
    groupKey: a.source_key ?? a.id,
    thumbUrl: v?.thumb_key ? `/media/thumb/${v.id}.png` : null,
    formatLabel: def ? `${def.label} model` : '3D model',
    previewable: !!v?.preview_file_id,
  };
}

export interface FormatOption {
  def: FormatDef;
  available: boolean;
  reason: string;
  pkg: PackageRow | null;
  derivedFrom?: string;
}

export interface AssetVM {
  asset: AssetRow;
  version: VersionRow;
  preview: { url: string; format: string; size: number } | null;
  previewReason: string;
  formats: FormatOption[];
  defaultFormat: string | null;
  downloadable: boolean;
  downloadReason: string;
  textures: (TextureEntry & { url: string })[];
  issues: string[];
}

export function mediaUrl(versionId: string, name: string): string {
  return `/media/v/${versionId}/${name.split('/').map(encodeURIComponent).join('/')}`;
}

export function assetVM(ctx: Ctx, asset: AssetRow, version: VersionRow): AssetVM {
  const entries = JSON.parse(version.formats) as FormatEntry[];
  const packages = getPackages(ctx.db, version.id);
  const meta = JSON.parse(version.meta) as { redistributable?: boolean };
  const cleared = version.status === 'published' ? asset.redistributable === 1 : !!meta.redistributable;
  const offered = ctx.cfg.offeredFormats.map((id) => ctx.cfg.formats.find((f) => f.id === id)).filter((f): f is NonNullable<typeof f> => !!f);
  const formats: FormatOption[] = offered.map((def) => {
    const e = entries.find((x) => x.format === def.id);
    const pkg = packages.find((p) => p.format === def.id) ?? null;
    let reason = '';
    if (!e) reason = 'not available for this asset';
    else if (!e.available) reason = `unavailable: ${e.reason ?? 'invalid file'}`;
    else if (!cleared) reason = 'license not recorded';
    else if (!pkg) reason = 'package not ready';
    return { def, available: !!e?.available && cleared && !!pkg, reason, pkg, derivedFrom: e?.derivedFrom };
  });
  const availableIds = formats.filter((f) => f.available).map((f) => f.def.id);
  const defaultFormat = availableIds.includes(ctx.cfg.defaultFormat) ? ctx.cfg.defaultFormat : (availableIds[0] ?? null);
  let preview: AssetVM['preview'] = null;
  let previewReason = '';
  const pf: FileRow | undefined = version.preview_file_id ? getFile(ctx.db, version.preview_file_id) : undefined;
  if (pf) preview = { url: mediaUrl(version.id, pf.name), format: pf.format ?? 'glb', size: pf.size };
  else {
    const any = entries.filter((e) => e.available).map((e) => e.format.toUpperCase());
    previewReason = any.length
      ? `No web preview is available for ${any.join(', ')} files. Download the original to view it.`
      : 'No previewable model file.';
  }
  const textures = (JSON.parse(version.textures) as TextureEntry[]).map((t) => ({ ...t, url: mediaUrl(version.id, t.name) }));
  const downloadable = availableIds.length > 0;
  const downloadReason = downloadable
    ? ''
    : !cleared
      ? 'Download unavailable: the redistribution license for this asset has not been recorded yet. Preview only.'
      : 'Download unavailable: no verified package is ready for this asset.';
  return { asset, version, preview, previewReason, formats, defaultFormat, downloadable, downloadReason, textures, issues: JSON.parse(version.issues) as string[] };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}