(() => {
  'use strict';

  // Guard: if this script was already injected (e.g. programmatic re-injection
  // for tabs that were open before the extension loaded), skip re-initialization.
  if (window.__pagesnap_initialized) return;
  window.__pagesnap_initialized = true;

  let active = false;
  let sessionMode = 'auto';
  let overlayHost = null;
  let overlayCountEl = null;

  // ── Overlay badge ───────────────────────────────────────────────────────────

  function createOverlay(mode, count) {
    // If the element was forcibly removed from the DOM externally, start fresh.
    if (overlayHost && !overlayHost.isConnected) { overlayHost = null; overlayCountEl = null; }
    if (overlayHost) { updateOverlay(count); return; }

    overlayHost = document.createElement('div');
    overlayHost.dataset.pagesnap = 'overlay'; // queried by popup to find badge bounds
    overlayHost.style.cssText = [
      'position:fixed', 'bottom:20px', 'right:20px',
      'z-index:2147483647', 'pointer-events:none',
    ].join(';');

    const shadow = overlayHost.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .ps-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 13px;
        background: rgba(15,15,15,0.82);
        color: #fff;
        font: 600 13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
        border-radius: 999px;
        backdrop-filter: blur(6px);
        box-shadow: 0 2px 12px rgba(0,0,0,0.35);
        pointer-events: auto;
        user-select: none;
        transition: background 0.15s;
      }
      .ps-badge.manual { cursor: pointer; }
      .ps-badge.manual:hover { background: rgba(37,99,235,0.9); }
      .ps-badge.manual:active { background: rgba(29,78,216,0.95); transform: scale(0.97); }
      .ps-icon { font-size: 15px; line-height:1; }
      .ps-count { min-width: 1ch; text-align: center; }
      .ps-hint { font-size: 10px; opacity: 0.65; margin-left: 2px; }
    `;

    const badge = document.createElement('div');
    badge.className = mode === 'manual' ? 'ps-badge manual' : 'ps-badge';
    badge.title = mode === 'manual' ? 'Click to capture full page' : 'PageSnap active';
    badge.innerHTML = `
      <span class="ps-icon">📷</span>
      <span class="ps-count">${count}</span>
      ${mode === 'manual' ? '<span class="ps-hint">click to capture</span>' : ''}
    `;

    if (mode === 'manual') {
      // Guard: ignore clicks for the first 800 ms after the badge appears so
      // the "Start session" click can't accidentally trigger the first capture.
      let captureReady = false;
      setTimeout(() => { captureReady = true; }, 800);

      badge.addEventListener('click', () => {
        if (!captureReady) return;
        // Increment immediately so the user sees the new number before the
        // round-trip to the session window completes.
        if (overlayCountEl) {
          overlayCountEl.textContent = String(parseInt(overlayCountEl.textContent || '0', 10) + 1);
        }
        chrome.runtime.sendMessage({ type: 'MANUAL_CAPTURE' });
        badge.style.opacity = '0.5';
        setTimeout(() => { badge.style.opacity = ''; }, 800);
      });
    }

    shadow.appendChild(style);
    shadow.appendChild(badge);
    document.body.appendChild(overlayHost);
    overlayCountEl = badge.querySelector('.ps-count');
  }

  function updateOverlay(count) {
    if (overlayCountEl) overlayCountEl.textContent = count;
  }

  function removeOverlay() {
    overlayHost?.remove();
    overlayHost = null;
    overlayCountEl = null;
  }

  // ── Messages ────────────────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'ACTIVATE') {
      active = true;
      sessionMode = msg.mode ?? 'auto';
      createOverlay(sessionMode, msg.count ?? 0);
    }
    if (msg.type === 'DEACTIVATE') {
      active = false;
      removeOverlay();
    }
    if (msg.type === 'COUNT_UPDATE') {
      updateOverlay(msg.count);
    }
    if (msg.type === 'HIDE_OVERLAY') {
      if (overlayHost) overlayHost.style.display = 'none';
    }
    if (msg.type === 'SHOW_OVERLAY') {
      if (overlayHost) {
        overlayHost.style.display = '';
        updateOverlay(msg.count ?? 0);
      }
    }
    // Update count immediately so user sees it, then hide after two paint frames.
    if (msg.type === 'PREPARE_CAPTURE') {
      updateOverlay(msg.count ?? 0);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (overlayHost) overlayHost.style.display = 'none';
      }));
    }
  });

  // ── Transition/animation settle helper ─────────────────────────────────────
  // Waits until the page has stopped changing — covers both CSS transitions/
  // animations (via getAnimations) and JS-driven changes (via MutationObserver).
  // A screenshot is taken only after QUIET_MS of no DOM mutations AND no running
  // animations. Caps at maxWaitMs to avoid blocking indefinitely.

  async function waitForSettled(maxWaitMs = 2000, quietMs = 150) {
    const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    // Let the browser process the click (style recalc, layout) before we start watching.
    await raf2();

    return new Promise(resolve => {
      const deadline = Date.now() + maxWaitMs;
      let quietTimer = null;

      function scheduleResolve() {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          // Double-check no animations are still running before resolving.
          const running = document.getAnimations().filter(
            a => a.playState === 'running' || a.playState === 'pending'
          );
          if (running.length === 0) {
            observer.disconnect();
            resolve();
          } else {
            // Animations still going — wait for them then restart quiet window.
            Promise.allSettled(running.map(a => a.finished)).then(kick);
          }
        }, quietMs);
      }

      function kick() {
        if (Date.now() >= deadline) {
          observer.disconnect();
          resolve();
          return;
        }
        scheduleResolve();
      }

      const observer = new MutationObserver(kick);
      observer.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, characterData: true,
      });

      // Seed the first quiet window.
      kick();
    });
  }

  // ── Auto-mode click detection ───────────────────────────────────────────────

  document.addEventListener('click', async e => {
    if (e.target === overlayHost) return;
    if (!active || sessionMode !== 'auto') return;
    // Increment immediately for zero-lag feedback before the session-window round-trip.
    if (overlayCountEl) {
      overlayCountEl.textContent = String(parseInt(overlayCountEl.textContent || '0', 10) + 1);
    }
    await waitForSettled();
    chrome.runtime.sendMessage({ type: 'TAB_CLICKED' });
  }, { capture: true, passive: true });

})();
