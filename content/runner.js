// Runs only inside tabs the extension opened. Clicks the buttons a person
// would click, and reports each step to the service worker.
(() => {
  if (self.__canvaRunnerLoaded) return;
  self.__canvaRunnerLoaded = true;

  const S = self.CANVA_SELECTORS;
  let runningJob = null;
  let stopped = false; // set when the file has started downloading

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const labelOf = (el) => norm(el.getAttribute('aria-label') || el.textContent);

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.closest('[aria-hidden="true"]') && !el.disabled;
  }

  // Compares words first and measures layout only for elements that match,
  // which is much cheaper on Canva's large editor page.
  function findByText(words) {
    const els = [...document.querySelectorAll(S.clickable)].map((el) => [el, labelOf(el)]);
    const want = words.map(norm);
    for (const w of want) {
      const hit = els.find(([el, l]) => l === w && visible(el));
      if (hit) return hit[0];
    }
    for (const w of want) {
      const hit = els.find(([el, l]) => l.startsWith(w) && visible(el));
      if (hit) return hit[0];
    }
    return null;
  }

  // Elements around text that contains one of the words, in page order.
  // Walking text nodes is far cheaper than checking every element's text.
  function elementsWithText(want) {
    const out = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = norm(n.nodeValue);
      if (!t || t.length > 200 || !want.some((w) => t.includes(w))) continue;
      for (let el = n.parentElement, i = 0; el && el !== document.body && i < 8; el = el.parentElement, i++) out.add(el);
    }
    return [...out].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Single clean click sequence that works with Canva's React pointer and mouse event listeners.
  function press(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      screenX: (window.screenX || 0) + r.left + r.width / 2,
      screenY: (window.screenY || 0) + r.top + r.height / 2,
      button: 0,
      buttons: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    el.click();
  }

  // ─── File-type dropdown button in Canva's Download panel ──────────────────
  function findFileTypeMenu() {
    const labels = S.fileTypeLabel.map(norm);

    // 1. Check for element with aria-label containing "file type"
    const buttons = [...document.querySelectorAll('button, [role="button"], [role="combobox"]')].filter(visible);
    let hit = buttons.find((el) => {
      const aria = norm(el.getAttribute('aria-label') || '');
      return labels.some((l) => aria.includes(l));
    });
    if (hit) return hit;

    // 2. Find the "File type" label header, then find the interactive element directly below it
    const labelHeaders = [...document.querySelectorAll('label, p, span, div, h2, h3, h4, legend')].filter(visible);
    const fileTypeHeader = labelHeaders.find((el) => {
      const txt = norm(el.textContent);
      return labels.includes(txt);
    });

    if (fileTypeHeader) {
      const labelRect = fileTypeHeader.getBoundingClientRect();
      const below = buttons.find((b) => {
        const r = b.getBoundingClientRect();
        return r.top >= labelRect.top && r.top <= labelRect.bottom + 90 && r.height >= 25 && r.height <= 80 && r.width >= 100;
      });
      if (below) return below;

      const allDivs = [...document.querySelectorAll('div[role], div[tabindex], div[aria-haspopup], [role="combobox"]')].filter(visible);
      const divBelow = allDivs.find((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= labelRect.top && r.top <= labelRect.bottom + 90 && r.height >= 25 && r.height <= 80 && r.width >= 100;
      });
      if (divBelow) return divBelow;
    }

    // 3. Fallback: button whose text starts with any known file type (PDF, PNG, JPG, PPTX, XLSX, etc.)
    const typeRegex = /^(pdf|png|jpg|jpeg|svg|mp4|gif|pptx|microsoft powerpoint|xlsx|microsoft excel|excel)\b/i;
    hit = buttons.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.height < 25 || r.height > 80 || r.width < 100) return false;
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label') || '');
      if (txt === 'download' || aria === 'download') return false;
      if (txt === 'digital' || txt === 'print') return false;
      return typeRegex.test(txt) || typeRegex.test(aria);
    });
    return hit || null;
  }

  // Words and "is selected" test for each file type.
  const FORMAT_WORDS = {
    pptx: () => ({ option: S.pptxOption, selected: S.pptxSelected, inner: /pptx|powerpoint/i }),
    xlsx: () => ({ option: S.xlsxOption, selected: S.xlsxSelected, inner: /xlsx|excel/i }),
    mp4: () => ({ option: S.mp4Option, selected: S.mp4Selected, inner: /mp4/i }),
  };
  const formatWords = (format) => (FORMAT_WORDS[format] || FORMAT_WORDS.pptx)();

  // ─── Format option inside the open file-type listbox (PPTX, XLSX or MP4) ──
  function findFormatOption(triggerEl, format = 'pptx') {
    const want = formatWords(format).option.map(norm);

    // Visible, option-sized elements whose text contains the format words
    const matching = elementsWithText(want).filter((el) => {
      if (triggerEl && (triggerEl === el || triggerEl.contains(el))) return false;
      const txt = norm(el.textContent);
      if (!want.some((w) => txt.includes(w))) return false;
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      return !(r.width > 600 || r.height > 150 || r.width < 50 || r.height < 15);
    });

    if (!matching.length) return null;

    // 1. Match element with role="option", role="menuitem", etc.
    const roleMatch = matching.find((el) => {
      const role = el.getAttribute('role');
      return ['option', 'menuitem', 'menuitemradio', 'listitem', 'button'].includes(role) || el.tagName === 'BUTTON' || el.tagName === 'LI';
    });
    if (roleMatch) return roleMatch;

    // 2. Match element inside an option role container
    const insideOption = matching.find((el) => el.closest('[role="option"], [role="menuitem"], [role="listitem"]'));
    if (insideOption) {
      return insideOption.closest('[role="option"], [role="menuitem"], [role="listitem"]');
    }

    // 3. Match row container with height 30-85px
    const rowMatch = matching.find((el) => {
      const r = el.getBoundingClientRect();
      return r.height >= 30 && r.height <= 85 && r.width >= 120;
    });
    if (rowMatch) return rowMatch;

    // Fallback: smallest matching element
    return matching.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
  }

  // Clicks an option row and any inner text element to ensure full React event triggering
  function clickOption(el, format = 'pptx') {
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    press(el);
    const regex = formatWords(format).inner;
    const innerText = [...el.querySelectorAll('*')].find((c) => {
      const t = norm(c.textContent);
      return regex.test(t);
    });
    if (innerText && innerText !== el) {
      press(innerText);
    }
  }

  // ─── Download button at the bottom of the panel ───────────────────────────
  function findFinalDownload(hasPremiumAccount = false) {
    const want = S.finalDownload.map(norm);
    const allButtons = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
    const isBlockedBtn = (txt, aria) =>
      txt.includes('pay and download') ||
      aria.includes('pay and download') ||
      txt.includes('watermarked draft') ||
      aria.includes('watermarked draft');

    const downloadButtons = allButtons.filter((b) => {
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label') || '');
      if (isBlockedBtn(txt, aria)) return false;
      if (!hasPremiumAccount && (txt.includes('download with canva pro') || aria.includes('download with canva pro'))) return false;
      return want.includes(txt) || want.includes(aria) || (hasPremiumAccount && (txt.includes('download with canva pro') || aria.includes('download with canva pro')));
    });

    if (downloadButtons.length) {
      return downloadButtons.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    }

    return allButtons.find((b) => {
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label') || '');
      if (isBlockedBtn(txt, aria)) return false;
      if (!hasPremiumAccount && (txt.includes('download with canva pro') || aria.includes('download with canva pro'))) return false;
      return txt.startsWith('download') && b.getBoundingClientRect().width > 100;
    }) || null;
  }

  // Waits until check() returns truthy, watching DOM mutations
  // Canva's editor changes the page many times a second, so check() runs at
  // most every 120 ms instead of on every change.
  function waitFor(check, seconds) {
    return new Promise((resolve) => {
      const first = check();
      if (first) return resolve(first);
      let pending = null;
      const finish = (value) => {
        obs.disconnect();
        clearTimeout(timer);
        clearTimeout(pending);
        resolve(value);
      };
      const obs = new MutationObserver(() => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          const hit = check();
          if (hit) finish(hit);
        }, 120);
      });
      obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      const timer = setTimeout(() => finish(null), seconds * 1000);
    });
  }

  // Check if this template is marked as Canva Pro or Paid in Canva's embedded page data
  function isProFromPageData() {
    const m = location.pathname.match(/\/templates\/([A-Za-z0-9_]{6,16})/i) || location.pathname.match(/\/([EDt][A-Za-z0-9_]{8,15}|[A-Za-z0-9_]{11})/);
    const templateId = m ? m[1] : '';
    if (!templateId) return false;

    // Canva encodes template license in JSON state as: "DI":"<id>",...,"DL":"canva_pro" or "DL":"paid" or "is_pro":true
    const patterns = [
      new RegExp(`"${templateId}"[\\s\\S]{0,600}?(?:"DL"|"license"|"pricing_type"|"priceTier"|"pricingTier"|"tier"|"plan"|"billingType"|"accessLevel"|"badge"|"type")\\s*:\\s*"(canva_pro|paid|canva:paid|canva:pro|pro|crown)"`, 'i'),
      new RegExp(`(?:"DL"|"license"|"pricing_type"|"priceTier"|"pricingTier"|"tier"|"plan"|"billingType"|"accessLevel"|"badge"|"type")\\s*:\\s*"(canva_pro|paid|canva:paid|canva:pro|pro|crown)"[\\s\\S]{0,600}?"${templateId}"`, 'i'),
      new RegExp(`"${templateId}"[\\s\\S]{0,600}?(?:"is_pro"|"isPro"|"isPremium"|"is_premium"|"isPaid"|"is_paid"|"hasPaidElements"|"is_locked")\\s*:\\s*true`, 'i'),
      new RegExp(`(?:"is_pro"|"isPro"|"isPremium"|"is_premium"|"isPaid"|"is_paid"|"hasPaidElements"|"is_locked")\\s*:\\s*true[\\s\\S]{0,600}?"${templateId}"`, 'i'),
    ];
    const scripts = document.querySelectorAll('script');
    for (const s of scripts) {
      const txt = s.textContent;
      if (!txt || !txt.includes(templateId)) continue;
      for (const p of patterns) {
        if (p.test(txt)) return true;
      }
    }
    const htmlSlice = document.documentElement.innerHTML.slice(0, 800000);
    if (htmlSlice.includes(templateId)) {
      for (const p of patterns) {
        if (p.test(htmlSlice)) return true;
      }
    }
    return false;
  }

  // Check for crown icons, pro badges or aria-labels in the main template container
  function hasProBadge() {
    const main = document.querySelector('main, [role="main"], [role="dialog"]') || document.body;
    const elements = [...main.querySelectorAll('*')].filter(visible);
    return elements.some((el) => {
      if (el.closest('header, nav, [role="banner"], [role="navigation"], [aria-label*="navigation" i]')) return false;

      const aria = norm(el.getAttribute('aria-label') || '');
      const title = norm(el.getAttribute('title') || '');
      const testId = norm(el.getAttribute('data-testid') || '');
      const dataIcon = norm(el.getAttribute('data-icon') || '');
      const cls = norm(typeof el.className === 'string' ? el.className : '');

      if (aria === 'pro' || aria === 'canva pro' || title === 'pro' || title === 'canva pro') return true;
      if (aria.includes('crown') || title.includes('crown') || testId.includes('crown') || dataIcon.includes('crown')) return true;
      if (testId.includes('pro-badge') || testId.includes('premium-badge') || cls.includes('probadge') || cls.includes('crown')) return true;
      if (el.getAttribute('data-is-pro') === 'true' || el.getAttribute('data-is-premium') === 'true') return true;
      if (/(?:,\s*|\s+-\s+|\s*\(\s*)pro(?:\s*\)|$)/i.test(aria) || /(?:,\s*|\s+-\s+|\s*\(\s*)pro(?:\s*\)|$)/i.test(title)) return true;

      // Small badge pill with visible text "Pro" or "PRO"
      if (el.children.length === 0) {
        const text = (el.textContent || '').trim();
        if (text === 'Pro' || text === 'PRO' || text === '👑' || text === '👑 Pro') {
          const rect = el.getBoundingClientRect();
          if ((rect.width > 0 && rect.width < 140 && rect.height > 0 && rect.height < 70) || (rect.width === 0 && rect.height === 0)) {
            return true;
          }
        }
      }

      // Check SVG crown icons
      if (el.tagName && el.tagName.toLowerCase() === 'svg') {
        if (cls.includes('crown') || dataIcon.includes('crown')) return true;
        const paths = el.querySelectorAll('path, use, polygon, g');
        for (const p of paths) {
          const pId = norm(p.getAttribute('id') || '');
          const pCls = norm(p.getAttribute('class') || '');
          const pHref = norm(p.getAttribute('href') || p.getAttribute('xlink:href') || '');
          if (pId.includes('crown') || pCls.includes('crown') || pHref.includes('crown') || pHref.includes('pro')) return true;
          const d = p.getAttribute('d') || '';
          if (
            d.includes('M5 16') ||
            d.includes('M3 17') ||
            d.includes('3 17h18') ||
            d.includes('M3.5 17.5') ||
            d.includes('14.7 9.87') ||
            d.includes('8.3 9.76') ||
            d.includes('M2.5 6.09') ||
            d.includes('M4 13.5') ||
            d.includes('19 16') ||
            d.includes('18 20') ||
            d.includes('5 19') ||
            d.includes('12 4') ||
            d.includes('15.5 10') ||
            d.includes('8.5 10') ||
            d.includes('6.5 8') ||
            d.includes('12 7') ||
            d.includes('M5 16L3 5') ||
            (d.includes('5 16') && (d.includes('3 5') || d.includes('21 5') || d.includes('19 16') || d.includes('12 4')))
          ) {
            return true;
          }
        }
      }

      return false;
    });
  }

  // Check if a specific button is marked with Pro / Crown indicators
  function isButtonPro(btn) {
    if (!btn) return false;
    const txt = norm(btn.textContent || '');
    const aria = norm(btn.getAttribute('aria-label') || '');
    if ((S.proCtaButtons || []).some((w) => txt.includes(norm(w)) || aria.includes(norm(w)))) return true;
    if ((S.proSigns || []).some((w) => txt.includes(norm(w)) || aria.includes(norm(w)))) return true;

    const icons = btn.querySelectorAll('svg, [data-icon="crown"], [aria-label*="crown" i], [aria-label*="pro" i]');
    for (const icon of icons) {
      const sAria = norm(icon.getAttribute('aria-label') || '');
      const sIcon = norm(icon.getAttribute('data-icon') || '');
      if (sAria.includes('crown') || sAria.includes('pro') || sIcon.includes('crown')) return true;
    }
    for (const child of btn.querySelectorAll('*')) {
      if (child.children.length === 0 && (child.textContent || '').trim().toUpperCase() === 'PRO') return true;
    }
    return false;
  }

  // Check if an open modal dialog or overlay asks for Canva Pro or payment
  function hasProDialog() {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-modal="true"], div[class*="modal" i]')].filter(visible);
    return dialogs.some((d) => {
      const txt = norm(d.innerText || d.textContent);
      return S.proSigns.some((w) => txt.includes(w));
    });
  }

  // Check visible text across overlays or main body (excluding global top nav) for Pro paywall signs
  function hasProText() {
    const overlays = [...document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], [data-modal="true"], [class*="modal" i], [class*="dialog" i], [class*="overlay" i], [class*="sheet" i], [class*="drawer" i], [class*="popup" i]'
    )].filter(visible);

    for (const o of overlays) {
      const txt = norm(o.innerText || o.textContent);
      if (S.proSigns.some((w) => txt.includes(w))) return true;
    }

    const main = document.querySelector('main, [role="main"]') || document.body;
    if (main) {
      const clone = main.cloneNode(true);
      for (const el of clone.querySelectorAll('header, nav, [role="banner"], [role="navigation"], [aria-label*="navigation" i]')) {
        el.remove();
      }
      const txt = norm(clone.textContent || '');
      const templateProSigns = [
        'try canva pro',
        'upgrade to canva pro',
        'get canva pro',
        'unlock with canva pro',
        'unlock this template',
        'start free trial',
        'start your free trial',
        'try it free for 30 days',
        'included with canva pro',
        'canva pro template',
        'premium template',
        'cancel anytime',
        'switch to canva pro',
        'go pro',
      ];
      if (templateProSigns.some((w) => txt.includes(w))) return true;
    }

    return false;
  }

  // Check if a paywall overlay/modal is visible with trial or upgrade CTA
  function isPaywallVisible() {
    const paywallWords = [
      'try it free for 30 days',
      'try canva pro for free',
      'start your free trial',
      'start free trial',
      'start 30-day free trial',
      'start trial',
      'upgrade to canva pro',
      'upgrade to pro',
      'try canva pro',
      'try pro',
      'get canva pro',
      'unlock with canva pro',
      'unlock this template',
      'canva pro template',
      'premium template',
      'cancel anytime',
      'switch to canva pro',
      'subscribe to canva pro',
    ];

    const overlays = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-modal="true"], div[class*="modal" i], div[class*="dialog" i], div[class*="overlay" i], div[class*="popup" i]')].filter(visible);
    for (const o of overlays) {
      const txt = norm(o.innerText || o.textContent);
      if (paywallWords.some((w) => txt.includes(w))) return true;
    }
    return false;
  }

  // Check if the template landing page CTA button is an "Upgrade / Pro" button
  function findProTemplateCta() {
    const proWords = (S.proCtaButtons || []).map(norm);
    const els = [...document.querySelectorAll(S.clickable)].filter(visible);
    // Ignore top global navigation bar and header elements
    const mainEls = els.filter((el) => !el.closest('header, nav, [role="banner"], [aria-label*="navigation" i]'));
    for (const w of proWords) {
      const hit = mainEls.find((el) => {
        const l = labelOf(el);
        return l === w || l.startsWith(w);
      });
      if (hit) return hit;
    }
    return null;
  }

  // Check if the Download panel indicates premium / paid items
  function hasPremiumInDownloadPanel() {
    const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
    const premiumBtn = buttons.some((b) => {
      const txt = norm(b.textContent);
      const aria = norm(b.getAttribute('aria-label') || '');
      return (
        txt.includes('pay and download') ||
        txt.includes('download with canva pro') ||
        aria.includes('pay and download') ||
        aria.includes('download with canva pro')
      );
    });
    if (premiumBtn) return true;

    const panels = [...document.querySelectorAll('[role="dialog"], [role="region"], [aria-label*="download" i]')].filter(visible);
    const terms = ['pay and download', 'download with canva pro', 'contains premium', 'premium image', 'premium elements', 'pay for images'];
    return panels.some((p) => {
      const txt = norm(p.innerText || p.textContent);
      return terms.some((t) => txt.includes(t));
    });
  }

  // Checks if this template has Pro/Premium indicators in metadata or page markup
  function isTemplatePro() {
    return (
      isProFromPageData() ||
      hasProBadge() ||
      Boolean(findProTemplateCta())
    );
  }

  function findUseTemplate() {
    const hit = findByText(S.useTemplate);
    if (hit) return hit;
    const want = S.useTemplate.map(norm);
    const els = [...document.querySelectorAll(S.clickable)].map((el) => [el, labelOf(el).replace(/^pro\s+/, '')]);
    for (const w of want) {
      const m = els.find(([el, l]) => (l === w || l.startsWith(w)) && visible(el));
      if (m) return m[0];
    }
    return null;
  }

  // On a Canva Pro account, informational badges ("Canva Pro template",
  // "Included with Canva Pro", "Download with Canva Pro", "Pro feature") are
  // normal and must NOT trigger a skip. Only block when an explicit checkout /
  // upgrade CTA is actually gating the template or download.
  function hasActivePaywallForPro() {
    if (S.editorPath.test(location.pathname) && findFinalDownload(true)) {
      return false;
    }

    const paywallCtas = [
      'pay and download',
      'buy this template',
      'unlock this template',
      'unlock with canva pro',
      'upgrade to canva pro',
      'upgrade to pro',
      'try canva pro for free',
      'start free pro trial',
      'start your free trial',
      'start free trial',
      'start 30-day free trial',
      'subscribe to canva pro',
    ];

    const matchesPaywallCta = (btn) => {
      const txt = norm(btn.textContent);
      const aria = norm(btn.getAttribute('aria-label') || '');
      return paywallCtas.some((w) => txt === w || aria === w || txt.startsWith(w) || aria.startsWith(w));
    };

    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-modal="true"]')].filter(visible);
    for (const d of dialogs) {
      const buttons = [...d.querySelectorAll('button, [role="button"], a[href]')].filter(visible);
      if (buttons.some(matchesPaywallCta)) return true;
    }

    if (!S.editorPath.test(location.pathname) && !findUseTemplate()) {
      const mainButtons = [...document.querySelectorAll(S.clickable)]
        .filter((el) => visible(el) && !el.closest('header, nav, [role="banner"], [role="navigation"]'));
      if (mainButtons.some(matchesPaywallCta)) return true;
    }

    return false;
  }

  // Checks if download is blocked by a paywall
  function isBlockedByPaywall(hasPremiumAccount = false) {
    if (!hasPremiumAccount) {
      return (
        isTemplatePro() ||
        hasProDialog() ||
        hasProText() ||
        isPaywallVisible() ||
        hasPremiumInDownloadPanel()
      );
    }
    return hasActivePaywallForPro();
  }

  function isPro() {
    return isBlockedByPaywall(false);
  }

  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

  const pageHas = (words) => {
    const text = norm(document.body && document.body.innerText).slice(0, 300000);
    return words.some((w) => text.includes(w));
  };

  function problem() {
    if (S.loginPath.test(location.pathname)) return ['stop', 'Logged out of Canva'];
    if (pageHas(S.captchaSigns)) return ['stop', 'Canva asks you to verify you are human'];
    if (pageHas(S.slowDownSigns)) return ['stop', 'Canva says too many requests, slow down'];
    return null;
  }

  async function run(jobId, afterUse, opts = {}) {
    const format = ((opts && opts.format) || 'pptx').toLowerCase();
    const hasPremiumAccount = Boolean(opts && opts.hasPremiumAccount);
    const onlyPremium = Boolean(opts && opts.onlyPremium);

    const step = (name) => send({ type: 'STEP', jobId, step: name });
    const result = (kind, error) => send({ type: 'RESULT', jobId, kind, error });
    const notFound = (what) => {
      const p = problem();
      if (p) return result(...p);
      if (isBlockedByPaywall(hasPremiumAccount)) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }
      const seen = [
        ...new Set(
          [...document.querySelectorAll(S.clickable)].filter(visible).map(labelOf).filter(Boolean)
        ),
      ]
        .slice(0, 30)
        .join(' | ')
        .slice(0, 400);
      return result(
        'retry',
        `Could not find "${what}" on ${location.pathname}. Buttons on the page: ${seen || 'none'}`,
      );
    };
    const T = S.stepTimeoutSec;

    const p = problem();
    if (p) return result(...p);

    // If onlyPremium mode is enabled, only filter on the template page (never once
    // inside the editor, where template license metadata is no longer present).
    const isEditor = Boolean(afterUse) || S.editorPath.test(location.pathname);
    if (onlyPremium && !isEditor && !opts.isPremium && !isTemplatePro()) {
      return result('skip', 'Skipped: Not a premium template (Premium-only mode enabled)');
    }

    // ── Step 1: Open template / editor ──────────────────────────────────────
    if (S.editorPath.test(location.pathname)) {
      await step('editor-opened');
    } else {
      // Check if blocked by paywall before clicking
      if (isBlockedByPaywall(hasPremiumAccount)) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }

      const use = await waitFor(() => findUseTemplate(), T * 2);
      if (!use) {
        if (isBlockedByPaywall(hasPremiumAccount)) {
          return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
        }
        return notFound(S.useTemplate[0]);
      }

      // Check again right before clicking
      if (isBlockedByPaywall(hasPremiumAccount) || (!hasPremiumAccount && isButtonPro(use))) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }

      await step('use-template');
      const anchor = use.tagName === 'A' ? use : use.closest('a');
      if (anchor && anchor.target && anchor.target.toLowerCase() !== '_self') {
        anchor.target = '_self';
      }
      const href = anchor && anchor.getAttribute('href');
      if (href && href.includes('/design/')) {
        send({ type: 'NAVIGATE_JOB', jobId, url: href });
      } else {
        press(use);
        if (anchor && anchor !== use && !anchor.contains(use)) press(anchor);
      }

      // Actively watch for paywall modal or editor navigation
      const editorWaitSec = Math.max(25, T * 2);
      for (let sec = 0; sec < editorWaitSec; sec++) {
        await sleep(1000);
        if (isBlockedByPaywall(hasPremiumAccount)) {
          return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
        }
        if (S.editorPath.test(location.pathname)) {
          await step('editor-opened');
          break;
        }
      }

      if (!S.editorPath.test(location.pathname)) {
        if (isBlockedByPaywall(hasPremiumAccount)) {
          return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
        }

        const status = await send({ type: 'GET_JOB_STATUS', jobId });
        if (status && status.switchedTab) {
          // Editor opened in a new tab; background worker took over
          return;
        }

        if (hasPremiumAccount) {
          return result('retry', 'Timed out waiting for editor to open');
        }
        return result('skip', 'Needs Canva Pro / Premium template');
      }
    }

    // ── Step 2: Open Share Menu → Click Download ────────────────────────────
    const share = await waitFor(() => findByText(S.share), S.editorLoadSec);
    if (!share) return notFound('Share');
    await step('share');
    press(share);
    await sleep(600);

    const menuItem = await waitFor(() => findByText(S.download), T);
    if (!menuItem) return notFound('Download in Share menu');
    await step('download-menu');
    press(menuItem);
    await sleep(600);

    // ── Step 3: Select Requested Format (PPTX, XLSX or MP4) ─────────────────
    if (isBlockedByPaywall(hasPremiumAccount)) {
      return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
    }

    let typeMenu = await waitFor(findFileTypeMenu, T);
    if (!typeMenu) {
      if (isBlockedByPaywall(hasPremiumAccount)) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }
      return notFound('File type dropdown');
    }

    const isFormatSelected = () => {
      const m = findFileTypeMenu();
      if (!m) return false;
      const t = norm(m.textContent);
      const aria = norm(m.getAttribute('aria-label') || '');
      const regex = formatWords(format).selected;
      return regex.test(t) || regex.test(aria);
    };

    let selected = isFormatSelected();

    // Loop up to 6 rounds to ensure requested format is genuinely selected
    for (let round = 1; round <= 6 && !selected; round++) {
      typeMenu = findFileTypeMenu();
      if (!typeMenu) break;

      // 1. If format is not currently visible, open the dropdown
      let option = findFormatOption(typeMenu, format);
      if (!option) {
        press(typeMenu);
        await step('file-type-opened');
        option = await waitFor(() => findFormatOption(typeMenu, format), 2.5);
      }

      // 2. Click the format option
      if (option) {
        clickOption(option, format);
        await sleep(600);
      }

      // 3. Verify if dropdown button now reflects requested format
      await waitFor(() => (isFormatSelected() ? true : null), 2);
      selected = isFormatSelected();
      if (selected) break;
      await sleep(400);
    }

    const fmtLabel = format.toUpperCase();
    if (!selected) {
      const current = typeMenu ? norm(typeMenu.textContent) : 'unknown';
      return result('retry', `Could not select ${fmtLabel} in dropdown (current: "${current}"). Stopped to prevent downloading wrong format.`);
    }

    await step(`${format}-selected`);
    await sleep(600);

    // ── Step 4: Click the Download button ───────────────────────────────────
    if (isBlockedByPaywall(hasPremiumAccount)) {
      return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
    }

    const finalButton = await waitFor(() => findFinalDownload(hasPremiumAccount), T);
    if (!finalButton) {
      if (isBlockedByPaywall(hasPremiumAccount)) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }
      return notFound('Download button');
    }
    await step('download-clicked');
    press(finalButton);

    const paywallImmediate = await waitFor(() => (isBlockedByPaywall(hasPremiumAccount) ? true : null), 4);
    if (paywallImmediate) {
      return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
    }

    // Keep watchdog refreshed while Canva compiles the file on its servers
    // (a video can take several minutes to render).
    const rounds = Math.ceil(((S.renderWaitSec && S.renderWaitSec[format]) || 75) / 3);
    for (let i = 0; i < rounds && !stopped; i++) {
      await sleep(3000);
      if (stopped) return;
      if (isBlockedByPaywall(hasPremiumAccount)) {
        return result('skip', hasPremiumAccount ? 'Paywall encountered on Pro account' : 'Needs Canva Pro / Premium template');
      }
      await step('download-clicked');

      const btn = findFinalDownload(hasPremiumAccount);
      if (btn && !btn.disabled) {
        const body = norm(document.body.innerText).slice(0, 200000);
        const preparing = S.preparingSigns.test(body);
        if (!preparing) {
          press(btn);
        }
      }
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return; // ignore messages from frames and other windows
    if (ev.data && ev.data.type === '__CANVA_OPEN_URL__' && typeof ev.data.url === 'string' && runningJob) {
      send({ type: 'NAVIGATE_JOB', jobId: runningJob, url: ev.data.url });
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    // The file has started downloading: stop clicking Download again, so Canva
    // does not make (or render) the same file twice.
    if (msg && msg.type === 'STOP_RUN' && msg.jobId === runningJob) {
      stopped = true;
      return;
    }
    if (!msg || msg.type !== 'RUN' || msg.jobId === runningJob) return;
    runningJob = msg.jobId;
    stopped = false;
    run(msg.jobId, msg.afterUse, {
      format: msg.format,
      hasPremiumAccount: msg.hasPremiumAccount,
      onlyPremium: msg.onlyPremium,
      isPremium: msg.isPremium,
    }).catch((e) =>
      send({ type: 'RESULT', jobId: msg.jobId, kind: 'retry', error: `Runner error: ${e.message}` })
    );
  });
})();
