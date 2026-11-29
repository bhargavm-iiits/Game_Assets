# MyAssets

(Codebase name: Formroom. The site is branded MyAssets.)

A personal 3D asset showcase. Visitors search by name, open a real 3D preview, browse related models, inspect texture maps and download packages with their textures. The owner sees real views, unique viewers and downloads in a private dashboard and can upload and publish new assets.

- **Live website** [Browse MyAssets on Azure](https://game-assets-bhargav.eastasia.cloudapp.azure.com/)
- **Local URL:** http://localhost:3000
- **Owner pages:** http://localhost:3000/admin/assets, http://localhost:3000/admin/analytics (local default password `formroom-owner`)
- **Stack:** TypeScript on Node 24+ (runs `.ts` natively), Express 5, built-in `node:sqlite`, three.js viewer (GLB/glTF incl. Draco + WebP, OBJ/MTL, STL), Playwright.

## Quick start (Windows, this machine)

Node is not installed system-wide here; a portable Node 26 lives in `.tools/`. Double-click **`start-formroom.cmd`**, or in PowerShell:

```powershell
cd "C:\Users\Bhargav\Documents\ChatGPT\New project\Formroom"
$env:Path = "$PWD\.tools\node-v26.13.1-win-x64;$env:Path"
npm install                 # once
npx playwright install chromium   # once, for tests and thumbnails
npm run build:client        # browser bundle + Draco decoder -> public/
npm run import              # scan the source roots into data/formroom.sqlite
npm run thumbnails          # optional: render library card previews with the real viewer
npm run dev                 # http://localhost:3000 (web + in-process worker)
```

On another machine: install Node 24+ and run the same commands; point `FORMROOM_SOURCES` at your folders.

## Commands

| Command | What it does |
|---|---|
| `npm run import` | Recursively scans the configured roots, validates files, resolves companions, builds packages for rights-cleared assets, writes `data/import-report.json`. Idempotent: re-running reports `unchanged` and never duplicates. |
| `npm run thumbnails [-- --force]` | Renders a still of each previewable asset with headless Chromium. |
| `npm run dev` | Builds the client and starts the server from source. |
| `npm run build` | Production build: `public/js` (minified, code-split; three.js only loads on asset pages) and `dist/server.js`, `dist/worker.js`, `dist/import.js`. |
| `npm start` | Runs the production build (`NODE_ENV=production` recommended). |
| `npm run worker` | Standalone processing worker (use with `FORMROOM_INPROCESS_WORKER=0`). |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit`. |
| `npm run test:unit` | Node test runner: search scoring, importer, package contents, event semantics, job recovery. |
| `npm run test:e2e` | Playwright E01–E18 (desktop Chromium + 390 px mobile project). Run `npm run build` first so E15/E16 can exercise `dist/`. Report: `playwright-report/index.html`; traces/screenshots on failure in `test-results/`. |

## Configuration (environment variables or `.env`)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `FORMROOM_DATA_DIR` | `./data` | SQLite DB, generated packages, uploads, thumbnails (outside Git) |
| `FORMROOM_SOURCES` | VR + Teaching roots on `D:\3D-Projection` | `id\|Title\|modelsRoot\|imagesRoot` entries separated by `;`. Roots are read-only. |
| `FORMROOM_CONFIG_DIR` | `./config` | Location of `rights.json`, `catalog-overrides.json`, `import-rules.json` |
| `FORMROOM_OWNER_PASSWORD` | `formroom-owner` locally, **required** in production | Owner login |
| `FORMROOM_SECRET` | dev value locally, **required** in production | Signs sessions; HMAC key for pseudonymous viewer ids |
| `FORMROOM_SHOW_LOCAL` | `1` locally, `0` in production | List rights-unknown (local-only) assets for preview |
| `FORMROOM_INPROCESS_WORKER` | `1` | Run the processing worker inside the web process |
| `FORMROOM_MAX_UPLOAD_MB` | `1024` | Per-file upload limit |
| `FORMROOM_RETENTION_DAYS` | `400` | Raw analytics event retention |
| `FORMROOM_PUBLIC_URL` | `http://localhost:PORT` | Public base URL |
| `FORMROOM_IMPORT_ON_START` | unset | `1` = run the importer before serving |
| `FORMROOM_TEST_HOOKS` | `0` | Tests only: fault injection and throttled downloads |

Config files in `config/`:
- `formats.json`: the format catalog (GLB, glTF, FBX, OBJ, USDZ, STL), default format, notes shown to visitors.
- `import-rules.json`: ignored folders (caches, Unity `Library`, `node_modules`…), excluded prefixes with reasons, unsupported extensions, preview size cap, title suffix rules.
- `catalog-overrides.json`: per-asset title/description/aliases/tags (e.g. *Maize plant* with alias *corn*).
- `rights.json`: **the only way an asset becomes publicly downloadable.** Key = `<collectionId>:<path without extension>`.

## Rights model

- Assets listed in `rights.json` with `redistributable: true` are **public**: previews and packages for everyone.
- Everything else from the source roots is **local-only**: listed with preview on this machine (`FORMROOM_SHOW_LOCAL=1`), never downloadable, hidden entirely in production.
- Credits embedded in files (e.g. Sketchfab `asset.extras` CC-BY-4.0 author/source) are shown as data and labelled "Declared in file … not yet recorded by the owner". They are never treated as clearance.
- Uploads stay private drafts until the owner publishes. Publishing requires ticking "I have the right to let visitors download this asset".

To clear a real asset, add for example:
```json
{ "assets": { "vr-plant-treatment:Assets/Plant_Asstes/maize_corn_plant": {
  "license": "CC-BY-4.0", "credits": "gilles.schaeck (sketchfab.com/gilles.schaeck)", "redistributable": true } } }
```
then run `npm run import` (the asset gets a new version with packages; its URL stays the same).

## Import and search

- Model files are grouped by folder + basename (`Chilli_Anthracnose.glb` + `.fbx` = one asset, two formats). Textures never create assets.
- glTF buffers/images and OBJ `mtllib`/MTL maps are matched by **explicit reference only**, first in the models root, then at the same relative path in the images root. Same-named textures elsewhere are never substituted.
- GLB textures stay embedded; the original maps are exposed for preview and added to the GLB package under `textures/`.
- Skipped with exact reasons: partial downloads (`.node-download`, `.part`…), Git LFS pointers, truncated GLBs (header length ≠ file size), missing dependencies, unsupported formats (`.blend`…), cache folders.
- Search: case-insensitive; underscores, hyphens, punctuation and extra spaces are normalised; exact title, then alias, then prefix and token matches.
- Related: shared meaningful name/alias tokens weighted by rarity. Generic words (plant, model, asset, leaf, tree…) never count. Collection and tags break ties. The current asset and duplicate variants are excluded. The first three appear inline, with "See all related (n)" when there are more.

## Downloads

`GET /download/:assetId?format=glb&e=<eventId>` resolves the **published** version's prebuilt ZIP (`<slug>-<format>.zip`), streams it with `Content-Disposition`, `ETag`, `Accept-Ranges` and single-range support. Private, draft or rights-unknown assets return 404 or 409 with a recoverable message; a missing package file returns 503 with `Retry-After`.

Package contents: the model, required companions at their referenced relative paths, original texture maps (GLB: extracted to `textures/`), `CREDITS.txt` and `README.txt`. STL packages are geometry only and say so. Only original files and verified exports are offered; no conversion is faked by renaming. No converters are configured, so only original formats are offered.

## Analytics semantics

- **View:** one per meaningful page open. The page embeds a fresh event id; the browser confirms it once the page is visible (`POST /api/events/view`). There is a `<noscript>` pixel fallback. Drafts never count.
- **Unique viewer:** distinct pseudonymous browser per asset in the selected period. The `fr_vid` first-party cookie (random, ~400 days) is HMAC-hashed with `FORMROOM_SECRET` **and the asset id** before storage, so raw ids are never stored and viewers cannot be linked across assets. The dashboard total sums per-asset uniques. Browsers sending Global Privacy Control or DNT get no cookie; their views count but not toward unique viewers. No names, IPs, user agents or fingerprints are stored.
- **Download:** one per logical download, counted at the strongest server-side milestone available: **the response containing the final byte completed (`finish`) without the client aborting.** HEAD requests, aborted transfers, partial ranges that don't include the last byte, and repeat deliveries of the same event id (range resumes, retries) do not add counts. Event writes are idempotent (`INSERT OR IGNORE` on the event id, in the same transaction as the counter).
- **Retention:** raw events are deleted after `FORMROOM_RETENTION_DAYS` (default 400). All-time public counters are kept. Date filters only see retained events.
- Public counters (`/api/assets/:slug/counters`) are separate from the owner-only dashboard (`/admin/analytics`, `/api/analytics`). Counts start at zero; no demo numbers ship.

## Uploads and background processing

`/admin/assets` → **Upload asset**: model + textures/companions, name, collection, description, other names, license and credits → upload (progress bar) → status moves **Uploaded → Processing → Ready for review** (or **Failed** with the validation message) → **Preview draft** → **Publish**.

- Files are written to `data/store/uploads/<version>/` before the job is created. The job is a row in SQLite (`jobs`), unique per version, so retries never duplicate assets or packages (packages are upserted per version+format).
- Processing reuses the importer pipeline: content-signature validation → explicit dependency matching (flat uploads are matched only when exactly one attached file has the referenced name) → texture labels → preview → ZIP packages.
- Bounded retries: 3 attempts with exponential backoff; validation errors fail immediately. **Retry processing** re-queues a failed version. Jobs left running by a crashed worker are re-queued on worker start.
- Updating an asset uploads a new version; the live version keeps serving until the new one is Ready and published.
- **Monitor:** the worker logs to stdout; `npm run worker` prints job counts every minute; `/admin/assets` shows per-version status and errors.

## API (minimal)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/catalog?q=` | Published, visible assets (search-ranked) |
| GET | `/api/assets/:slug` | Metadata, preview URL, formats (availability + reason), textures, related, public counters |
| GET | `/api/assets/:slug/counters` | Public view/download counts |
| POST | `/api/events/view` | `{assetId, eventId}`, idempotent |
| GET/HEAD | `/download/:assetId?format=&e=` | Package delivery |
| GET | `/media/v/:versionId/<file>` | Allowlisted preview/texture files (published or owner) |
| GET | `/api/analytics?from=&to=&collection=&asset=` | Owner only |
| POST | `/admin/api/uploads`, `/admin/api/versions/:id/{publish,retry}`; GET `/admin/api/versions/:id` | Owner only |

## Production deployment notes

- Set `NODE_ENV=production`, `FORMROOM_OWNER_PASSWORD`, `FORMROOM_SECRET`, `FORMROOM_PUBLIC_URL`, and terminate HTTPS at a reverse proxy (cookies get `Secure` behind `X-Forwarded-Proto: https`).
- Storage: the current adapter (`src/server/storage.ts`) serves allowlisted keys from local disk (`data/store` + read-only source roots). For hosting, sync rights-cleared originals and `data/store` to durable storage on the host (a persistent volume works as-is). An object-storage adapter (S3/R2 with short-lived signed URLs) is **not implemented yet**. With signed URLs, the download milestone would become "delivery URL issued", a weaker milestone; document it if you switch.
- Large files stay outside Git (`.gitignore` excludes `data/`, `dist/`, `public/js`, `.tools/`).

## Tests

`npm run test:unit` (31 tests) and `npm run test:e2e` (40 runs: 32 desktop + 8 mobile). Each run builds fresh isolated data under `tests/.tmp/` from deterministic fixtures (`tests/fixtures/make-fixtures.ts`): textured GLB/glTF/STL crate, OBJ+MTL, corn models, unrelated models, an unrenderable preview, a rights-unknown asset, a large terrain (~9 MB) and broken/partial/LFS/unsupported files. E02 additionally opens the real maize GLB when `D:\3D-Projection\3D_assets\VR-Plant-Treatment` exists (skipped otherwise). No real user data or telemetry is used.
