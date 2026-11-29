import fs from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import express, { type Request, type Response, type NextFunction } from 'express';
import busboy from 'busboy';
import type { Ctx } from './pipeline.ts';
import { publishVersion, guessMime, ValidationError } from './pipeline.ts';
import { enqueueProcess } from './jobs.ts';
import {
  getAsset, getAssetBySlug, getVersion, newId, nextSeq, uniqueSlug, tx,
  type AssetRow, type VersionMeta, type VersionRow,
} from './db.ts';
import { isVisible, visibleAssets, toCard, assetVM } from './catalog.ts';
import { searchAssets, relatedAssets } from './search.ts';
import { slugify } from './names.ts';
import { recordEvent, publicCounters, dashboard, newEventId, EVENT_ID_RE } from './analytics.ts';
import { checkPassword, createSession, destroySession, isOwner, ensureViewerId, readViewerId } from './auth.ts';
import * as V from './views.ts';
import type { StoredObject } from './storage.ts';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export function createApp(ctx: Ctx): express.Express {
  const { db, cfg, storage } = ctx;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    next();
  });

  // Same-origin check for state-changing requests (cookies are SameSite as well).
  app.use((req, res, next) => {
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
      const origin = req.get('origin');
      if (origin) {
        try {
          if (new URL(origin).host !== req.get('host')) return void res.status(403).json({ error: 'Cross-origin request refused' });
        } catch {
          return void res.status(403).json({ error: 'Bad origin' });
        }
      }
    }
    next();
  });

  app.use(
    express.static(path.join(cfg.appRoot, 'public'), {
      index: false,
      maxAge: cfg.production ? '1h' : 0,
    }),
  );

  const owner = (req: Request) => isOwner(ctx, req);
  const requireOwner = (api: boolean) => (req: Request, res: Response, next: NextFunction) => {
    if (owner(req)) return next();
    if (api) return void res.status(401).json({ error: 'Owner sign-in required' });
    res.redirect(303, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
  };

  const notFound = (req: Request, res: Response, heading = 'Asset not found', body = 'There is no published asset at this address. It may have been renamed or is not public.') =>
    res.status(404).type('html').send(V.messagePage({ title: 'Not found', status: '404', heading, body: V.h(body), owner: owner(req) }));

  // ---------- public pages ----------

  const FORMAT_COPY: Record<string, string> = {
    glb: 'One file with the textures inside. Opens in Blender, Unity, Godot and web viewers.',
    obj: 'The model, its material file and the texture images. Opens in almost every 3D program.',
    fbx: 'One file with the textures embedded. Made for Unity, Unreal and Maya.',
    gltf: 'A glTF file with its buffers and texture images alongside.',
    stl: 'Geometry only, for 3D printing. Textures are not part of STL.',
    usdz: 'A single archive for Apple AR Quick Look.',
  };

  app.get('/', (req, res) => {
    if (typeof req.query.q === 'string') return void res.redirect(302, `/library?q=${encodeURIComponent(req.query.q)}`);
    ensureViewerId(req, res);
    const isOwn = owner(req);
    const visible = visibleAssets(ctx, isOwn);
    const cards = visible.map((a) => toCard(ctx, a));
    const landing = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'landing.json'), 'utf8')) as { specimens?: { slug: string; pathogen: string; host: string }[]; crops?: string[] };
      } catch {
        return {};
      }
    })();
    const toSpecimen = (a: AssetRow, extra: { pathogen: string; host: string }): V.Specimen | null => {
      const v = getVersion(db, a.published_version_id!);
      if (!v) return null;
      const vm = assetVM(ctx, a, v);
      if (!vm.preview) return null;
      return { slug: a.slug, title: a.title, ...extra, modelUrl: vm.preview.url, format: vm.preview.format, thumbUrl: v.thumb_key ? `/media/thumb/${v.id}.png` : null, formats: vm.formats.filter((f) => f.available).map((f) => f.def.label) };
    };
    let specimens = (landing.specimens ?? [])
      .map((s) => {
        const a = visible.find((x) => x.slug === s.slug);
        return a ? toSpecimen(a, { pathogen: s.pathogen, host: s.host }) : null;
      })
      .filter((s): s is V.Specimen => !!s)
      .slice(0, 5);
    if (!specimens.length) specimens = visible.map((a) => toSpecimen(a, { pathogen: '', host: '' })).filter((s): s is V.Specimen => !!s).slice(0, 1);
    const inCrop = new Set<string>();
    const crops = (landing.crops ?? [])
      .map((name) => {
        const hits = searchAssets(name, cards);
        hits.forEach((c) => inCrop.add(c.id));
        return { name, count: hits.length };
      })
      .filter((c) => c.count > 0);
    const cc = visible.filter((a) => /^CC-BY/i.test(a.license)).length;
    const creditNote = cc
      ? `Every package includes a credits file. ${cc} model${cc === 1 ? '' : 's'} by Sketchfab authors ${cc === 1 ? 'is' : 'are'} shared under CC-BY-4.0, so keep the attribution when you use ${cc === 1 ? 'it' : 'them'}.`
      : 'Every package includes a credits file with the license for that model.';
    const formats = cfg.offeredFormats.map((id) => ({ label: cfg.formats.find((f) => f.id === id)?.label ?? id.toUpperCase(), note: FORMAT_COPY[id] ?? '' }));
    res.type('html').send(V.landingPage({ specimens, crops, otherCount: cards.length - inCrop.size, total: cards.length, formats, creditNote, owner: isOwn }));
  });

  app.get('/library', (req, res) => {
    ensureViewerId(req, res);
    const isOwn = owner(req);
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
    const all = visibleAssets(ctx, isOwn).map((a) => toCard(ctx, a));
    const cards = searchAssets(q, all);
    const localNote = all.length > 0 && visibleAssets(ctx, isOwn).some((a) => a.visibility === 'local');
    res.type('html').send(V.libraryPage({ q: q.trim(), cards, total: all.length, owner: isOwn, localNote }));
  });

  const loadPublic = (req: Request): { asset: AssetRow; version: VersionRow } | null => {
    const a = getAssetBySlug(db, String(req.params.slug));
    if (!a || !isVisible(ctx, a, owner(req))) return null;
    const v = getVersion(db, a.published_version_id!);
    return v ? { asset: a, version: v } : null;
  };

  const relatedFor = (asset: AssetRow, isOwn: boolean) => {
    const cards = visibleAssets(ctx, isOwn).map((a) => toCard(ctx, a));
    const me = cards.find((c) => c.id === asset.id) ?? toCard(ctx, asset);
    return relatedAssets(me, cards);
  };

  app.get('/assets/:slug', (req, res) => {
    ensureViewerId(req, res);
    const found = loadPublic(req);
    if (!found) return void notFound(req, res);
    const isOwn = owner(req);
    const related = relatedFor(found.asset, isOwn);
    res.type('html').send(
      V.assetPage({
        vm: assetVM(ctx, found.asset, found.version),
        related,
        relatedTotal: related.length,
        counters: publicCounters(ctx, found.asset.id),
        viewEventId: newEventId(),
        owner: isOwn,
      }),
    );
  });

  app.get('/assets/:slug/related', (req, res) => {
    const found = loadPublic(req);
    if (!found) return void notFound(req, res);
    res.type('html').send(V.relatedPage({ asset: found.asset, related: relatedFor(found.asset, owner(req)), owner: owner(req) }));
  });

  // ---------- public API ----------

  app.get('/api/catalog', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const cards = searchAssets(q, visibleAssets(ctx, owner(req)).map((a) => toCard(ctx, a)));
    res.json({ query: q, count: cards.length, assets: cards.map((c) => ({ id: c.id, slug: c.slug, title: c.title, collection: c.collection, thumbnail: c.thumbUrl, url: `/assets/${c.slug}` })) });
  });

  app.get('/api/assets/:slug', (req, res) => {
    const found = loadPublic(req);
    if (!found) return void res.status(404).json({ error: 'Not found' });
    const vm = assetVM(ctx, found.asset, found.version);
    const related = relatedFor(found.asset, owner(req));
    res.json({
      id: found.asset.id,
      slug: found.asset.slug,
      title: found.asset.title,
      collection: found.asset.collection,
      description: found.asset.description,
      license: found.asset.license,
      credits: found.asset.credits,
      preview: vm.preview,
      formats: vm.formats.map((f) => ({ format: f.def.id, available: f.available, reason: f.reason || undefined, size: f.pkg?.size, download: f.available ? `/download/${found.asset.id}?format=${f.def.id}` : undefined })),
      textures: vm.textures.map((t) => ({ name: t.name, label: t.label, material: t.material, url: t.url })),
      related: related.map((r) => ({ slug: r.slug, title: r.title })),
      counters: publicCounters(ctx, found.asset.id),
    });
  });

  app.get('/api/assets/:slug/counters', (req, res) => {
    const found = loadPublic(req);
    if (!found) return void res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.json(publicCounters(ctx, found.asset.id));
  });

  const recordView = (req: Request, assetId: string, eventId: string): boolean => {
    const a = getAsset(db, assetId);
    if (!a || !a.published_version_id || !isVisible(ctx, a, owner(req))) return false;
    return recordEvent(ctx, { id: `v-${eventId}`, kind: 'view', assetId: a.id, collectionId: a.collection_id, viewerId: readViewerId(req) });
  };

  app.post('/api/events/view', express.json({ limit: '4kb', type: ['application/json', 'text/plain'] }), (req, res) => {
    const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body ?? {}) as { assetId?: string; eventId?: string };
    if (!body.assetId || !body.eventId || !EVENT_ID_RE.test(body.eventId)) return void res.status(400).json({ error: 'assetId and eventId are required' });
    const recorded = recordView(req, body.assetId, body.eventId);
    res.status(202).json({ recorded, counters: publicCounters(ctx, body.assetId) });
  });

  app.get('/api/events/view.gif', (req, res) => {
    const assetId = String(req.query.asset ?? '');
    const e = String(req.query.e ?? '');
    if (assetId && EVENT_ID_RE.test(e)) recordView(req, assetId, e);
    res.setHeader('Cache-Control', 'no-store');
    res.type('image/gif').send(GIF);
  });

  // ---------- downloads ----------

  const handleDownload = (req: Request, res: Response) => {
    const a = getAsset(db, String(req.params.assetId));
    const isOwn = owner(req);
    if (!a || !a.published_version_id || !isVisible(ctx, a, isOwn)) return void notFound(req, res, 'Package not found', 'This download link does not match a published asset.');
    const version = getVersion(db, a.published_version_id)!;
    const vm = assetVM(ctx, a, version);
    const format = String(req.params.format ?? req.query.format ?? vm.defaultFormat ?? '').toLowerCase();
    const fo = vm.formats.find((f) => f.def.id === format);
    if (!fo) return void notFound(req, res, 'Unknown format', `"${format}" is not a format offered by MyAssets.`);
    if (!fo.available || !fo.pkg) {
      return void res
        .status(409)
        .type('html')
        .send(V.messagePage({ title: 'Package unavailable', status: 'Package unavailable', heading: `${fo.def.label} package unavailable for ${a.title}`, body: `${V.h(vm.downloadReason || `This format is ${fo.reason}.`)} <a href="/assets/${V.h(a.slug)}">Back to ${V.h(a.title)}</a>`, owner: isOwn }));
    }
    const obj = storage.stat(fo.pkg.store_key);
    if (!obj) {
      res.setHeader('Retry-After', '30');
      return void res.status(503).type('html').send(V.messagePage({ title: 'Try again', status: 'Temporarily unavailable', heading: 'The package is temporarily unavailable', body: `Please retry in a moment. <a href="/assets/${V.h(a.slug)}">Back to ${V.h(a.title)}</a>`, owner: isOwn }));
    }
    const filename = fo.pkg.filename;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', `"${fo.pkg.sha256}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Formroom-Format', fo.def.id);
    const eParam = typeof req.query.e === 'string' && EVENT_ID_RE.test(req.query.e) ? req.query.e : null;
    const eventId = eParam ?? newEventId();
    res.setHeader('X-Formroom-Event', eventId);
    sendObject(req, res, obj, {
      throttle: cfg.testHooks && req.query.slow === '1',
      onComplete: () => {
        recordEvent(ctx, { id: `d-${eventId}`, kind: 'download', assetId: a.id, collectionId: a.collection_id, viewerId: readViewerId(req), format: fo.def.id });
      },
    });
  };
  app.get('/download/:assetId', handleDownload);
  app.get('/download/:assetId/:format', handleDownload);

  // ---------- media (previews, texture maps, thumbnails) ----------

  app.get('/media/v/:versionId/*path', (req, res) => {
    const v = getVersion(db, String(req.params.versionId));
    if (!v) return void res.status(404).end();
    const a = getAsset(db, v.asset_id);
    const isOwn = owner(req);
    const live = a && a.published_version_id === v.id && isVisible(ctx, a, isOwn);
    if (!live && !isOwn) return void res.status(404).end();
    const p = req.params.path as unknown as string[] | string;
    const name = Array.isArray(p) ? p.join('/') : String(p);
    let file = db.prepare('SELECT * FROM files WHERE version_id = ? AND name = ?').get(v.id, name) as { store_key: string; mime: string; name: string } | undefined;
    if (!file) {
      // Model formats like FBX reference maps by the author's absolute path; accept a unique basename match within this version.
      const base = name.split(/[\\/]/).pop()!.toLowerCase();
      const all = db.prepare("SELECT * FROM files WHERE version_id = ? AND role <> 'model'").all(v.id) as { store_key: string; mime: string; name: string }[];
      const matches = all.filter((f) => f.name.split('/').pop()!.toLowerCase() === base);
      if (matches.length === 1) file = matches[0];
    }
    if (!file) return void res.status(404).end();
    const obj = storage.stat(file.store_key);
    if (!obj) return void res.status(404).end();
    res.setHeader('Content-Type', file.mime || guessMime(file.name));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', live && a!.visibility === 'public' ? 'public, max-age=3600' : 'private, max-age=600');
    sendObject(req, res, obj, {});
  });

  app.get('/media/thumb/:file', (req, res) => {
    const id = String(req.params.file).replace(/\.png$/, '');
    const v = getVersion(db, id);
    if (!v?.thumb_key) return void res.status(404).end();
    const a = getAsset(db, v.asset_id);
    const isOwn = owner(req);
    if (!isOwn && !(a && a.published_version_id === v.id && isVisible(ctx, a, false))) return void res.status(404).end();
    const obj = storage.stat(v.thumb_key);
    if (!obj) return void res.status(404).end();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    sendObject(req, res, obj, {});
  });

  // ---------- owner ----------

  app.get('/admin', (req, res) => res.redirect(303, owner(req) ? '/admin/assets' : '/admin/login'));
  app.get('/admin/login', (req, res) => {
    if (owner(req)) return void res.redirect(303, '/admin/analytics');
    res.type('html').send(V.loginPage({ next: typeof req.query.next === 'string' ? req.query.next : undefined }));
  });
  app.post('/admin/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const pw = String(req.body?.password ?? '');
    const nextUrl = String(req.body?.next ?? '/admin/analytics');
    const safeNext = nextUrl.startsWith('/admin') && !nextUrl.startsWith('//') ? nextUrl : '/admin/analytics';
    if (!checkPassword(ctx, pw)) return void res.status(401).type('html').send(V.loginPage({ error: 'That password is not correct.', next: safeNext }));
    createSession(ctx, req, res);
    res.redirect(303, safeNext);
  });
  app.post('/admin/logout', (req, res) => {
    destroySession(ctx, req, res);
    res.redirect(303, '/');
  });

  const collections = () => db.prepare('SELECT DISTINCT collection_id AS id, collection AS title FROM assets ORDER BY collection').all() as { id: string; title: string }[];

  app.get('/admin/analytics', requireOwner(false), (req, res) => {
    const q = req.query;
    const dateOk = (s: unknown) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined);
    const filter = {
      from: dateOk(q.from),
      to: dateOk(q.to),
      collectionId: typeof q.collection === 'string' && q.collection ? q.collection : undefined,
      assetId: typeof q.asset === 'string' && q.asset ? q.asset : undefined,
    };
    const d = dashboard(ctx, filter);
    const assets = (db.prepare('SELECT id, title FROM assets WHERE published_version_id IS NOT NULL ORDER BY title').all() as { id: string; title: string }[]);
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(V.analyticsPage({ ...d, filter, collections: collections(), assets, retentionDays: cfg.retentionDays }));
  });

  app.get('/api/analytics', requireOwner(true), (req, res) => {
    const q = req.query;
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      dashboard(ctx, {
        from: typeof q.from === 'string' ? q.from : undefined,
        to: typeof q.to === 'string' ? q.to : undefined,
        collectionId: typeof q.collection === 'string' && q.collection ? q.collection : undefined,
        assetId: typeof q.asset === 'string' && q.asset ? q.asset : undefined,
      }),
    );
  });

  const versionsOf = (assetId: string) => db.prepare('SELECT * FROM versions WHERE asset_id = ? ORDER BY seq DESC').all(assetId) as unknown as VersionRow[];
  const formatIds = () => cfg.formats.map((f) => f.id);

  app.get('/admin/assets', requireOwner(false), (_req, res) => {
    const assets = (db.prepare('SELECT * FROM assets ORDER BY (origin = \'upload\') DESC, updated_at DESC').all() as unknown as AssetRow[]).map((asset) => ({ asset, versions: versionsOf(asset.id) }));
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(V.adminAssetsPage({ assets, collections: collections(), maxUploadMb: Math.round(cfg.maxUploadBytes / 1048576), formats: formatIds() }));
  });

  app.get('/admin/assets/:id', requireOwner(false), (req, res) => {
    const a = getAsset(db, String(req.params.id));
    if (!a) return void notFound(req, res);
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(V.adminAssetPage({ asset: a, versions: versionsOf(a.id), collections: collections(), maxUploadMb: Math.round(cfg.maxUploadBytes / 1048576), formats: formatIds() }));
  });

  app.get('/admin/assets/:id/versions/:vid', requireOwner(false), (req, res) => {
    const a = getAsset(db, String(req.params.id));
    const v = getVersion(db, String(req.params.vid));
    if (!a || !v || v.asset_id !== a.id) return void notFound(req, res);
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(V.assetPage({ vm: assetVM(ctx, a, v), related: [], relatedTotal: 0, counters: publicCounters(ctx, a.id), viewEventId: newEventId(), owner: true, draft: true }));
  });

  app.get('/admin/api/versions/:id', requireOwner(true), (req, res) => {
    const v = getVersion(db, String(req.params.id));
    if (!v) return void res.status(404).json({ error: 'Not found' });
    const job = db.prepare('SELECT status, attempts, last_error FROM jobs WHERE version_id = ?').get(v.id);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ id: v.id, assetId: v.asset_id, seq: v.seq, status: v.status, statusLabel: V.statusLabel(v.status), error: v.error, issues: JSON.parse(v.issues), formats: JSON.parse(v.formats), job });
  });

  app.post('/admin/api/versions/:id/publish', requireOwner(true), (req, res) => {
    try {
      publishVersion(ctx, String(req.params.id));
      const v = getVersion(db, String(req.params.id))!;
      const a = getAsset(db, v.asset_id)!;
      res.json({ ok: true, status: v.status, url: `/assets/${a.slug}` });
    } catch (e) {
      res.status(e instanceof ValidationError ? 409 : 500).json({ error: (e as Error).message });
    }
  });

  app.post('/admin/api/versions/:id/retry', requireOwner(true), (req, res) => {
    const v = getVersion(db, String(req.params.id));
    if (!v) return void res.status(404).json({ error: 'Not found' });
    if (v.status === 'published') return void res.status(409).json({ error: 'Version is already published' });
    enqueueProcess(ctx, v.id, { reset: true });
    res.json({ ok: true, status: 'processing' });
  });

  app.post('/admin/api/uploads', requireOwner(true), (req, res) => handleUpload(ctx, req, res));

  // ---------- test hooks (only with FORMROOM_TEST_HOOKS=1) ----------
  if (cfg.testHooks) {
    app.post('/api/test/fault', express.json(), (req, res) => {
      const key = req.body?.versionId ? `fault:${req.body.versionId}` : 'fault:any';
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(req.body?.count ?? 1));
      res.json({ ok: true, key });
    });
  }

  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/media/')) return void res.status(404).json({ error: 'Not found' });
    notFound(req, res, 'Page not found', 'This page does not exist.');
  });

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    if (res.headersSent) return void res.destroy();
    if (req.path.startsWith('/api/') || req.path.startsWith('/admin/api/')) return void res.status(500).json({ error: 'Internal error' });
    res.status(500).type('html').send(V.messagePage({ title: 'Error', status: '500', heading: 'Something went wrong', body: 'Please try again.' }));
  });

  return app;
}

/** Stream a stored object with single-range support. onComplete fires only after the final byte was written. */
function sendObject(req: Request, res: Response, obj: StoredObject, opts: { onComplete?: () => void; throttle?: boolean }): void {
  const size = obj.size;
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = req.headers.range;
  const ifRange = req.headers['if-range'];
  const etag = res.getHeader('ETag');
  if (range && (!ifRange || ifRange === etag)) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return void res.status(416).end();
    }
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]));
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start > end || start >= size) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return void res.status(416).end();
    }
    status = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.status(status);
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') return void res.end();
  const stream: Readable = obj.open({ start, end });
  let src: Readable = stream;
  if (opts.throttle) {
    const t = new Transform({
      highWaterMark: 1024,
      transform(chunk: Buffer, _enc, cb) {
        let i = 0;
        const push = () => {
          if (i >= chunk.length) return cb();
          this.push(chunk.subarray(i, i + 1024));
          i += 1024;
          setTimeout(push, 15);
        };
        push();
      },
    });
    src = stream.pipe(t);
  }
  const includesLastByte = end === size - 1;
  res.on('finish', () => {
    if (includesLastByte && opts.onComplete) opts.onComplete();
  });
  res.on('close', () => {
    if (!res.writableFinished) stream.destroy();
  });
  stream.on('error', () => res.destroy());
  src.pipe(res);
}

function handleUpload(ctx: Ctx, req: Request, res: Response): void {
  const { db, cfg, storage } = ctx;
  const versionId = newId('v');
  const fields: Record<string, string> = {};
  const saved: { field: string; name: string; rel: string; size: number }[] = [];
  const errors: string[] = [];
  const writes: Promise<void>[] = [];
  const names = new Set<string>();
  let bb: busboy.Busboy;
  try {
    bb = busboy({ headers: req.headers, limits: { fileSize: cfg.maxUploadBytes, files: 300, fields: 40, fieldSize: 64 * 1024 } });
  } catch {
    return void res.status(400).json({ error: 'Expected a multipart form upload' });
  }
  bb.on('field', (name, val) => {
    fields[name] = val;
  });
  bb.on('file', (field, stream, info) => {
    const name = path.basename(info.filename || '').replace(/[^\w.\- ()]+/g, '_');
    if (!name) return void stream.resume();
    if (names.has(name.toLowerCase())) {
      errors.push(`Two files are named ${name}; rename one and upload again.`);
      return void stream.resume();
    }
    names.add(name.toLowerCase());
    const rel = `uploads/${versionId}/${name}`;
    const dest = storage.storePath(rel);
    const out = fs.createWriteStream(dest);
    let size = 0;
    let truncated = false;
    stream.on('data', (c: Buffer) => (size += c.length));
    stream.on('limit', () => {
      truncated = true;
    });
    writes.push(
      new Promise((resolve) => {
        out.on('close', () => {
          if (truncated) {
            errors.push(`${name} is larger than the ${Math.round(cfg.maxUploadBytes / 1048576)} MB upload limit.`);
            fs.rmSync(dest, { force: true });
          } else saved.push({ field, name, rel, size });
          resolve();
        });
        out.on('error', (e) => {
          errors.push(`Could not store ${name}: ${e.message}`);
          resolve();
        });
      }),
    );
    stream.pipe(out);
  });
  bb.on('error', (e) => {
    errors.push(`Upload failed: ${(e as Error).message}`);
  });
  bb.on('close', async () => {
    await Promise.all(writes);
    const cleanup = () => fs.rmSync(path.join(cfg.storeDir, 'uploads', versionId), { recursive: true, force: true });
    const model = saved.find((s) => s.field === 'model');
    const ext = model ? path.extname(model.name).toLowerCase() : '';
    const fmt = cfg.formats.find((f) => f.extensions.includes(ext));
    if (!model && !errors.length) errors.push('Choose a model file to upload.');
    if (model && !fmt) errors.push(`Unsupported model format "${ext || model.name}". Accepted: ${cfg.formats.map((f) => f.extensions.join('/')).join(', ')}.`);
    const title = (fields.title ?? '').trim();
    if (!title) errors.push('Enter a name for the asset.');
    let existing: AssetRow | undefined;
    if (fields.assetId) {
      existing = getAsset(db, fields.assetId);
      if (!existing) errors.push('The asset you are updating no longer exists.');
    }
    if (errors.length) {
      cleanup();
      return void res.status(errors.some((e) => e.includes('upload limit')) ? 413 : 400).json({ error: errors.join(' '), errors });
    }
    const collection = (fields.collection ?? '').trim() || 'Uploads';
    const meta: VersionMeta = {
      title,
      description: (fields.description ?? '').trim(),
      collectionId: slugify(collection),
      collection,
      license: (fields.license ?? '').trim() || 'Not recorded',
      credits: (fields.credits ?? '').trim() || 'Not recorded',
      redistributable: fields.redistributable === '1' || fields.redistributable === 'on',
      aliases: (fields.aliases ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      tags: [],
    };
    const t = Date.now();
    const assetId = tx(db, () => {
      let id = existing?.id;
      if (!id) {
        id = newId('a');
        db.prepare(
          `INSERT INTO assets (id, slug, source_key, collection_id, collection, title, description, aliases, tags, license, credits, redistributable, visibility, origin, created_at, updated_at)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?, '[]', ?, ?, 0, 'private', 'upload', ?, ?)`,
        ).run(id, uniqueSlug(db, slugify(title)), meta.collectionId, collection, title, meta.description, JSON.stringify(meta.aliases), meta.license, meta.credits, t, t);
      }
      db.prepare("INSERT INTO versions (id, asset_id, seq, status, origin, meta, created_at, updated_at) VALUES (?, ?, ?, 'uploaded', 'upload', ?, ?, ?)").run(
        versionId, id, nextSeq(db, id), JSON.stringify(meta), t, t,
      );
      for (const s of saved) {
        const isModel = s === model;
        db.prepare('INSERT INTO files (id, version_id, role, format, name, store_key, size, mime) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          newId('f'), versionId, isModel ? 'model' : 'companion', isModel ? fmt!.id : null, s.name, `store:${s.rel}`, s.size, guessMime(s.name),
        );
      }
      return id;
    });
    enqueueProcess(ctx, versionId);
    res.status(201).json({ ok: true, assetId, versionId, status: 'processing', manageUrl: `/admin/assets/${assetId}` });
  });
  req.pipe(bb);
}