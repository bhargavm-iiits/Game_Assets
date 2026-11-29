// Progressive enhancement for public pages. Pages are fully usable without this script.

function eventId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
}

function updateCounters(c: { views: number; downloads: number }): void {
  const v = document.getElementById('view-count');
  const d = document.getElementById('download-count');
  if (v) v.textContent = plural(c.views, 'view');
  if (d) d.textContent = plural(c.downloads, 'download');
}

// "/" focuses the search field.
document.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  if (e.key === '/' && !/input|textarea|select/i.test(t.tagName) && !t.isContentEditable) {
    e.preventDefault();
    document.getElementById('site-search')?.focus();
  }
});

const article = document.querySelector<HTMLElement>('article.asset');
if (article) {
  const assetId = article.dataset.assetId!;
  const isDraft = article.dataset.draft === '1';

  // A view counts once the page has actually been shown to the person.
  const sendView = () => {
    if (isDraft) return;
    const body = JSON.stringify({ assetId, eventId: article.dataset.viewEvent });
    fetch('/api/events/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j?.counters && updateCounters(j.counters))
      .catch(() => {});
  };
  if (document.visibilityState === 'visible') sendView();
  else document.addEventListener('visibilitychange', function once() {
    if (document.visibilityState === 'visible') {
      document.removeEventListener('visibilitychange', once);
      sendView();
    }
  });

  const select = document.getElementById('format') as HTMLSelectElement | null;
  const note = document.getElementById('format-note');
  select?.addEventListener('change', () => {
    const opt = select.selectedOptions[0];
    if (note && opt) note.textContent = opt.dataset.note ?? '';
  });

  const form = document.getElementById('download-form') as HTMLFormElement | null;
  const status = document.getElementById('download-status');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fmt = select?.value ?? '';
    const url = `/download/${encodeURIComponent(assetId)}?format=${encodeURIComponent(fmt)}&e=${eventId()}`;
    if (status) status.textContent = 'Preparing download…';
    try {
      const head = await fetch(url, { method: 'HEAD' });
      if (!head.ok) {
        if (status) status.innerHTML = head.status === 409 ? 'This package is unavailable for the selected format.' : 'The package could not be reached. <button type="button" class="linklike" id="retry-download">Retry</button>';
        document.getElementById('retry-download')?.addEventListener('click', () => form.requestSubmit());
        return;
      }
    } catch {
      if (status) status.textContent = 'Network problem. Check your connection and try again.';
      return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (status) status.textContent = 'Download started.';
    // Refresh the public counter once the transfer has had time to complete.
    let tries = 0;
    const slug = location.pathname.split('/').pop();
    const poll = () =>
      fetch(`/api/assets/${slug}/counters`)
        .then((r) => r.json())
        .then((c) => {
          updateCounters(c);
          if (++tries < 5) setTimeout(poll, 1500);
        })
        .catch(() => {});
    setTimeout(poll, 800);
  });

  const stage = document.querySelector<HTMLElement>('#viewer[data-model-url]');
  if (stage) {
    import('./viewer.ts')
      .then((m) => m.mountViewer(stage))
      .catch((err) => {
        stage.dataset.state = 'error';
        const msg = stage.querySelector('.stage-msg');
        if (msg) msg.textContent = `The 3D viewer could not load (${(err as Error).message}). The download still works.`;
      });
  }
}
// Landing page: a live specimen with a picker. One model is loaded at a time; switching disposes the previous one.
const hero = document.querySelector<HTMLElement>('.hero-stage[data-model-url]');
if (hero) {
  let dispose: (() => void) | undefined;
  let loadSeq = 0;
  const load = async () => {
    const seq = ++loadSeq;
    hero.dataset.state = 'loading';
    dispose?.();
    dispose = undefined;
    // Fresh canvas host each time so per-mount listeners never pile up.
    const old = hero.querySelector('.stage-canvas')!;
    const host = old.cloneNode(false) as HTMLElement;
    old.replaceWith(host);
    const status = hero.querySelector<HTMLElement>('.stage-status');
    if (status) {
      status.hidden = false;
      const msg = status.querySelector('.stage-msg');
      if (msg) msg.textContent = 'Loading specimen…';
    }
    const m = await import('./viewer.ts');
    const d = await m.mountViewer(hero);
    if (seq !== loadSeq) d?.();
    else dispose = d;
  };
  void load();
  const label = document.getElementById('specimen-label');
  document.querySelectorAll<HTMLButtonElement>('.specimen-pick').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.getAttribute('aria-pressed') === 'true') return;
      document.querySelectorAll('.specimen-pick').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      hero.dataset.modelUrl = b.dataset.modelUrl;
      hero.dataset.format = b.dataset.format;
      hero.querySelector('.stage-canvas')?.setAttribute('aria-label', `Rotating 3D model of ${b.dataset.title}. Drag to turn it; arrow keys rotate, plus and minus zoom.`);
      if (label && b.dataset.label) label.innerHTML = b.dataset.label;
      void load();
    }),
  );
}