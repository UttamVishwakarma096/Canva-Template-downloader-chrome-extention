// Opens each template in the worker window, puts the runner script into it,
// and closes the tab as soon as the template is finished.
import { update, settings } from './store.js';

// Templates open in their own Chrome window, as the visible tab. Canva's editor
// may not draw its buttons in a hidden background tab, so keep this window
// open and not minimized while the queue runs.
async function workerWindow() {
  const { workerWindowId } = await chrome.storage.local.get('workerWindowId');
  if (workerWindowId != null) {
    try {
      const win = await chrome.windows.get(workerWindowId);
      if (win) return win.id;
    } catch {
      // window was closed
    }
  }
  return null;
}

// Remember which Chrome window (if any) currently has user focus so we can
// restore focus if creating or updating a worker tab causes Chrome to grab it.
export async function rememberUserFocus(workerWindowId) {
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.type === 'normal' && win.id !== workerWindowId) {
      await chrome.storage.session.set({
        lastUserWindowId: win.id,
        chromeFocused: Boolean(win.focused),
      });
    }
  } catch (_) {}
}

// If the worker window (or a spawned popup) stole focus, give it back to the
// user's window — or unfocus Chrome if the user was in another application.
export async function restoreUserFocus(workerWindowId, focusState) {
  try {
    const focused = await chrome.windows.getLastFocused().catch(() => null);
    if (!focused || !focused.focused) return;
    if (workerWindowId != null && focused.id !== workerWindowId && focused.type === 'normal') return;

    const { lastUserWindowId, chromeFocused } =
      focusState || (await chrome.storage.session.get(['lastUserWindowId', 'chromeFocused']));

    if (chromeFocused && lastUserWindowId != null && lastUserWindowId !== workerWindowId) {
      const userWin = await chrome.windows.get(lastUserWindowId).catch(() => null);
      if (userWin) {
        await chrome.windows.update(lastUserWindowId, { focused: true }).catch(() => {});
        return;
      }
    }
    if (workerWindowId != null) {
      await chrome.windows.update(workerWindowId, { focused: false }).catch(() => {});
    }
  } catch (_) {}
}

export async function openJobTab(job) {
  let tab;
  let windowId = await workerWindow();
  await rememberUserFocus(windowId);

  if (windowId != null) {
    // Reuse existing tab in the worker window to prevent tab churn, popups, and virtual desktop switching
    const tabs = await chrome.tabs.query({ windowId });
    if (tabs && tabs.length > 0) {
      tab = tabs[0];
      for (let i = 1; i < tabs.length; i++) {
        await chrome.tabs.remove(tabs[i].id).catch(() => {});
      }
      await chrome.tabs.update(tab.id, { url: job.url });
    } else {
      tab = await chrome.tabs.create({ windowId, url: job.url, active: false });
    }
  } else {
    const win = await chrome.windows.create({ url: job.url, focused: false, width: 1280, height: 900, type: 'normal' });
    windowId = win.id;
    await chrome.storage.local.set({ workerWindowId: win.id });
    tab = win.tabs[0];
  }

  await restoreUserFocus(windowId);
  await installPageGuards(tab.id);

  await update((d) => {
    const j = d.queue.find((x) => x.id === job.id);
    if (j) {
      j.tabId = tab.id;
      j.templateTabId = tab.id;
      j.updatedAt = Date.now();
    }
  });
}

// Disarm focus stealing and force window.open / target="_blank" links & forms
// to stay in-place (or trigger downloads inline) across all frames of a job tab.
export async function installPageGuards(tabId) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: () => {
        if (window.__canvaBulkInterceptorInstalled) return;
        window.__canvaBulkInterceptorInstalled = true;
        window.focus = function () {};

        const isTop = window === window.top;

        const isDownloadUrl = (raw) => {
          if (!raw || typeof raw !== 'string') return false;
          if (/^(blob|data):/i.test(raw)) return true;
          try {
            const u = new URL(raw, location.href);
            if (/export-download|document-export/i.test(u.hostname)) return true;
            if (/response-content-disposition=attachment/i.test(u.search)) return true;
            if (!/^\/(templates|design)\b/.test(u.pathname) && /\.(pptx|xlsx|mp4|pdf|zip|gif|png|jpe?g)$/i.test(u.pathname)) {
              return true;
            }
          } catch (_) {}
          return false;
        };

        const isEditorOrAuthUrl = (raw) => {
          if (!raw || typeof raw !== 'string') return false;
          try {
            const u = new URL(raw, location.href);
            return (
              /(^|\.)canva\.com$/.test(u.hostname) &&
              (/^\/(design|login|signup|create)\b/.test(u.pathname) || /^\/templates\/[^/]+\/use\b/.test(u.pathname))
            );
          } catch (_) {
            return false;
          }
        };

        const origAnchorClick = HTMLAnchorElement.prototype.click;

        const triggerDownloadInPlace = (url) => {
          try {
            const a = document.createElement('a');
            a.href = url;
            a.download = '';
            a.rel = 'noopener';
            a.style.display = 'none';
            (document.body || document.documentElement).appendChild(a);
            origAnchorClick.call(a);
            a.remove();
          } catch (_) {}
        };

        const notify = (url) => {
          if (!url || typeof url !== 'string' || url === 'about:blank') return;
          if (isDownloadUrl(url)) {
            triggerDownloadInPlace(url);
            return;
          }
          if (isEditorOrAuthUrl(url)) {
            if (isTop) {
              window.postMessage({ type: '__CANVA_OPEN_URL__', url: String(url) }, '*');
            } else {
              try {
                window.top.location.href = String(url);
              } catch (_) {}
            }
          }
        };

        const sanitizeTarget = (el) => {
          if (!el || !el.getAttribute) return;
          const t = el.getAttribute('target');
          if (t && t.toLowerCase() !== '_self') {
            el.setAttribute('target', '_self');
          }
        };

        HTMLAnchorElement.prototype.click = function () {
          sanitizeTarget(this);
          if (this.href && isDownloadUrl(this.href) && !this.hasAttribute('download')) {
            this.setAttribute('download', '');
          }
          return origAnchorClick.apply(this, arguments);
        };

        const origFormSubmit = HTMLFormElement.prototype.submit;
        HTMLFormElement.prototype.submit = function () {
          sanitizeTarget(this);
          return origFormSubmit.apply(this, arguments);
        };

        document.addEventListener(
          'click',
          (ev) => {
            const a = ev.target && ev.target.closest ? ev.target.closest('a[target]') : null;
            if (a) sanitizeTarget(a);
          },
          true
        );

        document.addEventListener(
          'submit',
          (ev) => {
            const f = ev.target && ev.target.closest ? ev.target.closest('form[target]') : null;
            if (f) sanitizeTarget(f);
          },
          true
        );

        window.open = function (url) {
          if (url) notify(url);

          let _url = typeof url === 'string' ? url : '';
          const proxy = {
            get location() {
              return {
                set href(val) { _url = val; notify(val); },
                get href() { return _url; },
                assign(val) { _url = val; notify(val); },
                replace(val) { _url = val; notify(val); },
                toString() { return _url; },
              };
            },
            set location(val) {
              const u = typeof val === 'string' ? val : (val && val.href);
              _url = u;
              notify(u);
            },
            focus() {},
            blur() {},
            close() {},
            closed: false,
            document: {
              write() {},
              close() {},
              open() {},
            },
          };
          return proxy;
        };
      },
    });
  } catch (_) {}
}

// The runner is not in the manifest: it only goes into tabs the extension opened.
// afterUse: "Use this template" was already clicked; only the editor steps are left.
export async function injectRunner(tabId, jobId, afterUse, isPremium = false) {
  await installPageGuards(tabId);

  // Inject selectors and runner in the isolated world
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/selectors.js', 'content/runner.js'],
  });
  const s = await settings();
  await chrome.tabs.sendMessage(tabId, {
    type: 'RUN',
    jobId,
    afterUse,
    format: s.format || 'pptx',
    hasPremiumAccount: Boolean(s.hasPremiumAccount),
    onlyPremium: Boolean(s.onlyPremium),
    isPremium: Boolean(isPremium),
  });
}

export async function closeTab(tabId) {
  if (tabId == null) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    const { workerWindowId } = await chrome.storage.local.get('workerWindowId');
    if (tab.windowId === workerWindowId) {
      const tabs = await chrome.tabs.query({ windowId: tab.windowId });
      // Keep worker window open by navigating to about:blank if it's the last tab
      if (tabs.length === 1) {
        await chrome.tabs.update(tabId, { url: 'about:blank' });
        return;
      }
    }
    await chrome.tabs.remove(tabId);
  } catch {
    // already closed
  }
}

// Closes any secondary tabs and resets worker window tab to about:blank when a template job finishes.
export async function closeJobTabs(job) {
  const ids = new Set();
  if (job?.tabId) ids.add(job.tabId);
  if (job?.templateTabId) ids.add(job.templateTabId);

  try {
    const { workerWindowId } = await chrome.storage.local.get('workerWindowId');
    if (workerWindowId != null) {
      const tabs = await chrome.tabs.query({ windowId: workerWindowId });
      if (tabs && tabs.length > 0) {
        // Reset primary worker tab to about:blank to immediately release Canva RAM
        await chrome.tabs.update(tabs[0].id, { url: 'about:blank' });
        // Close any other tabs that might have opened
        for (let i = 1; i < tabs.length; i++) {
          ids.add(tabs[i].id);
        }
        // Don't close the primary worker tab
        ids.delete(tabs[0].id);
      }
    }
  } catch (_) {}

  for (const tid of ids) {
    await closeTab(tid);
  }
}

// When the queue is finished, close the window the templates opened in.
export async function closeWorkerWindow() {
  const { workerWindowId } = await chrome.storage.local.get('workerWindowId');
  if (workerWindowId == null) return;
  try {
    await chrome.windows.remove(workerWindowId);
  } catch {
    // already closed
  }
  await chrome.storage.local.remove('workerWindowId');
}
