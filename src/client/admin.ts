// Owner upload flow: progress, automatic processing status, publish and retry.

const LABELS: Record<string, string> = {
  uploaded: 'Uploaded', processing: 'Processing', ready: 'Ready for review', published: 'Published', failed: 'Failed',
};

async function post(url: string): Promise<{ ok: boolean; error?: string; url?: string }> {
  const r = await fetch(url, { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, ...j };
}

function wireActions(root: ParentNode): void {
  const status = document.getElementById('action-status');
  root.querySelectorAll<HTMLButtonElement>('[data-publish]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await post(`/admin/api/versions/${b.dataset.publish}/publish`);
      if (status) status.textContent = r.ok ? 'Published.' : `Could not publish: ${r.error}`;
      if (r.ok) location.reload();
      else b.disabled = false;
    }),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-retry]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await post(`/admin/api/versions/${b.dataset.retry}/retry`);
      if (status) status.textContent = r.ok ? 'Processing again…' : `Could not retry: ${r.error}`;
      setTimeout(() => location.reload(), 1500);
    }),
  );
}
wireActions(document);

const form = document.getElementById('upload-form') as HTMLFormElement | null;
if (form) {
  const progressWrap = form.querySelector<HTMLElement>('.upload-progress')!;
  const progress = document.getElementById('upload-progress') as HTMLProgressElement;
  const progressText = document.getElementById('upload-progress-text')!;
  const status = document.getElementById('upload-status')!;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', form.action);
    progressWrap.hidden = false;
    status.textContent = 'Uploading…';
    status.dataset.status = 'uploading';
    form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled = true;
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const p = Math.round((ev.loaded / ev.total) * 100);
        progress.value = p;
        progressText.textContent = `${p}%`;
      }
    };
    xhr.onerror = () => {
      status.textContent = 'Upload failed: network error. Try again.';
      status.dataset.status = 'error';
      form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled = false;
    };
    xhr.onload = () => {
      let body: { error?: string; versionId?: string; assetId?: string; manageUrl?: string } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status !== 201 || !body.versionId) {
        status.textContent = `Upload rejected: ${body.error ?? `HTTP ${xhr.status}`}`;
        status.dataset.status = 'error';
        form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled = false;
        return;
      }
      progress.value = 100;
      progressText.textContent = '100%';
      status.textContent = 'Uploaded. Processing…';
      status.dataset.status = 'processing';
      const poll = async () => {
        const r = await fetch(`/admin/api/versions/${body.versionId}`);
        const v = (await r.json()) as { status: string; error?: string; issues?: string[] };
        const label = LABELS[v.status] ?? v.status;
        status.dataset.status = v.status;
        if (v.status === 'ready') {
          status.innerHTML = `${label}. <a href="/admin/assets/${body.assetId}/versions/${body.versionId}">Preview draft</a> · <a href="${body.manageUrl}">Review and publish</a>`;
        } else if (v.status === 'failed') {
          status.innerHTML = `${label}: ${v.error ?? 'processing failed'} <a href="${body.manageUrl}">Open asset</a>`;
        } else {
          status.textContent = `${label}${v.error ? ` (${v.error})` : ''}…`;
          setTimeout(poll, 700);
        }
      };
      void poll();
    };
    xhr.send(data);
  });
}