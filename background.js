'use strict';

let session = null;
let captureInProgress = false;
let sessionStartTime = 0;

// Track the last focused normal browser window so tab detection works even
// after the popup steals focus from the window the user was viewing.
let lastNormalWindowId = null;
chrome.storage.local.get('pagesnap_last_win').then(({ pagesnap_last_win }) => {
  if (pagesnap_last_win) lastNormalWindowId = pagesnap_last_win;
}).catch(() => {});

chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  chrome.windows.get(windowId).then(win => {
    if (win.type === 'normal') {
      lastNormalWindowId = win.id;
      chrome.storage.local.set({ pagesnap_last_win: win.id });
    }
  }).catch(() => {});
});

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function makeFilename() {
  return `screenshot-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, -1)}.png`;
}

// ── Offscreen document — needed for FileSystem Access API writes ──────────────
// Service workers cannot call createWritable(); an offscreen page can.

async function ensureOffscreenDoc() {
  try {
    await chrome.offscreen.createDocument({
      url:           chrome.runtime.getURL('offscreen.html'),
      reasons:       ['BLOBS'],
      justification: 'Write screenshot files to user-selected folder via FileSystem API',
    });
  } catch { /* already exists — that's fine */ }
}

// ── Content script activation ─────────────────────────────────────────────────

function activateAllTabs(mode, count) {
  chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, tabs => {
    tabs.forEach(async t => {
      try {
        await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] });
      } catch { /* tab not injectable (PDF, devtools, etc.) */ }
      chrome.tabs.sendMessage(t.id, { type: 'ACTIVATE', mode, count }).catch(() => {});
    });
  });
}

// ── Capture (runs entirely in the service worker) ─────────────────────────────

async function captureFromBackground(targetTabId = null) {
  if (!session?.active) return;
  if (captureInProgress) return;
  // Guard against captures in the first 600 ms after session start so the
  // "Start session" button click can't accidentally trigger capture #1.
  if ((Date.now() - sessionStartTime) < 600) return;
  captureInProgress = true;

  try {
    let tabId = targetTabId ?? session.tabId;

    // Fall back to last-focused normal window if no specific tab was given.
    if (!tabId) {
      const winId = lastNormalWindowId;
      if (winId) {
        try {
          const win = await chrome.windows.get(winId, { populate: true });
          const t = win?.tabs?.find(t => t.active && /^https?:/.test(t.url ?? ''))
                 ?? win?.tabs?.find(t => /^https?:/.test(t.url ?? ''));
          if (t) tabId = t.id;
        } catch { /* window gone */ }
      }
      if (!tabId) return;
    }

    const tab = await chrome.tabs.get(tabId);
    const winInfo = await chrome.windows.get(tab.windowId, { populate: true });
    const visibleTabId = winInfo.tabs?.find(t => t.active)?.id ?? tabId;

    // Increment count and sync badge across all tabs.
    session.count++;
    chrome.storage.local.set({ pagesnap_session: session });
    chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }, tabs => {
      tabs.forEach(t => chrome.tabs.sendMessage(t.id, { type: 'COUNT_UPDATE', count: session.count }).catch(() => {}));
    });
    // Notify popup if it's open.
    chrome.runtime.sendMessage({ type: 'COUNT_UPDATE', count: session.count }).catch(() => {});

    await delay(50);

    // Hide badge so it doesn't appear in the screenshot.
    await chrome.scripting.executeScript({
      target: { tabId: visibleTabId },
      func: () => {
        const el = document.querySelector('[data-pagesnap="overlay"]');
        if (el) el.style.display = 'none';
      },
    }).catch(() => {});

    await delay(100);

    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });

    // Restore badge.
    chrome.tabs.sendMessage(visibleTabId, { type: 'SHOW_OVERLAY', count: session.count }).catch(() => {});

    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -1);
    const filename = `screenshot-${ts}.png`;
    let saved = false;

    // 1. Primary: ask the popup to write — it holds the live, permission-granted
    //    FileSystemDirectoryHandle. FSSA write permission is tied to the browsing
    //    context that called showDirectoryPicker(), so this is always the most
    //    reliable path.
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'WRITE_VIA_POPUP', dataUrl, filename });
      saved = resp?.ok === true;
    } catch { /* popup not open */ }

    // 2. Fallback: offscreen document (same extension origin, may have permission).
    if (!saved) {
      try {
        await ensureOffscreenDoc();
        const resp = await chrome.runtime.sendMessage({ type: 'WRITE_VIA_OFFSCREEN', dataUrl, filename });
        saved = resp?.ok === true;
      } catch { /* offscreen unavailable */ }
    }

    // 3. Last resort: save to Downloads folder.
    if (!saved) {
      await chrome.downloads.download({
        url:            dataUrl,
        filename:       `PageSnap/${session.folderLabel}/${filename}`,
        conflictAction: 'uniquify',
      });
    }

  } catch (err) {
    console.error('PageSnap capture error:', err);
  } finally {
    captureInProgress = false;
  }
}

// ── Restore session on service-worker boot ────────────────────────────────────

chrome.storage.local.get('pagesnap_session').then(({ pagesnap_session }) => {
  session = pagesnap_session ?? null;
  if (session?.active) {
    activateAllTabs(session.mode, session.count);
  }
});

// Re-activate content script whenever any HTTP tab finishes loading.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && session?.active && /^https?:/.test(tab.url ?? '')) {
    chrome.tabs.sendMessage(tabId, { type: 'ACTIVATE', mode: session.mode, count: session.count }).catch(() => {});
  }
});

// ── Message router ────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'GET_SESSION') {
    if (session !== null) {
      sendResponse({ session });
    } else {
      chrome.storage.local.get('pagesnap_session').then(({ pagesnap_session }) => {
        session = pagesnap_session ?? null;
        sendResponse({ session });
      });
      return true;
    }
    return;
  }

  if (msg.type === 'GET_ACTIVE_TAB') {
    const resolve = async () => {
      let winId = lastNormalWindowId;
      if (!winId) {
        const s = await chrome.storage.local.get('pagesnap_last_win').catch(() => ({}));
        winId = s.pagesnap_last_win ?? null;
      }
      if (winId) {
        try {
          const win = await chrome.windows.get(winId, { populate: true });
          const tab = win?.tabs?.find(t => t.active && /^https?:/.test(t.url ?? ''))
                   ?? win?.tabs?.find(t => /^https?:/.test(t.url ?? ''));
          if (tab) return { tabId: tab.id };
        } catch { /* window gone */ }
      }
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
      for (const w of windows) {
        const tab = w.tabs?.find(t => t.active && /^https?:/.test(t.url ?? ''))
                 ?? w.tabs?.find(t => /^https?:/.test(t.url ?? ''));
        if (tab) return { tabId: tab.id };
      }
      return { tabId: null };
    };
    resolve().then(r => sendResponse(r)).catch(() => sendResponse({ tabId: null }));
    return true;
  }

  if (msg.type === 'SESSION_START') {
    session = {
      active:      true,
      tabId:       msg.tabId,
      mode:        msg.mode,
      count:       0,
      folderLabel: msg.folderLabel,
    };
    sessionStartTime = Date.now();
    chrome.storage.local.set({ pagesnap_session: session });
    activateAllTabs(msg.mode, 0);
    // Spin up the offscreen doc now so it can acquire FSSA permission while
    // the extension is fresh from showDirectoryPicker(), before popup closes.
    ensureOffscreenDoc();
    setTimeout(() => { if (session?.active) activateAllTabs(session.mode, session.count); }, 1500);
    return;
  }

  if (msg.type === 'SESSION_STOP') {
    const saved = session;
    session = null;
    chrome.storage.local.remove('pagesnap_session');
    (async () => {
      if (saved) {
        const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
        await Promise.all(tabs.map(async t => {
          chrome.tabs.sendMessage(t.id, { type: 'DEACTIVATE' }).catch(() => {});
          await chrome.scripting.executeScript({
            target: { tabId: t.id },
            func: () => { document.querySelector('[data-pagesnap="overlay"]')?.remove(); },
          }).catch(() => {});
        }));
      }
      sendResponse({});
    })();
    return true;
  }

  if (msg.type === 'MANUAL_CAPTURE' && session?.active) {
    captureFromBackground(msg.tabId ?? sender.tab?.id ?? null);
    return;
  }

  if (msg.type === 'TAB_CLICKED' && session?.active) {
    captureFromBackground(msg.tabId ?? sender.tab?.id ?? null);
    return;
  }
});
