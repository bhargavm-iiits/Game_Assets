// Server-rendered HTML. Every page works without JavaScript; the client bundle enhances it.
import type { AssetVM, CardVM } from './catalog.ts';
import { formatBytes } from './catalog.ts';
import type { DashboardRow } from './analytics.ts';
import type { AssetRow, VersionRow } from './db.ts';

export function h(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const n = (x: number) => x.toLocaleString('en-US');

const SEARCH_ICON = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
const MARK = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"><path d="M12 2 22 12 12 22 2 12Z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7 17 12 12 17 7 12Z" fill="currentColor"/></svg>';
const DIAMOND = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><path d="M12 3 21 12 12 21 3 12Z" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';

export interface LayoutOpts {
  title: string;
  q?: string;
  owner?: boolean;
  bodyClass?: string;
  scripts?: string[];
}

export function layout(o: LayoutOpts, body: string): string {
  const scripts = (o.scripts ?? ['/js/main.js']).map((s) => `<script type="module" src="${h(s)}"></script>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(o.title)} · MyAssets</title>
<link rel="stylesheet" href="/styles.css">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 2 22 12 12 22 2 12Z' fill='%23503527'/%3E%3C/svg%3E">
</head>
<body class="${h(o.bodyClass ?? '')}">
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap header-row">
    <a class="brand" href="/">${MARK}<span>MyAssets</span></a>
    <form class="search" role="search" action="/library" method="get">
      <label for="site-search" class="vh">Search assets by name</label>
      ${SEARCH_ICON}
      <input id="site-search" name="q" type="search" placeholder="Search assets by name" value="${h(o.q ?? '')}" autocomplete="off">
    </form>
    <nav class="header-nav" aria-label="Primary">
      <a href="/library" class="all-link">&larr; All assets</a>
      ${o.owner ? '<a href="/admin/assets">Assets</a><a href="/admin/analytics">Analytics</a>' : ''}
    </nav>
  </div>
</header>
<main id="main" tabindex="-1">
${body}
</main>
<footer class="site-footer"><div class="wrap">MyAssets &middot; personal 3D asset showcase${o.owner ? ' &middot; <form method="post" action="/admin/logout" class="inline"><button type="submit" class="linklike">Sign out</button></form>' : ''}</div></footer>
${scripts}
</body>
</html>`;
}

function thumb(c: CardVM): string {
  return c.thumbUrl
    ? `<img src="${h(c.thumbUrl)}" alt="" loading="lazy" width="320" height="240">`
    : `<span class="thumb-fallback" aria-hidden="true">${DIAMOND}</span>`;
}

export function libraryPage(o: { q: string; cards: CardVM[]; total: number; owner: boolean; localNote: boolean }): string {
  const heading = o.q ? `Results for &ldquo;${h(o.q)}&rdquo;` : 'All assets';
  const list = o.cards.length
    ? `<ul class="card-grid" id="results">${o.cards
        .map(
          (c) => `<li class="card" data-slug="${h(c.slug)}"><a href="/assets/${h(c.slug)}">
  <span class="thumb">${thumb(c)}</span>
  <span class="card-text"><strong class="card-title">${h(c.title)}</strong><span class="card-meta">${h(c.collection)} &middot; ${h(c.formatLabel)}</span></span>
</a></li>`,
        )
        .join('')}</ul>`
    : `<div class="empty" id="results" role="status"><p><strong>No assets match &ldquo;${h(o.q)}&rdquo;.</strong></p><p>Try a shorter name, or <a href="/library">browse all assets</a>.</p></div>`;
  return layout(
    { title: o.q ? `Search: ${o.q}` : 'All assets', q: o.q, owner: o.owner },
    `<div class="wrap library">
  <div class="library-head">
    <h1 class="display-sm">${heading}</h1>
    <p class="muted" role="status" id="result-count">${o.cards.length} of ${o.total} asset${o.total === 1 ? '' : 's'}</p>
    ${o.q ? '<p><a href="/library" class="clear-search">Clear search</a></p>' : ''}
  </div>
  ${o.localNote ? '<p class="note">Local-only mode: assets without recorded redistribution rights are listed for preview on this machine and cannot be downloaded.</p>' : ''}
  ${list}
</div>`,
  );
}

function relatedCards(cards: CardVM[]): string {
  return cards
    .map(
      (c) => `<li><a class="related-card" href="/assets/${h(c.slug)}">
  <span class="related-icon">${c.thumbUrl ? `<img src="${h(c.thumbUrl)}" alt="" loading="lazy" width="40" height="40">` : DIAMOND}</span>
  <span class="related-text"><strong>${h(c.title)}</strong><span>${h(c.formatLabel)}</span></span>
  <span class="related-arrow" aria-hidden="true">&#8599;</span>
</a></li>`,
    )
    .join('');
}

export function assetPage(o: {
  vm: AssetVM;
  related: CardVM[];
  relatedTotal: number;
  counters: { views: number; downloads: number };
  viewEventId: string;
  owner: boolean;
  draft?: boolean;
}): string {
  const { vm } = o;
  const a = vm.asset;
  const v = vm.version;
  const meta = JSON.parse(v.meta) as { title: string; description: string; collection: string; license: string; credits: string };
  const title = o.draft ? meta.title : a.title;
  const description = o.draft ? meta.description : a.description;
  const collection = o.draft ? meta.collection : a.collection;
  const license = o.draft ? meta.license : a.license;
  const credits = o.draft ? meta.credits : a.credits;
  // Only formats this asset can actually be downloaded in are listed. Unavailable ones are not shown at all.
  const listed = vm.downloadable ? vm.formats.filter((f) => f.available) : vm.formats.filter((f) => f.reason !== 'not available for this asset');
  const sel = vm.defaultFormat ?? listed[0]?.def.id ?? null;
  const options = listed
    .map((f) => {
      const label = f.available ? `${f.def.label}${f.pkg ? ` · ${formatBytes(f.pkg.size)}` : ''}${f.derivedFrom ? ' (converted)' : ''}` : f.def.label;
      return `<option value="${h(f.def.id)}"${f.def.id === sel ? ' selected' : ''} data-note="${h(f.def.note)}">${h(label)}</option>`;
    })
    .join('');
  const selDef = vm.formats.find((f) => f.def.id === sel)?.def;
  const download = vm.downloadable
    ? `<form class="download" method="get" action="/download/${h(a.id)}" id="download-form">
  <button type="submit" class="btn-primary" id="download-btn">&darr; Download with textures</button>
  <label for="format" class="vh">Format</label>
  <select id="format" name="format" class="format-select">${options}</select>
</form>
<p class="format-note" id="format-note">${h(selDef?.note ?? '')}</p>
<p class="download-status" id="download-status" role="status" aria-live="polite"></p>`
    : `<div class="download">
  <button type="button" class="btn-primary" disabled aria-describedby="download-unavailable">&darr; Download with textures</button>
  <label for="format" class="vh">Format</label>
  <select id="format" class="format-select" disabled>${options}</select>
</div>
<p class="format-note unavailable" id="download-unavailable">${h(vm.downloadReason)}</p>`;
  const stage = vm.preview
    ? `<section class="stage" id="viewer" aria-label="3D preview" data-model-url="${h(vm.preview.url)}" data-format="${h(vm.preview.format)}" data-size="${vm.preview.size}" data-state="loading">
  <div class="stage-canvas" tabindex="0" role="img" aria-label="Interactive 3D preview of ${h(title)}. Use arrow keys to rotate, plus and minus to zoom, R to reset, F for fullscreen."></div>
  <div class="stage-status" id="stage-status" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span class="stage-msg">Loading 3D preview&hellip;</span></div>
  <noscript><div class="stage-status static"><span class="stage-msg">The 3D preview needs JavaScript and WebGL. The download still works.</span></div></noscript>
  <div class="stage-bar">
    <span class="stage-hint">&#8635; Drag to rotate</span>
    <span class="stage-tools">
      <button type="button" data-act="auto-rotate" aria-label="Auto-rotate" aria-pressed="false">&#10074;&#10074; Pause</button>
      <button type="button" data-act="zoom-in" aria-label="Zoom in">+</button>
      <button type="button" data-act="zoom-out" aria-label="Zoom out">&minus;</button>
      <button type="button" data-act="rotate-left" aria-label="Rotate left">&#8634;</button>
      <button type="button" data-act="rotate-right" aria-label="Rotate right">&#8635;</button>
      <button type="button" data-act="reset" aria-label="Reset view">Reset</button>
      <button type="button" data-act="fullscreen" aria-label="Fullscreen">&#9974; Fullscreen</button>
    </span>
  </div>
</section>`
    : `<section class="stage" id="viewer" aria-label="3D preview" data-state="unavailable">
  ${v.thumb_key ? `<img class="stage-thumb" src="/media/thumb/${h(v.id)}.png" alt="Still image of ${h(title)}">` : ''}
  <div class="stage-status static" role="status"><span class="stage-msg">${h(vm.previewReason)}</span></div>
</section>`;
  const textures = vm.textures.length
    ? `<ul class="texture-grid">${vm.textures
        .map(
          (t) => `<li><figure><a href="${h(t.url)}" target="_blank" rel="noopener"><img src="${h(t.url)}" alt="${h(t.label)} map: ${h(t.name)}" loading="lazy"></a>
<figcaption><strong>${h(t.label)}</strong>${t.material ? `<span>${h(t.material)}</span>` : ''}<code>${h(t.name.replace(/^textures\//, ''))}</code></figcaption></figure></li>`,
        )
        .join('')}</ul>`
    : '<p class="muted" id="no-textures">This model has no texture maps.</p>';
  const related = o.related.length
    ? `<ul class="related-row">${relatedCards(o.related.slice(0, 3))}</ul>${
        o.relatedTotal > 3 ? `<p class="see-all"><a href="/assets/${h(a.slug)}/related">See all related (${o.relatedTotal}) &rarr;</a></p>` : ''
      }`
    : '<p class="muted">No related assets yet.</p>';
  return layout(
    { title, owner: o.owner, bodyClass: 'asset-body' },
    `<div class="wrap">
${o.draft ? `<p class="note draft-note">Draft preview (version ${v.seq}, ${h(statusLabel(v.status))}). Visitors cannot see this until it is published.</p>` : ''}
<article class="asset" data-asset-id="${h(a.id)}" data-view-event="${h(o.viewEventId)}" data-draft="${o.draft ? '1' : '0'}">
  <div class="asset-info">
    <p class="eyebrow">${h(collection)}</p>
    <h1 class="display" id="asset-title">${h(title)}</h1>
    <p class="lede">${h(description)}</p>
    ${download}
    <hr>
    <p class="counters" id="counters"><span id="view-count">${n(o.counters.views)} view${o.counters.views === 1 ? '' : 's'}</span><span id="download-count">${n(o.counters.downloads)} download${o.counters.downloads === 1 ? '' : 's'}</span></p>
    <details class="credits">
      <summary>License and credits</summary>
      <dl><dt>License</dt><dd id="license">${h(license)}</dd><dt>Credits</dt><dd id="credits">${h(credits)}</dd></dl>
    </details>
    <details class="textures" id="textures">
      <summary>Texture maps (${vm.textures.length})</summary>
      ${textures}
    </details>
  </div>
  ${stage}
</article>
${o.draft ? '' : `<section class="related" aria-labelledby="related-h"><h2 id="related-h">Related assets</h2>${related}</section>`}
</div>
${o.draft ? '' : `<noscript><img src="/api/events/view.gif?asset=${h(a.id)}&amp;e=${h(o.viewEventId)}" alt="" width="1" height="1"></noscript>`}`,
  );
}

export function relatedPage(o: { asset: AssetRow; related: CardVM[]; owner: boolean }): string {
  return layout(
    { title: `Related to ${o.asset.title}`, owner: o.owner },
    `<div class="wrap">
<p class="eyebrow"><a href="/assets/${h(o.asset.slug)}">&larr; ${h(o.asset.title)}</a></p>
<h1 class="display-sm">Related to ${h(o.asset.title)}</h1>
<ul class="related-row wrap-all">${relatedCards(o.related)}</ul>
</div>`,
  );
}

export function messagePage(o: { title: string; heading: string; body: string; owner?: boolean; status?: string }): string {
  return layout(
    { title: o.title, owner: o.owner },
    `<div class="wrap message"><p class="eyebrow">${h(o.status ?? '')}</p><h1 class="display-sm">${h(o.heading)}</h1><p class="lede">${o.body}</p>
<p><a class="btn-secondary" href="/library">&larr; All assets</a></p></div>`,
  );
}

export function loginPage(o: { error?: string; next?: string }): string {
  return layout(
    { title: 'Owner sign in', scripts: [] },
    `<div class="wrap narrow">
<h1 class="display-sm">Owner sign in</h1>
${o.error ? `<p class="error" role="alert">${h(o.error)}</p>` : ''}
<form method="post" action="/admin/login" class="stack">
  <input type="hidden" name="next" value="${h(o.next ?? '/admin/analytics')}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit" class="btn-primary">Sign in</button>
</form>
</div>`,
  );
}

export function analyticsPage(o: {
  totals: { views: number; uniqueViewers: number; downloads: number };
  rows: DashboardRow[];
  filter: { from?: string; to?: string; collectionId?: string; assetId?: string };
  collections: { id: string; title: string }[];
  assets: { id: string; title: string }[];
  retentionDays: number;
}): string {
  const f = o.filter;
  const opt = (v: string, label: string, cur?: string) => `<option value="${h(v)}"${v === (cur ?? '') ? ' selected' : ''}>${h(label)}</option>`;
  return layout(
    { title: 'Analytics', owner: true, scripts: [] },
    `<div class="wrap admin">
<h1 class="display-sm">Analytics</h1>
<p class="muted">Private to the owner. Counts are real events recorded by this installation. Raw events are kept ${o.retentionDays} days.</p>
<form class="filters" method="get" action="/admin/analytics">
  <label>Collection <select name="collection">${opt('', 'All collections', f.collectionId)}${o.collections.map((c) => opt(c.id, c.title, f.collectionId)).join('')}</select></label>
  <label>Asset <select name="asset">${opt('', 'All assets', f.assetId)}${o.assets.map((a) => opt(a.id, a.title, f.assetId)).join('')}</select></label>
  <label>From <input type="date" name="from" value="${h(f.from ?? '')}"></label>
  <label>To <input type="date" name="to" value="${h(f.to ?? '')}"></label>
  <button type="submit" class="btn-secondary">Apply</button>
  <a href="/admin/analytics">Reset</a>
</form>
<dl class="totals">
  <div><dt>Views</dt><dd id="total-views">${n(o.totals.views)}</dd></div>
  <div><dt>Unique viewers</dt><dd id="total-unique">${n(o.totals.uniqueViewers)}</dd></div>
  <div><dt>Downloads</dt><dd id="total-downloads">${n(o.totals.downloads)}</dd></div>
</dl>
<div class="table-wrap"><table class="data" id="asset-table">
<thead><tr><th scope="col">Asset</th><th scope="col">Collection</th><th scope="col" class="num">Views</th><th scope="col" class="num">Unique viewers</th><th scope="col" class="num">Downloads</th></tr></thead>
<tbody>${o.rows
      .map(
        (r) => `<tr data-asset="${h(r.slug)}"><td><a href="/assets/${h(r.slug)}">${h(r.title)}</a></td><td>${h(r.collection)}</td><td class="num">${n(r.views)}</td><td class="num">${n(r.uniqueViewers)}</td><td class="num">${n(r.downloads)}</td></tr>`,
      )
      .join('')}</tbody>
</table></div>
<p class="muted small">Unique viewers = distinct pseudonymous browsers per asset in the selected period, summed across assets. Downloads count completed deliveries only.</p>
</div>`,
  );
}

export function statusLabel(s: string): string {
  return ({ uploaded: 'Uploaded', processing: 'Processing', ready: 'Ready for review', published: 'Published', failed: 'Failed', superseded: 'Superseded' } as Record<string, string>)[s] ?? s;
}

export function adminAssetsPage(o: {
  assets: { asset: AssetRow; versions: VersionRow[] }[];
  collections: { id: string; title: string }[];
  maxUploadMb: number;
  formats: string[];
}): string {
  const rows = o.assets
    .map(({ asset, versions }) => {
      const latest = versions[0];
      return `<tr data-asset="${h(asset.slug)}">
<td><a href="/admin/assets/${h(asset.id)}">${h(asset.title)}</a><div class="small muted">${h(asset.collection)} &middot; ${h(asset.visibility)}</div></td>
<td>${asset.published_version_id ? `<a href="/assets/${h(asset.slug)}">v${versions.find((v) => v.id === asset.published_version_id)?.seq ?? '?'} live</a>` : '<span class="muted">Not published</span>'}</td>
<td><span class="status status-${h(latest?.status ?? '')}">${h(statusLabel(latest?.status ?? ''))}</span> <span class="small muted">v${latest?.seq ?? ''}</span>${latest?.error ? `<div class="small error">${h(latest.error)}</div>` : ''}</td>
<td><a href="/admin/assets/${h(asset.id)}">Review</a></td>
</tr>`;
    })
    .join('');
  return layout(
    { title: 'Assets', owner: true, scripts: ['/js/admin.js'] },
    `<div class="wrap admin">
<h1 class="display-sm">Assets</h1>
<details class="upload-panel" id="upload-panel">
<summary class="btn-primary">Upload asset</summary>
${uploadForm({ collections: o.collections, maxUploadMb: o.maxUploadMb, formats: o.formats })}
</details>
<div class="table-wrap"><table class="data" id="admin-assets">
<thead><tr><th scope="col">Asset</th><th scope="col">Live version</th><th scope="col">Latest version</th><th scope="col"><span class="vh">Actions</span></th></tr></thead>
<tbody>${rows || '<tr><td colspan="4" class="muted">No assets yet.</td></tr>'}</tbody></table></div>
</div>`,
  );
}

export function uploadForm(o: { collections: { id: string; title: string }[]; maxUploadMb: number; formats: string[]; asset?: AssetRow }): string {
  const a = o.asset;
  return `<form class="upload stack" id="upload-form" method="post" action="/admin/api/uploads" enctype="multipart/form-data">
${a ? `<input type="hidden" name="assetId" value="${h(a.id)}">` : ''}
<fieldset><legend>1. Files</legend>
<label for="up-model">Model file <span class="muted small">(${h(o.formats.join(', '))}; up to ${o.maxUploadMb} MB)</span></label>
<input id="up-model" name="model" type="file" required accept="${h(o.formats.map((f) => '.' + f).join(','))}">
<label for="up-companions">Textures and companion files <span class="muted small">(.bin, .mtl, images)</span></label>
<input id="up-companions" name="companions" type="file" multiple>
</fieldset>
<fieldset><legend>2. Details</legend>
<label for="up-title">Name</label><input id="up-title" name="title" required value="${h(a?.title ?? '')}">
<label for="up-collection">Collection</label><input id="up-collection" name="collection" list="collections" required value="${h(a?.collection ?? 'Uploads')}">
<datalist id="collections">${o.collections.map((c) => `<option value="${h(c.title)}">`).join('')}</datalist>
<label for="up-description">Description</label><textarea id="up-description" name="description" rows="2">${h(a?.description ?? '')}</textarea>
<label for="up-aliases">Other names <span class="muted small">(comma separated, used for search)</span></label><input id="up-aliases" name="aliases" value="${h(a ? (JSON.parse(a.aliases) as string[]).join(', ') : '')}">
</fieldset>
<fieldset><legend>3. License and credits</legend>
<label for="up-license">License</label><input id="up-license" name="license" placeholder="e.g. CC-BY-4.0" value="${h(a?.license ?? '')}">
<label for="up-credits">Credits</label><input id="up-credits" name="credits" placeholder="Author, source" value="${h(a?.credits ?? '')}">
<label class="check"><input type="checkbox" name="redistributable" value="1"${a?.redistributable ? ' checked' : ''}> I have the right to let visitors download this asset</label>
</fieldset>
<button type="submit" class="btn-primary">${a ? 'Upload new version' : 'Upload'}</button>
<div class="upload-progress" hidden><progress id="upload-progress" max="100" value="0"></progress> <span id="upload-progress-text"></span></div>
<p id="upload-status" class="upload-status" role="status" aria-live="polite"></p>
</form>`;
}

export function adminAssetPage(o: {
  asset: AssetRow;
  versions: VersionRow[];
  collections: { id: string; title: string }[];
  maxUploadMb: number;
  formats: string[];
}): string {
  const a = o.asset;
  const rows = o.versions
    .map((v) => {
      const meta = JSON.parse(v.meta) as { title: string; redistributable: boolean };
      const actions: string[] = [];
      if (v.status !== 'uploaded' && v.status !== 'processing' && v.status !== 'failed') actions.push(`<a href="/admin/assets/${h(a.id)}/versions/${h(v.id)}">Preview</a>`);
      if (v.status === 'ready') actions.push(`<button type="button" class="btn-small" data-publish="${h(v.id)}"${meta.redistributable || a.origin === 'import' ? '' : ' disabled title="Record a redistributable license first"'}>Publish</button>`);
      if (v.status === 'failed') actions.push(`<button type="button" class="btn-small" data-retry="${h(v.id)}">Retry processing</button>`);
      return `<tr data-version="${h(v.id)}"><td>v${v.seq}</td><td><span class="status status-${h(v.status)}" data-status="${h(v.status)}">${h(statusLabel(v.status))}</span>${v.error ? `<div class="small error">${h(v.error)}</div>` : ''}</td><td>${h(meta.title)}</td><td>${formatBytes(v.size)}</td><td>${actions.join(' ')}</td></tr>`;
    })
    .join('');
  return layout(
    { title: `Manage ${a.title}`, owner: true, scripts: ['/js/admin.js'] },
    `<div class="wrap admin">
<p class="eyebrow"><a href="/admin/assets">&larr; Assets</a></p>
<h1 class="display-sm">${h(a.title)}</h1>
<p class="muted">${h(a.collection)} &middot; ${a.published_version_id ? `<a href="/assets/${h(a.slug)}">live page</a>` : 'not published yet (hidden from visitors and search)'}</p>
<div class="table-wrap"><table class="data" id="versions" data-asset="${h(a.id)}">
<thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Name</th><th scope="col">Size</th><th scope="col">Actions</th></tr></thead>
<tbody>${rows}</tbody></table></div>
<p id="action-status" role="status" aria-live="polite"></p>
<details class="upload-panel"><summary class="btn-secondary">Upload a new version</summary>
<p class="muted small">The live version stays available until the new version is ready and you publish it.</p>
${uploadForm({ collections: o.collections, maxUploadMb: o.maxUploadMb, formats: o.formats, asset: a })}
</details>
</div>`,
  );
}
export interface Specimen {
  slug: string;
  title: string;
  pathogen: string;
  host: string;
  modelUrl: string;
  format: string;
  thumbUrl: string | null;
  formats: string[];
}

export function landingPage(o: { specimens: Specimen[]; crops: { name: string; count: number }[]; otherCount: number; total: number; formats: { label: string; note: string }[]; creditNote: string; owner: boolean }): string {
  const first = o.specimens[0];
  const label = (s: Specimen) => `<p class="label-name">${h(s.title)}</p>
      ${s.pathogen ? `<p class="label-latin"><i>${h(s.pathogen)}</i></p>` : ''}
      ${s.host ? `<p class="label-host">on <i>${h(s.host)}</i></p>` : ''}
      <p class="label-formats">${s.formats.map((f) => `<span>${h(f)}</span>`).join('')}</p>
      <a class="label-link" href="/assets/${h(s.slug)}">Open specimen</a>`;
  const stage = first
    ? `<figure class="specimen">
  <section class="stage hero-stage" id="viewer" aria-label="3D specimen" data-model-url="${h(first.modelUrl)}" data-format="${h(first.format)}" data-state="loading">
    <div class="stage-canvas" tabindex="0" role="img" aria-label="Rotating 3D model of ${h(first.title)}. Drag to turn it; arrow keys rotate, plus and minus zoom."></div>
    <div class="stage-status" id="stage-status" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span class="stage-msg">Loading specimen&hellip;</span></div>
    <noscript><div class="stage-status static"><span class="stage-msg">Turn on JavaScript to see the specimen in 3D.</span></div></noscript>
    <figcaption class="specimen-label" id="specimen-label" aria-live="polite">
      ${label(first)}
    </figcaption>
  </section>
  ${
    o.specimens.length > 1
      ? `<div class="specimen-picker" role="group" aria-label="Choose a specimen">${o.specimens
          .map(
            (s, i) => `<button type="button" class="specimen-pick" aria-pressed="${i === 0}" data-model-url="${h(s.modelUrl)}" data-format="${h(s.format)}" data-label="${h(label(s))}" data-title="${h(s.title)}">
        ${s.thumbUrl ? `<img src="${h(s.thumbUrl)}" alt="" width="64" height="48">` : ''}<span>${h(s.title)}</span></button>`,
          )
          .join('')}</div>`
      : ''
  }
</figure>`
    : '';
  const crops = o.crops
    .map((c) => `<li><a href="/library?q=${encodeURIComponent(c.name)}"><span class="crop-name">${h(c.name)}</span><span class="crop-count">${c.count}</span></a></li>`)
    .join('');
  return layout(
    { title: 'Diseased crops in 3D', owner: o.owner, bodyClass: 'landing-body' },
    `<div class="wrap landing">
<section class="hero" aria-labelledby="hero-title">
  <div class="hero-copy">
    <h1 class="hero-title" id="hero-title">A herbarium of diseased crops you can turn in your hand.</h1>
    <p class="hero-lede">${o.total} textured models of infected leaves, whole plants and lab tools from the Plant Treatment VR project. Look at each one in 3D, then download it as GLB, OBJ or FBX with its textures.</p>
    <form class="hero-search" role="search" action="/library" method="get">
      <label for="hero-q">Find a crop or disease</label>
      <div class="hero-search-row">
        <input id="hero-q" name="q" type="search" placeholder="Try &ldquo;rust&rdquo; or &ldquo;tomato&rdquo;" autocomplete="off">
        <button type="submit" class="btn-primary">Search</button>
      </div>
    </form>
    <p class="hero-browse"><a href="/library">Browse all ${o.total} models</a></p>
  </div>
  ${stage}
</section>

<section class="crops" aria-labelledby="crops-title">
  <h2 id="crops-title">Browse by crop</h2>
  <ul class="crop-index">${crops}${o.otherCount ? `<li><a href="/library"><span class="crop-name">Lab equipment and tools</span><span class="crop-count">${o.otherCount}</span></a></li>` : ''}</ul>
</section>

<section class="formats-explainer" aria-labelledby="formats-title">
  <h2 id="formats-title">Every download, three ways</h2>
  <dl>${o.formats.map((f) => `<div><dt>${h(f.label)}</dt><dd>${h(f.note)}</dd></div>`).join('')}</dl>
  <p class="formats-credit">${h(o.creditNote)}</p>
</section>
</div>`,
  );
}