'use strict';

// ── IndexedDB — shared with popup, same extension origin ─────────────────────

async function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pagesnap-db', 1);
    req.onupgradeneeded = e => e.target.result.createObjectStore('handles');
    req.onsuccess  = e => resolve(e.target.result);
    req.onerror    = e => reject(e.target.error);
  });
}
async function restoreHandle() {
  const db = await openHandleDB();
  return new Promise((res, rej) => {
    const req = db.transaction('handles', 'readonly').objectStore('handles').get('folder');
    req.onsuccess = e => res(e.target.result ?? null);
    req.onerror   = e => rej(e.target.error);
  });
}

// ── Write screenshot to user-chosen folder ────────────────────────────────────
// Runs in an offscreen page (real browsing context) so FileSystem Access API
// write operations work — they don't work in service workers.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'WRITE_VIA_OFFSCREEN') {
    (async () => {
      try {
        const handle = await restoreHandle();
        if (!handle) throw new Error('no folder handle');

        // In extension contexts, requestPermission() works without a user
        // gesture and returns 'granted' if the extension already has access.
        // This is required — without it, getFileHandle() throws NotAllowedError.
        const perm = await handle.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') throw new Error(`permission ${perm}`);

        const [header, b64] = msg.dataUrl.split(',');
        const mime = header.match(/:(.*?);/)[1];
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

        const fh = await handle.getFileHandle(msg.filename, { create: true });
        const writable = await fh.createWritable();
        await writable.write(new Blob([bytes], { type: mime }));
        await writable.close();

        sendResponse({ ok: true });
      } catch (e) {
        console.error('PageSnap offscreen write error:', e);
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // Legacy image-stitching handler (kept for compatibility).
  if (msg.target !== 'offscreen' || msg.type !== 'STITCH') return false;

  const { frames, width, height } = msg;
  const canvas  = document.createElement('canvas');
  canvas.width  = Math.round(width);
  canvas.height = Math.round(height);
  const ctx = canvas.getContext('2d');

  Promise.all(
    frames.map(({ dataUrl, y, h }) =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          ctx.drawImage(img, 0, 0, img.width, Math.round(h), 0, Math.round(y), img.width, Math.round(h));
          resolve();
        };
        img.onerror = reject;
        img.src = dataUrl;
      })
    )
  )
    .then(() => new Promise(res => canvas.toBlob(res, 'image/png')))
    .then(blob => {
      const reader = new FileReader();
      reader.onload = () => sendResponse({ dataUrl: reader.result });
      reader.readAsDataURL(blob);
    })
    .catch(err => sendResponse({ error: err.message }));

  return true;
});
