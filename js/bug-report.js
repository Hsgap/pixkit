(() => {
  'use strict';

  const RTDB_BUG_REPORTS_URL =
    'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/bug_reports.json';
  const RTDB_BUG_STATUS_BASE =
    'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/bug_status';
  const FORMSUBMIT_URL = 'https://formsubmit.co/ajax/support@pixkit.site';
  const BUG_NOTIFY_URL = 'https://pixkit-sync-relay.rishiraj29112009.workers.dev/notify-bug';
  const BUG_HISTORY_KEY = 'pixkit_bug_history_v1';

  function isDesktopRuntime() {
    return Boolean(
      window.__TAURI__ ||
        window.__TAURI_INTERNALS__ ||
        document.documentElement.classList.contains('pixkit-desktop')
    );
  }

  async function getDesktopAppVersion() {
    try {
      const fn = window.__TAURI__ && window.__TAURI__.app && window.__TAURI__.app.getVersion;
      if (typeof fn === 'function') return await fn();
    } catch (_) {}
    return '1.0.34';
  }

  function sendDesktopNotification(title, body) {
    try {
      if (!('Notification' in window)) return;
      if (Notification.permission === 'granted') {
        new Notification(title, { body });
      } else if (Notification.permission === 'default') {
        Notification.requestPermission().then((p) => {
          if (p === 'granted') new Notification(title, { body });
        });
      }
    } catch (_) {}
  }

  function saveLocalBugLog(entry) {
    try {
      const raw = localStorage.getItem(BUG_HISTORY_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const arr = Array.isArray(list) ? list : [];
      arr.unshift(entry);
      if (arr.length > 50) arr.length = 50;
      localStorage.setItem(BUG_HISTORY_KEY, JSON.stringify(arr));
      window.dispatchEvent(new CustomEvent('pixkit-bug-logged', { detail: entry }));
    } catch (_) {}
  }

  const CATEGORIES = ['Crash / Freeze', 'Wrong Output', 'Too Slow', 'UI Glitch', 'Other'];
  const CATEGORY_SLUG = (label) =>
    label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  let dialogEl = null;
  let activeToolName = 'General Studio';
  let activeScreenshotDataUrl = '';
  let supportsDisplayTransition;

  // Modern Web Guidance: probe real discrete display transition support (Firefox parses but drops it)
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
      return false;
    }
    const probe = document.createElement('div');
    probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = 'none';
    supportsDisplayTransition = getComputedStyle(probe).display === 'block';
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay();
  }

  async function closeTopLayer(dialog) {
    if (!dialog || !dialog.open) return;
    if (!supportsTopLayerExit()) {
      dialog.setAttribute('data-closing', '');
      const animations = dialog.getAnimations ? dialog.getAnimations({ subtree: true }) : [];
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 400)),
        ]);
      }
      if (!dialog.hasAttribute('data-closing')) return;
      dialog.removeAttribute('data-closing');
    }
    dialog.close();
  }

  function detectBrowserAndOS() {
    const ua = navigator.userAgent || '';
    const uad = navigator.userAgentData;
    let browser = 'Browser';
    if (navigator.brave && typeof navigator.brave.isBrave === 'function') {
      browser = 'Brave';
    }
    if (uad && Array.isArray(uad.brands) && uad.brands.length) {
      const match = uad.brands.find((b) =>
        /Edge|Edg|Opera|OPR|Brave|Chrome|Chromium|Firefox/i.test(b.brand)
      );
      if (match) {
        const cleanBrand = match.brand.replace(/^Google\s+/i, '').replace(/^Microsoft\s+/i, '');
        if (browser === 'Brave' && /Chrome/i.test(cleanBrand)) {
          browser = `Brave (${match.version})`;
        } else {
          browser = `${cleanBrand} ${match.version}`.trim();
        }
      }
    }
    if (browser === 'Browser' || browser === 'Brave') {
      const prefix = browser === 'Brave' ? 'Brave / ' : '';
      let m;
      if ((m = ua.match(/Edg\/([\d.]+)/))) browser = `${prefix}Edge ${m[1].split('.')[0]}`;
      else if ((m = ua.match(/OPR\/([\d.]+)/))) browser = `${prefix}Opera ${m[1].split('.')[0]}`;
      else if ((m = ua.match(/Firefox\/([\d.]+)/))) browser = `Firefox ${m[1].split('.')[0]}`;
      else if ((m = ua.match(/Chrome\/([\d.]+)/))) browser = `${prefix}Chrome ${m[1].split('.')[0]}`;
      else if ((m = ua.match(/Version\/([\d.]+).*Safari/))) browser = `Safari ${m[1].split('.')[0]}`;
    }

    let os = (uad && uad.platform) || navigator.platform || 'Unknown OS';
    if (/Mac/i.test(os) || /Macintosh/i.test(ua)) os = 'macOS';
    else if (/Win/i.test(os) || /Windows/i.test(ua)) os = 'Windows';
    else if (/Android/i.test(ua)) {
      const am = ua.match(/Android\s+([\d.]+)/i);
      os = am ? `Android ${am[1]}` : 'Android';
    } else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS / iPadOS';
    else if (/Linux/i.test(os) || /Linux/i.test(ua)) os = 'Linux';

    return { browser, os };
  }

  function detectWebGLRenderer() {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      if (!gl) return { gpuName: 'Software / No WebGL', webglVersion: 'None' };
      const webglVersion = gl instanceof WebGL2RenderingContext ? 'WebGL2' : 'WebGL1';
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      let renderer = dbg
        ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        : gl.getParameter(gl.RENDERER);
      renderer = String(renderer || 'WebGL GPU').replace(/\s+/g, ' ').trim();
      if (renderer.length > 90) renderer = renderer.slice(0, 87) + '...';
      return { gpuName: renderer, webglVersion };
    } catch (_) {
      return { gpuName: 'WebGL Unavailable', webglVersion: 'Unknown' };
    }
  }

  async function collectWebDiagnostics() {
    const isDesk = isDesktopRuntime();
    const { gpuName, webglVersion } = detectWebGLRenderer();
    const webgpuSupported = 'gpu' in navigator;
    const dpr = Math.round((window.devicePixelRatio || 1) * 100) / 100;
    const viewport = `${window.innerWidth}×${window.innerHeight} (DPR ${dpr})`;
    const screenRes = `${window.screen?.width || 0}×${window.screen?.height || 0}`;

    if (isDesk) {
      const appVer = await getDesktopAppVersion();
      let sys = null;
      try {
        if (typeof window.getPixKitDesktopSystemInfo === 'function') {
          sys = await window.getPixKitDesktopSystemInfo();
        } else if (window.__TAURI__?.core?.invoke) {
          sys = await window.__TAURI__.core.invoke('get_system_info');
        }
      } catch (_) {}

      const fallback = detectBrowserAndOS();
      const osBase = sys?.os || fallback.os;
      const os = sys?.osVersion ? `${osBase} ${sys.osVersion}` : osBase;
      const arch = sys?.arch || (navigator.platform && /arm/i.test(navigator.platform) ? 'arm64' : navigator.platform || 'Desktop');
      const cpuCores = Number(sys?.cpuCores) || Number(navigator.hardwareConcurrency) || 0;
      const cpuName = sys?.cpuName ? `${sys.cpuName} (${arch})` : arch;
      const totalRam = sys?.totalRamGb > 0 ? `${sys.totalRamGb} GB` : 'Native Desktop';
      const appLabel = `PixKit Desktop v${appVer}`;

      return {
        isDesktop: true,
        browser: appLabel,
        os,
        device: `${appLabel} · ${os}`,
        viewport,
        screenRes,
        cpuName,
        cpuCores,
        abi: arch,
        gpuName,
        gpuApi: webgpuSupported ? `WebGPU + ${webglVersion}` : webglVersion,
        webgpuSupported,
        totalRam,
        appVersion: appVer,
      };
    }

    const { browser, os } = detectBrowserAndOS();
    const cpuCores = Number(navigator.hardwareConcurrency) || 0;
    const devMem = Number(navigator.deviceMemory) || 0;
    const totalRam = devMem > 0 ? `${devMem} GB (Browser reported)` : 'Browser hidden';

    let arch = '';
    try {
      if (navigator.userAgentData?.getHighEntropyValues) {
        const he = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness']);
        if (he.architecture) {
          arch = he.bitness ? `${he.architecture} (${he.bitness}-bit)` : he.architecture;
        }
      }
    } catch (_) {}
    if (!arch) {
      arch = navigator.platform || 'Web';
    }

    return {
      isDesktop: false,
      browser,
      os,
      device: `${os} · ${browser}`,
      viewport,
      screenRes,
      cpuName: arch,
      cpuCores,
      abi: arch,
      gpuName,
      gpuApi: webgpuSupported ? `WebGPU + ${webglVersion}` : webglVersion,
      webgpuSupported,
      totalRam,
      appVersion: 'Web Studio',
    };
  }

  function resizeScreenshotToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file || !file.type.startsWith('image/')) {
        reject(new Error('Please select an image file.'));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read the selected image.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Could not decode the selected image.'));
        img.onload = () => {
          const maxSide = 960;
          const longest = Math.max(img.width, img.height);
          const ratio = longest > maxSide ? maxSide / longest : 1;
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.76));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function getToolListFromPage() {
    const tools = ['General Studio'];
    document.querySelectorAll('section.view[id^="tool-"]').forEach((sec) => {
      const h1 = sec.querySelector('.page-title h1');
      if (h1) {
        const name = h1.textContent.replace(/\s+/g, ' ').trim();
        if (name && !tools.includes(name)) tools.push(name);
      }
    });
    return tools;
  }

  function ensureDialog() {
    if (dialogEl) return dialogEl;

    const dialog = document.createElement('dialog');
    dialog.id = 'pixkit-bug-dialog';
    dialog.className = 'pixkit-bug-dialog';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'pixkit-bug-title');

    const categoryRadiosHtml = CATEGORIES.map((cat, idx) => {
      const slug = CATEGORY_SLUG(cat);
      const id = `bug-cat-${slug}`;
      return `
        <div class="bug-cat-option">
          <input type="radio" id="${id}" name="category" value="${cat}" class="visually-hidden" ${idx === 0 ? 'checked' : ''}>
          <label for="${id}" class="bug-cat-pill">${cat}</label>
        </div>
      `;
    }).join('');

    dialog.innerHTML = `
      <div class="bug-dialog-inner">
        <div class="bug-dialog-header">
          <div class="bug-dialog-brand">
            <span class="bug-dialog-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/>
                <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/>
                <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/>
                <path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/>
                <path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/>
                <path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/>
                <path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/>
              </svg>
            </span>
            <div>
              <h1 id="pixkit-bug-title">Report a Bug</h1>
              <p class="bug-dialog-sub" id="pixkit-bug-sub">PixKit Web Studio</p>
            </div>
          </div>
          <button type="button" class="bug-close-btn" id="pixkit-bug-close-btn" aria-label="Close dialog">×</button>
        </div>

        <form id="pixkit-bug-form" novalidate aria-labelledby="pixkit-bug-title">
          <div class="bug-field" id="bug-tool-picker-wrap" hidden>
            <label for="bug-tool-select">Tool / Area</label>
            <select id="bug-tool-select" name="tool" class="bug-input"></select>
          </div>

          <fieldset class="bug-fieldset">
            <legend class="bug-legend">Issue Type</legend>
            <div class="bug-cat-grid">${categoryRadiosHtml}</div>
          </fieldset>

          <div class="bug-field">
            <label for="bug-desc-input">What happened? <span class="bug-req" aria-hidden="true">*</span></label>
            <textarea
              id="bug-desc-input"
              name="message"
              class="bug-input bug-textarea"
              rows="3"
              minlength="4"
              required
              placeholder="Describe what broke, what you expected, or steps to reproduce..."
              aria-describedby="bug-desc-error"
            ></textarea>
            <span id="bug-desc-error" class="bug-field-error" aria-live="polite"></span>
          </div>

          <div class="bug-form-row">
            <div class="bug-field">
              <label for="bug-email-input">Your Email <span class="bug-req" aria-hidden="true">*</span></label>
              <input
                id="bug-email-input"
                name="email"
                type="email"
                class="bug-input"
                required
                autocomplete="email"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                enterkeyhint="send"
                placeholder="you@example.com"
                aria-describedby="bug-email-hint bug-email-error"
              >
              <span id="bug-email-hint" class="bug-field-hint">Required so we can follow up when the bug is fixed.</span>
              <span id="bug-email-error" class="bug-field-error" aria-live="polite"></span>
            </div>

            <div class="bug-field">
              <label for="bug-screenshot-input">Attach Screenshot <span class="bug-opt">(optional)</span></label>
              <div class="bug-shot-drop" id="bug-shot-picker-row">
                <input id="bug-screenshot-input" name="screenshot" type="file" accept="image/*" class="visually-hidden">
                <button type="button" class="bug-shot-btn" id="bug-shot-trigger">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>
                  </svg>
                  <span>Choose screenshot image</span>
                </button>
                <span class="bug-shot-meta" id="bug-shot-meta">PNG, JPG, WebP · Auto-compressed</span>
              </div>
              <div class="bug-shot-preview-box" id="bug-shot-preview-box" hidden>
                <img id="bug-shot-preview-img" alt="Attached bug screenshot preview">
                <button type="button" class="bug-shot-remove-btn" id="bug-shot-remove-btn" aria-label="Remove attached screenshot">Remove</button>
              </div>
            </div>
          </div>

          <details class="bug-diag-details">
            <summary class="bug-diag-summary">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
              </svg>
              <span>Diagnostics included to fix your issue</span>
              <span class="bug-diag-sub">Private files are never sent</span>
            </summary>
            <div class="bug-diag-list" id="pixkit-bug-diag-list">Loading browser diagnostics...</div>
          </details>

          <div id="pixkit-bug-status" class="bug-submit-status" role="status" aria-live="polite" hidden></div>

          <div class="bug-dialog-actions">
            <button type="button" class="bug-cancel-btn" id="pixkit-bug-cancel-btn">Cancel</button>
            <button type="submit" class="bug-submit-btn" id="pixkit-bug-submit-btn">Send Bug Report</button>
          </div>
        </form>
      </div>
    `;

    document.body.appendChild(dialog);

    // Light dismiss fallback when closedby="any" is unsupported (e.g. Safari)
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e)) closeTopLayer(dialog);
      });
    }

    // Intercept Esc / native cancel so exit animation plays on Safari/Firefox too
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      closeTopLayer(dialog);
    });

    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });

    const closeBtn = dialog.querySelector('#pixkit-bug-close-btn');
    const cancelBtn = dialog.querySelector('#pixkit-bug-cancel-btn');
    closeBtn.addEventListener('click', () => closeTopLayer(dialog));
    cancelBtn.addEventListener('click', () => closeTopLayer(dialog));

    const form = dialog.querySelector('#pixkit-bug-form');
    const descInput = dialog.querySelector('#bug-desc-input');
    const descErr = dialog.querySelector('#bug-desc-error');
    const emailInput = dialog.querySelector('#bug-email-input');
    const emailErr = dialog.querySelector('#bug-email-error');
    const shotInput = dialog.querySelector('#bug-screenshot-input');
    const shotTrigger = dialog.querySelector('#bug-shot-trigger');
    const shotRow = dialog.querySelector('#bug-shot-picker-row');
    const shotBox = dialog.querySelector('#bug-shot-preview-box');
    const shotImg = dialog.querySelector('#bug-shot-preview-img');
    const shotRemove = dialog.querySelector('#bug-shot-remove-btn');
    const statusBox = dialog.querySelector('#pixkit-bug-status');
    const submitBtn = dialog.querySelector('#pixkit-bug-submit-btn');

    function validateDesc(showMsg) {
      const val = descInput.value.trim();
      let msg = '';
      if (!val) msg = 'Please describe what happened so we can investigate.';
      else if (val.length < 4) msg = 'Please add at least a few words describing the bug.';
      descInput.setCustomValidity(msg);
      if (showMsg) {
        descInput.setAttribute('aria-invalid', msg ? 'true' : 'false');
        descErr.textContent = msg;
      }
      return !msg;
    }

    function validateEmail(showMsg) {
      const val = emailInput.value.trim();
      let msg = '';
      if (!val) msg = 'Email address is required.';
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
        msg = 'Please enter a valid email address (for example name@example.com).';
      }
      emailInput.setCustomValidity(msg);
      if (showMsg) {
        emailInput.setAttribute('aria-invalid', msg ? 'true' : 'false');
        emailErr.textContent = msg;
      }
      return !msg;
    }

    let descTouched = false;
    let emailTouched = false;
    descInput.addEventListener('blur', () => {
      if (descInput.value.trim() || descTouched) validateDesc(true);
    });
    descInput.addEventListener('input', () => {
      descTouched = true;
      descInput.setCustomValidity('');
      descInput.removeAttribute('aria-invalid');
      descErr.textContent = '';
    });

    emailInput.addEventListener('blur', () => {
      if (emailInput.value.trim() || emailTouched) validateEmail(true);
    });
    emailInput.addEventListener('input', () => {
      emailTouched = true;
      emailInput.setCustomValidity('');
      emailInput.removeAttribute('aria-invalid');
      emailErr.textContent = '';
    });

    shotTrigger.addEventListener('click', () => shotInput.click());
    shotInput.addEventListener('change', async () => {
      const file = shotInput.files && shotInput.files[0];
      if (!file) return;
      try {
        const dataUrl = await resizeScreenshotToDataUrl(file);
        activeScreenshotDataUrl = dataUrl;
        shotImg.src = dataUrl;
        shotRow.hidden = true;
        shotBox.hidden = false;
      } catch (err) {
        statusBox.className = 'bug-submit-status is-error';
        statusBox.textContent = err.message || 'Could not load screenshot.';
        statusBox.hidden = false;
      }
    });

    shotRemove.addEventListener('click', () => {
      activeScreenshotDataUrl = '';
      shotInput.value = '';
      shotImg.removeAttribute('src');
      shotBox.hidden = true;
      shotRow.hidden = false;
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const descOk = validateDesc(true);
      const emailOk = validateEmail(true);
      if (!descOk) {
        descInput.focus();
        return;
      }
      if (!emailOk) {
        emailInput.focus();
        return;
      }

      const pickerWrap = dialog.querySelector('#bug-tool-picker-wrap');
      const toolSelect = dialog.querySelector('#bug-tool-select');
      const chosenTool = !pickerWrap.hidden && toolSelect.value ? toolSelect.value : activeToolName;
      const catInput = form.querySelector('input[name="category"]:checked');
      const category = catInput ? catInput.value : 'Other';
      const cleanEmail = emailInput.value.trim();
      const cleanMessage = descInput.value.trim();

      submitBtn.disabled = true;
      submitBtn.textContent = 'Sending...';
      statusBox.hidden = true;

      try {
        const diag = await collectWebDiagnostics();
        const isDesk = isDesktopRuntime();
        const platformVal = isDesk ? 'desktop' : 'web';
        const appVer = isDesk ? await getDesktopAppVersion() : diag.appVersion;
        const now = Date.now();
        const dateStr = new Date(now).toISOString().slice(0, 16).replace('T', ' ');

        const rtdbPayload = {
          tool: chosenTool,
          category,
          email: cleanEmail,
          message: cleanMessage,
          platform: platformVal,
          appVersion: appVer,
          device: diag.device,
          browser: diag.browser,
          os: diag.os,
          viewport: diag.viewport,
          screenRes: diag.screenRes,
          abi: diag.abi,
          cpuName: diag.cpuName,
          cpuCores: diag.cpuCores,
          gpuName: diag.gpuName,
          gpuApi: diag.gpuApi,
          vulkanSupported: diag.webgpuSupported,
          totalRam: diag.totalRam,
          status: 'open',
          timestamp: now,
          date: dateStr,
        };
        if (activeScreenshotDataUrl) {
          rtdbPayload.screenshot = activeScreenshotDataUrl;
        }

        const subjectPrefix = isDesk ? '[PixKit Desktop Bug]' : '[PixKit Web Bug]';
        const topicPrefix = isDesk ? '[Desktop Bug]' : '[Web Bug]';
        const formSummary = [
          `Tool: ${chosenTool}`,
          `Category: ${category}`,
          `Email: ${cleanEmail}`,
          `Platform: ${isDesk ? `Desktop App v${appVer}` : 'Web Studio'}`,
          `OS & Engine: ${diag.os} · ${diag.browser}`,
          `Viewport: ${diag.viewport} · Screen ${diag.screenRes}`,
          `GPU: ${diag.gpuName} (${diag.gpuApi})`,
          `CPU / RAM: ${diag.cpuCores || '?'} cores (${diag.cpuName}) · ${diag.totalRam}`,
          '',
          cleanMessage,
        ].join('\n');

        const [rtdbRes, formRes] = await Promise.allSettled([
          fetch(RTDB_BUG_REPORTS_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(rtdbPayload),
          }),
          fetch(FORMSUBMIT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              _subject: `${subjectPrefix} ${chosenTool} — ${category}`,
              topic: `${topicPrefix} ${chosenTool} — ${category}`,
              sender: cleanEmail,
              message: formSummary,
              date: dateStr,
            }),
          }),
        ]);

        let rtdbOk = false;
        let rtdbId = '';
        if (rtdbRes.status === 'fulfilled' && rtdbRes.value.ok) {
          rtdbOk = true;
          try {
            const j = await rtdbRes.value.json();
            if (j && j.name) rtdbId = String(j.name);
          } catch (_) {}
        }
        const formOk = formRes.status === 'fulfilled' && formRes.value.ok;
        const ok = rtdbOk || formOk;

        if (!ok) throw new Error('Network error while sending bug report.');

        fetch(BUG_NOTIFY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            platform: platformVal === 'desktop' ? 'Desktop (macOS/PC)' : 'Web Studio',
            reportId: rtdbId || '',
            tool: chosenTool,
            category,
            email: cleanEmail,
            device: diag.device,
            appVersion: appVer,
            message: cleanMessage,
          }),
        }).catch(() => {});

        if (rtdbOk && rtdbId) {
          fetch(`${RTDB_BUG_STATUS_BASE}/${rtdbId}.json`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ status: 'open', tool: chosenTool, updatedAt: now }),
          }).catch(() => {});
        }

        saveLocalBugLog({
          id: rtdbId || `local-${now}`,
          tool: chosenTool,
          category,
          email: cleanEmail,
          message: cleanMessage,
          appVersion: appVer,
          device: diag.device,
          browser: diag.browser,
          os: diag.os,
          viewport: diag.viewport,
          cpuName: diag.cpuName,
          cpuCores: diag.cpuCores,
          gpuName: diag.gpuName,
          gpuApi: diag.gpuApi,
          totalRam: diag.totalRam,
          hasScreenshot: Boolean(activeScreenshotDataUrl),
          rtdbSynced: rtdbOk,
          emailForwarded: formOk,
          adminStatus: 'open',
          timestamp: now,
          date: dateStr,
        });

        if (isDesk) {
          sendDesktopNotification(
            `Bug Reported · ${chosenTool}`,
            `Your bug has been reported.\nFor any further info, you'll get updates on ${cleanEmail}.`
          );
        }

        statusBox.className = 'bug-submit-status is-success';
        statusBox.textContent = '✓ Bug report sent! Thank you for helping improve PixKit.';
        statusBox.hidden = false;

        form.reset();
        activeScreenshotDataUrl = '';
        shotImg.removeAttribute('src');
        shotBox.hidden = true;
        shotRow.hidden = false;
        descInput.removeAttribute('aria-invalid');
        emailInput.removeAttribute('aria-invalid');
        descErr.textContent = '';
        emailErr.textContent = '';

        setTimeout(() => {
          closeTopLayer(dialog);
          statusBox.hidden = true;
        }, 1200);
      } catch (err) {
        statusBox.className = 'bug-submit-status is-error';
        statusBox.innerHTML =
          `Could not send right now. Please check your connection or email ` +
          `<a href="mailto:support@pixkit.site?subject=${encodeURIComponent('[PixKit Web Bug] ' + chosenTool)}">support@pixkit.site</a>.`;
        statusBox.hidden = false;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Send Bug Report';
      }
    });

    dialogEl = dialog;
    return dialogEl;
  }

  async function renderDiagnosticsPreview(toolLabel) {
    const dialog = ensureDialog();
    const listEl = dialog.querySelector('#pixkit-bug-diag-list');
    const subEl = dialog.querySelector('#pixkit-bug-sub');
    const diag = await collectWebDiagnostics();
    if (subEl) subEl.textContent = `${toolLabel} · ${diag.browser} · ${diag.os}`;
    if (!listEl) return;
    const rows = [
      ['Tool', toolLabel],
      [diag.isDesktop ? 'App & OS' : 'Browser & OS', `${diag.browser} · ${diag.os}`],
      [diag.isDesktop ? 'Window & Screen' : 'Viewport & Screen', `${diag.viewport} · Screen ${diag.screenRes}`],
      ['GPU & Graphics', `${diag.gpuName} (${diag.gpuApi})`],
      ['CPU & RAM', `${diag.cpuCores || '?'} cores · ${diag.cpuName} · ${diag.totalRam}`],
    ];
    listEl.innerHTML = rows
      .map(
        ([k, v]) =>
          `<div class="bug-diag-row"><span>${k}</span><strong>${String(v)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')}</strong></div>`
      )
      .join('');
  }

  window.openPixKitBugReport = function (toolName, allowPicker = false) {
    const dialog = ensureDialog();
    activeToolName = toolName || 'General Studio';

    const pickerWrap = dialog.querySelector('#bug-tool-picker-wrap');
    const toolSelect = dialog.querySelector('#bug-tool-select');
    const descInput = dialog.querySelector('#bug-desc-input');
    const statusBox = dialog.querySelector('#pixkit-bug-status');

    if (statusBox) statusBox.hidden = true;

    if (allowPicker) {
      const tools = getToolListFromPage();
      toolSelect.innerHTML = tools
        .map((t) => `<option value="${t.replace(/"/g, '&quot;')}">${t.replace(/</g, '&lt;')}</option>`)
        .join('');
      toolSelect.value = tools.includes(activeToolName) ? activeToolName : tools[0];
      pickerWrap.hidden = false;
      pickerWrap.style.display = '';
      toolSelect.onchange = () => renderDiagnosticsPreview(toolSelect.value);
    } else {
      pickerWrap.hidden = true;
      pickerWrap.style.display = 'none';
    }

    renderDiagnosticsPreview(activeToolName);
    if (!dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => descInput && descInput.focus());
    }
  };

  function injectToolHeaderBugButtons() {
    document.querySelectorAll('section.view[id^="tool-"] .page-title').forEach((header) => {
      if (header.dataset.bugBtnAttached === '1') return;
      const backBtn = header.querySelector('.back-btn');
      const titleEl = header.querySelector('h1');
      if (!backBtn || !titleEl) return;

      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'page-title-actions';

      const bugBtn = document.createElement('button');
      bugBtn.type = 'button';
      bugBtn.className = 'tool-bug-btn';
      bugBtn.title = 'Report a bug in this tool';
      bugBtn.setAttribute('aria-label', 'Report a bug in this tool');
      bugBtn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/>
          <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/>
          <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/>
          <path d="M12 20v-9"/>
        </svg>
        <span class="tool-bug-btn-text">Report Bug</span>
      `;
      bugBtn.addEventListener('click', () => {
        const liveTool = titleEl.textContent.replace(/\s+/g, ' ').trim() || 'PixKit Tool';
        window.openPixKitBugReport(liveTool, false);
      });

      backBtn.parentNode.insertBefore(actionsWrap, backBtn);
      actionsWrap.appendChild(bugBtn);
      actionsWrap.appendChild(backBtn);
      header.dataset.bugBtnAttached = '1';
    });
  }

  function injectSettingsSupportRow() {
    const settingsView = document.getElementById('settings-view');
    if (!settingsView || settingsView.dataset.bugSettingsAttached === '1') return;
    const supportHeaders = Array.from(settingsView.querySelectorAll('.settings-card-header h3'));
    const supportH3 = supportHeaders.find((h) => /Support\s*&\s*Feedback/i.test(h.textContent));
    const card = supportH3 ? supportH3.closest('.settings-panel-card') : null;
    const body = card ? card.querySelector('.settings-card-body') : null;
    if (!body) return;

    const row = document.createElement('div');
    row.className = 'settings-row';
    row.style.borderBottom = '1px solid var(--line)';
    row.style.paddingBottom = '16px';
    row.style.marginBottom = '16px';
    row.innerHTML = `
      <div class="settings-row-label">
        <strong>Report a Bug or Tool Issue</strong>
        <div class="settings-help">Send a bug report with optional screenshot &amp; automatic browser/GPU diagnostics straight to our engineering team.</div>
      </div>
      <div class="settings-row-action">
        <button type="button" class="settings-action-btn" id="settings-open-bug-btn" style="background: rgba(215, 243, 106, 0.22); border-color: var(--accent-lime-border); color: var(--ink);">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m8 2 1.88 1.88"/><path d="M14.12 3.88 16 2"/>
            <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1"/>
            <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/>
            <path d="M12 20v-9"/>
          </svg>
          <span>Report Bug</span>
        </button>
      </div>
    `;
    body.insertBefore(row, body.firstChild);
    const btn = row.querySelector('#settings-open-bug-btn');
    if (btn) btn.addEventListener('click', () => window.openPixKitBugReport('General Studio', true));
    settingsView.dataset.bugSettingsAttached = '1';
  }

  function init() {
    injectToolHeaderBugButtons();
    injectSettingsSupportRow();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
