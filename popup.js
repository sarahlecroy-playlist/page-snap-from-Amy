'use strict';

// ── State ────────────────────────────────────────────────────────────────────

const state = {
  folder:      null,   // FileSystemDirectoryHandle
  folderLabel: '',
  mode:        'manual',
  active:      false,
  count:       0,
  tabId:       null,
};

// ── DOM refs ─────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

const panelSetup         = $('panel-setup');
const panelSession       = $('panel-session');
const btnPickFolder      = $('btn-pick-folder');
const btnStart           = $('btn-start');
const btnCapture         = $('btn-capture');
const btnStop            = $('btn-stop');
const btnReconnect       = $('btn-reconnect');
const labelFolder        = $('label-folder');
const labelSessionFolder = $('label-session-folder');
const labelSaveNote      = $('label-save-note');
const labelCount         = $('label-count');
const labelModeBadge     = $('label-mode-badge');
const statusMsg          = $('status-msg');

// ── Helpers ──────────────────────────────────────────────────────────────────

function setStatus(msg, isError = false) {
  statusMsg.textContent = msg;
  statusMsg.className   = 'status-msg' + (isError ? ' error' : '');
  statusMsg.classList.remove('hidden');
  if (!isError) setTimeout(() => statusMsg.classList.add('hidden'), 3000);
}

function updateStartButton() {
  btnStart.disabled = !state.folderLabel;
}

// ── IndexedDB — persist FileSystemDirectoryHandle across popup opens ──────────

async function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pagesnap-db', 1);
    req.onupgradeneeded = e => e.target.result.createObjectStore('handles');
    req.onsuccess  = e => resolve(e.target.result);
    req.onerror    = e => reject(e.target.error);
  });
}
async function persistHandle(handle) {
  const db = await openHandleDB();
  await new Promise((res, rej) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(handle, 'folder');
    tx.oncomplete = res;
    tx.onerror    = e => rej(e.target.error);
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

// ── Restore active session when popup re-opens ────────────────────────────────

async function init() {
  try {
    const { session } = await chrome.runtime.sendMessage({ type: 'GET_SESSION' });
    if (!session?.active) return;

    if (session.tabId) {
      try { await chrome.tabs.get(session.tabId); }
      catch { session.tabId = null; }
    }

    Object.assign(state, {
      mode:        session.mode,
      count:       session.count,
      tabId:       session.tabId,
      folderLabel: session.folderLabel,
      active:      true,
    });

    const handle = await restoreHandle().catch(() => null);
    if (handle) {
      // Try to re-activate write permission for the popup's own write path.
      // In extension pages, requestPermission() can work without user activation.
      // If it fails, the offscreen document will handle writes instead — no UI needed.
      let perm = await handle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        try { perm = await handle.requestPermission({ mode: 'readwrite' }); } catch { /* offscreen handles it */ }
      }
      if (perm === 'granted') state.folder = handle;
    }

    showSessionPanel();
  } catch (err) {
    console.error('PageSnap init error:', err);
  }
}

function showReconnectFolder() {
  btnReconnect.classList.remove('hidden');
  btnReconnect.onclick = async () => {
    try {
      let handle = await restoreHandle().catch(() => null);
      if (handle) {
        const perm = await handle.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') throw new Error('Permission denied');
      } else {
        handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        await persistHandle(handle);
      }
      state.folder = handle;
      btnReconnect.classList.add('hidden');
      setStatus('Folder reconnected.');
    } catch {
      setStatus('Could not reconnect — stop and start a new session.', true);
    }
  };
}

// ── Folder selection ──────────────────────────────────────────────────────────

btnPickFolder.addEventListener('click', async () => {
  // Pin popup height during the OS picker dialog. Chrome re-measures document
  // layout when the popup loses focus to the native dialog; min-height prevents
  // any downward resize.
  const lockedH = window.innerHeight;
  document.body.style.minHeight = lockedH + 'px';
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    state.folder      = handle;
    state.folderLabel = handle.name;
    labelFolder.textContent = handle.name;
    labelFolder.classList.add('ok');
    updateStartButton();
    // Persist async — failure is non-fatal (session still works while popup is open)
    persistHandle(handle).catch(() => {});
  } catch (e) {
    if (e.name !== 'AbortError') labelFolder.textContent = 'Folder selection failed.';
  } finally {
    document.body.style.minHeight = '';
  }
});

// ── Mode radio ────────────────────────────────────────────────────────────────

document.querySelectorAll('input[name="mode"]').forEach(radio => {
  radio.addEventListener('change', () => {
    state.mode = document.querySelector('input[name="mode"]:checked').value;
  });
});

// ── Session start ─────────────────────────────────────────────────────────────

btnStart.addEventListener('click', async () => {
  let tabId = null;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB' });
    tabId = resp?.tabId ?? null;
  } catch { /* ignore */ }

  // Fallback: scan normal windows ourselves
  if (!tabId) {
    try {
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
      const win  = windows.find(w => w.focused) ?? windows[0];
      const tab  = win?.tabs?.find(t => t.active && /^https?:/.test(t.url ?? ''))
                ?? win?.tabs?.find(t => /^https?:/.test(t.url ?? ''));
      tabId = tab?.id ?? null;
    } catch { /* ignore */ }
  }

  if (!tabId) {
    setStatus('Could not detect the active browser tab.', true);
    return;
  }

  state.tabId  = tabId;
  state.count  = 0;
  state.active = true;
  state.mode = document.querySelector('input[name="mode"]:checked')?.value ?? state.mode;

  await chrome.runtime.sendMessage({
    type:        'SESSION_START',
    tabId:       state.tabId,
    mode:        state.mode,
    folderLabel: state.folderLabel,
  });

  showSessionPanel();
});

// ── Session stop ──────────────────────────────────────────────────────────────

btnStop.addEventListener('click', async () => {
  state.active = false;
  chrome.runtime.sendMessage({ type: 'SESSION_STOP' }).catch(() => {});
  showSetupPanel();
});

// ── Panel helpers ─────────────────────────────────────────────────────────────

function showSessionPanel() {
  panelSetup.classList.add('hidden');
  panelSession.classList.remove('hidden');
  statusMsg.classList.add('hidden');

  labelSessionFolder.textContent = state.folderLabel;
  labelCount.textContent    = String(state.count);
  labelSaveNote.textContent = `Saving to: ${state.folderLabel}`;

  labelModeBadge.textContent = state.mode;
  labelModeBadge.className   = `badge ${state.mode}`;
  btnCapture.classList.toggle('hidden', state.mode !== 'manual');
  btnReconnect.classList.add('hidden');
}

function showSetupPanel() {
  panelSession.classList.add('hidden');
  panelSetup.classList.remove('hidden');
  statusMsg.classList.add('hidden');
}

// ── Messages from background ──────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'COUNT_UPDATE' && state.active) {
    state.count = msg.count;
    labelCount.textContent = String(msg.count);
  }

  // Background asks popup to write the file using its live folder handle.
  // This is the primary write path — the popup holds the permission-granted handle.
  if (msg.type === 'WRITE_VIA_POPUP' && state.active && state.folder) {
    (async () => {
      try {
        const [header, b64] = msg.dataUrl.split(',');
        const mime = header.match(/:(.*?);/)[1];
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const fh = await state.folder.getFileHandle(msg.filename, { create: true });
        const writable = await fh.createWritable();
        await writable.write(new Blob([bytes], { type: mime }));
        await writable.close();
        sendResponse({ ok: true });
      } catch (e) {
        console.error('PageSnap popup write error:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }
});

// ── Manual capture button ─────────────────────────────────────────────────────

btnCapture.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'MANUAL_CAPTURE' }).catch(() => {});
});

// ── Boot ──────────────────────────────────────────────────────────────────────

init();
