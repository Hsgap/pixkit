(() => {
  'use strict';

  const RTDB_BASE =
    'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/device_sync';
  const DEFAULT_R2_RELAY_URL = 'https://pixkit-sync-relay.rishiraj29112009.workers.dev';
  const SYNC_ENABLED_KEY = 'pixkit_sync_enabled_v1';
  const SYNC_CODE_KEY = 'pixkit_sync_code_v1';
  const SYNC_DEVICE_ID_KEY = 'pixkit_sync_device_id_v1';
  const SYNC_SEEN_KEY = 'pixkit_sync_seen_v1';
  const SYNC_PRESETS_KEY = 'pixkit_sync_presets_v1';
  const SYNC_FEATURES_KEY = 'pixkit_sync_features_v1';
  const SYNC_PAIRED_KEY = 'pixkit_sync_paired_v1';

  let rootSse = null;
  let pollTimer = null;
  let cachedSyncCodeForId = '';
  let cachedDerivedSyncId = '';
  let applyingRemote = false;
  let localDevicePaused = false;
  let cachedDevices = {};
  let cachedTickets = {};
  let cachedPresets = {};
  let lastAppliedPrefsKey = '';
  const lastAppliedFieldKey = {};
  let pageWired = false;
  const downloadingIds = new Set();

  function getFeatureFlags() {
    const defaults = {
      syncImages: true,
      syncHandoff: true,
      syncTheme: true,
      syncPresets: true,
      syncNotifications: true,
    };
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_FEATURES_KEY) || '{}');
      return { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) };
    } catch (_) {
      return defaults;
    }
  }

  function isFeatureEnabled(key) {
    return getFeatureFlags()[key] !== false;
  }

  function setFeatureEnabled(key, val) {
    const flags = getFeatureFlags();
    flags[key] = !!val;
    try { localStorage.setItem(SYNC_FEATURES_KEY, JSON.stringify(flags)); } catch (_) {}
    updateSettingsCardUI();
  }

  function getRelayBase() {
    return String(window.PIXKIT_SYNC_RELAY_URL || DEFAULT_R2_RELAY_URL).replace(/\/+$/, '');
  }

  function isDesktopRuntime() {
    return Boolean(
      window.__TAURI__ ||
        window.__TAURI_INTERNALS__ ||
        document.documentElement.classList.contains('pixkit-desktop')
    );
  }

  function detectOsLabel() {
    const ua = navigator.userAgent || '';
    if (/Mac/i.test(ua)) return 'macOS';
    if (/Win/i.test(ua)) return 'Windows';
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad/i.test(ua)) return 'iOS';
    if (/Linux/i.test(ua)) return 'Linux';
    return 'PC';
  }

  function getDeviceLabel() {
    return `${isDesktopRuntime() ? 'Desktop' : 'Web'} · ${detectOsLabel()}`;
  }

  function getDeviceId() {
    let id = '';
    try {
      id = localStorage.getItem(SYNC_DEVICE_ID_KEY) || '';
    } catch (_) {}
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      try {
        localStorage.setItem(SYNC_DEVICE_ID_KEY, id);
      } catch (_) {}
    }
    return id;
  }

  function generateSyncCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const pick = (n) => {
      let out = '';
      const arr = new Uint8Array(n);
      if (window.crypto?.getRandomValues) window.crypto.getRandomValues(arr);
      else for (let i = 0; i < n; i++) arr[i] = Math.floor(Math.random() * 256);
      for (let i = 0; i < n; i++) out += chars[arr[i] % chars.length];
      return out;
    };
    return `PIX-${pick(4)}-${pick(4)}`;
  }

  function normalizeSyncCode(raw) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '')
      .trim();
  }

  function getSyncCode() {
    try {
      let code = normalizeSyncCode(localStorage.getItem(SYNC_CODE_KEY));
      if (!code || code.length < 8) {
        code = generateSyncCode();
        localStorage.setItem(SYNC_CODE_KEY, code);
      }
      return code;
    } catch (_) {
      return generateSyncCode();
    }
  }

  function isSyncEnabled() {
    try {
      return localStorage.getItem(SYNC_ENABLED_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  async function deriveSyncId(code) {
    const clean = normalizeSyncCode(code);
    if (!clean) return '';
    if (clean === cachedSyncCodeForId && cachedDerivedSyncId) return cachedDerivedSyncId;
    const buf = new TextEncoder().encode(`pixkit-sync:${clean}`);
    const hash = await window.crypto.subtle.digest('SHA-256', buf);
    const id = Array.from(new Uint8Array(hash))
      .slice(0, 16)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    cachedSyncCodeForId = clean;
    cachedDerivedSyncId = id;
    return id;
  }

  async function deriveAesKey(code) {
    const clean = normalizeSyncCode(code);
    const keyMaterial = await window.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`pixkit-e2ee:${clean}`)
    );
    return window.crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
  }

  async function encryptPayload(code, metaObj, blob) {
    const key = await deriveAesKey(code);
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const metaBytes = new TextEncoder().encode(JSON.stringify(metaObj));
    const imgBytes = new Uint8Array(await blob.arrayBuffer());

    const plain = new Uint8Array(4 + metaBytes.length + imgBytes.length);
    new DataView(plain.buffer).setUint32(0, metaBytes.length, false);
    plain.set(metaBytes, 4);
    plain.set(imgBytes, 4 + metaBytes.length);

    const cipher = new Uint8Array(
      await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)
    );
    const out = new Uint8Array(12 + cipher.length);
    out.set(iv, 0);
    out.set(cipher, 12);
    return out;
  }

  async function decryptPayload(code, encryptedBuf) {
    const bytes = new Uint8Array(encryptedBuf);
    if (bytes.length < 28) throw new Error('Invalid encrypted payload');
    const iv = bytes.slice(0, 12);
    const cipher = bytes.slice(12);
    const key = await deriveAesKey(code);
    const plain = new Uint8Array(
      await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher)
    );
    const metaLen = new DataView(plain.buffer).getUint32(0, false);
    const metaJson = new TextDecoder().decode(plain.slice(4, 4 + metaLen));
    const meta = JSON.parse(metaJson);
    const imgBytes = plain.slice(4 + metaLen);
    const blob = new Blob([imgBytes], { type: meta.mimeType || 'image/png' });
    return { meta, blob };
  }

  function getSeenIds() {
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_SEEN_KEY) || '[]');
      return new Set(Array.isArray(raw) ? raw : []);
    } catch (_) {
      return new Set();
    }
  }

  function markSeenId(id) {
    if (!id) return;
    try {
      const list = Array.from(getSeenIds());
      if (!list.includes(id)) list.unshift(id);
      if (list.length > 80) list.length = 80;
      localStorage.setItem(SYNC_SEEN_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTimeAgo(ts) {
    if (!ts) return 'Just now';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 30) return 'Active now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function showSyncToast(msg, onClickOpen) {
    try {
      let toast = document.getElementById('pixkit-sync-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'pixkit-sync-toast';
        toast.style.cssText =
          'position:fixed;bottom:22px;right:22px;z-index:9999;background:var(--ink,#161A08);color:var(--white,#fff);padding:10px 16px;border-radius:9999px;font-size:12.5px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,0.22);opacity:0;transform:translateY(8px);transition:opacity .22s,transform .22s;';
        document.body.appendChild(toast);
      }
      toast.textContent = msg;
      toast.style.cursor = onClickOpen ? 'pointer' : 'default';
      toast.style.pointerEvents = onClickOpen ? 'auto' : 'none';
      toast.onclick = onClickOpen || null;
      requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
      });
      clearTimeout(toast._t);
      toast._t = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(8px)';
      }, 4200);
    } catch (_) {}
  }

  function notifySyncedArrival(fileName, fromDevice, onOpen) {
    if (!isFeatureEnabled('syncNotifications')) return;
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        const n = new Notification(`Synced from ${fromDevice || 'Linked Device'}`, {
          body: `${fileName} — Click to open in editor`,
        });
        n.onclick = () => {
          window.focus();
          if (onOpen) onOpen();
          n.close();
        };
      }
    } catch (_) {}
  }

  function makeThumbDataUrl(blob) {
    return new Promise((resolve) => {
      try {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          const w = img.naturalWidth || img.width || 1;
          const h = img.naturalHeight || img.height || 1;
          const s = Math.min(1, 200 / Math.max(w, h));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(w * s));
          c.height = Math.max(1, Math.round(h * s));
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/jpeg', 0.7));
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          resolve(null);
        };
        img.src = url;
      } catch (_) {
        resolve(null);
      }
    });
  }

  // Real scannable QR Code renderer
  function drawQrCode(canvas, text) {
    if (!canvas || !text) return;
    const ctx = canvas.getContext('2d');
    const size = canvas.width;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);

    if (typeof window.qrcode === 'function') {
      try {
        const qr = window.qrcode(0, 'M');
        qr.addData(text);
        qr.make();
        const count = qr.getModuleCount();
        const pad = 6;
        const cell = (size - pad * 2) / count;
        ctx.fillStyle = '#161A08';
        for (let r = 0; r < count; r++) {
          for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) {
              ctx.fillRect(
                Math.floor(pad + c * cell),
                Math.floor(pad + r * cell),
                Math.ceil(cell),
                Math.ceil(cell)
              );
            }
          }
        }
        return;
      } catch (_) {}
    } else if (!canvas.dataset.qrRetry) {
      canvas.dataset.qrRetry = '1';
      setTimeout(() => drawQrCode(canvas, text), 400);
    }
  }

  async function registerCurrentDevice(syncId, online = true) {
    if (!syncId || !isSyncEnabled()) return;
    const devId = getDeviceId();
    const existing = cachedDevices[devId];
    if (existing && existing.removed) {
      handleSelfRemoved();
      return;
    }
    const paused = existing ? Boolean(existing.paused) : localDevicePaused;
    let appVer = 'Web Studio';
    if (isDesktopRuntime()) {
      try {
        const fn = window.__TAURI__?.app?.getVersion;
        appVer = typeof fn === 'function' ? 'Desktop v' + (await fn()) : 'Desktop Studio';
      } catch (_) {
        appVer = 'Desktop Studio';
      }
    }
    const payload = {
      deviceId: devId,
      deviceLabel: getDeviceLabel(),
      platform: isDesktopRuntime() ? 'desktop' : 'web',
      os: detectOsLabel(),
      appVersion: appVer,
      paused,
      removed: false,
      online: Boolean(online),
      lastSeen: Date.now(),
    };
    try {
      await fetch(`${RTDB_BASE}/${syncId}/devices/${encodeURIComponent(devId)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: !online,
      });
      cachedDevices[devId] = payload;
      renderSyncDevicesList();
    } catch (_) {}
  }

  function handleSelfRemoved() {
    localDevicePaused = false;
    cachedDevices = {};
    cachedTickets = {};
    try {
      localStorage.setItem(SYNC_ENABLED_KEY, '0');
      localStorage.setItem(SYNC_CODE_KEY, generateSyncCode());
    } catch (_) {}
    stopRealtime();
    updateSettingsCardUI();
    renderSyncDevicesPage();
    showSyncToast('This device was removed from Cross-Device Sync');
  }

  function processDevicesSnapshot(mapObj) {
    const devId = getDeviceId();
    const clean = {};
    if (mapObj && typeof mapObj === 'object') {
      for (const [k, v] of Object.entries(mapObj)) {
        if (!v || typeof v !== 'object') continue;
        if (k === devId && v.removed) {
          handleSelfRemoved();
          return;
        }
        if (!v.removed) clean[k] = v;
      }
    }
    cachedDevices = clean;
    if (clean[devId]) localDevicePaused = Boolean(clean[devId].paused);
    updateSettingsCardUI();
    renderSyncDevicesList();
  }

  async function pullDevices(syncId) {
    if (!syncId) return;
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/devices.json`, { cache: 'no-store' });
      if (!res.ok) return;
      processDevicesSnapshot((await res.json()) || {});
    } catch (_) {}
  }

  async function expireCompletedTickets(syncId) {
    const relayBase = getRelayBase();
    for (const [tid, t] of Object.entries(cachedTickets)) {
      if (!t || typeof t !== 'object') continue;
      const neededMap = t.neededBy && typeof t.neededBy === 'object' ? t.neededBy : {};
      const activeNeeded = Object.keys(neededMap).filter(
        (devId) => neededMap[devId] && cachedDevices[devId] && !cachedDevices[devId].removed
      );
      if (activeNeeded.length === 0) {
        delete cachedTickets[tid];
        fetch(`${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(tid)}.json`, {
          method: 'DELETE',
        }).catch(() => {});
        fetch(`${relayBase}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(tid)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
    }
  }

  async function markDeliveredAndMaybeDeleteR2(syncId, imageId) {
    const myId = getDeviceId();
    await fetch(
      `${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(imageId)}/neededBy/${encodeURIComponent(myId)}.json`,
      { method: 'DELETE' }
    ).catch(() => {});
    if (cachedTickets[imageId]?.neededBy) {
      delete cachedTickets[imageId].neededBy[myId];
    }
    await expireCompletedTickets(syncId);
  }

  async function processIncomingTickets(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused || !isFeatureEnabled('syncImages')) return;
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/tickets.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      cachedTickets = data && typeof data === 'object' ? data : {};
    } catch (_) {
      return;
    }

    const myId = getDeviceId();
    const code = getSyncCode();
    const relayBase = getRelayBase();

    for (const [tid, t] of Object.entries(cachedTickets)) {
      if (!t || typeof t !== 'object') continue;
      if (!t.neededBy || !t.neededBy[myId]) continue;
      if (downloadingIds.has(tid)) continue;

      if (getSeenIds().has(tid)) {
        await markDeliveredAndMaybeDeleteR2(syncId, tid);
        continue;
      }

      downloadingIds.add(tid);
      try {
        const r = await fetch(`${relayBase}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(tid)}`, {
          cache: 'no-store',
        });
        if (r.status === 404) {
          await markDeliveredAndMaybeDeleteR2(syncId, tid);
          continue;
        }
        if (!r.ok) continue;
        const encBuf = await r.arrayBuffer();
        const { meta, blob } = await decryptPayload(code, encBuf);
        const imported = await saveReceivedBlobLocally(meta, blob);
        await markDeliveredAndMaybeDeleteR2(syncId, tid);
        if (imported) {
          const openFn = () => {
            if (typeof window.openRecentFromPage === 'function') {
              window.openRecentFromPage(meta.name, false);
            }
          };
          showSyncToast(`Synced ${meta.name} from ${meta.deviceLabel || 'linked device'} (Click to open)`, openFn);
          notifySyncedArrival(meta.name, meta.deviceLabel, openFn);
        }
      } catch (_) {
      } finally {
        downloadingIds.delete(tid);
      }
    }

    await expireCompletedTickets(syncId);
  }

  // Handoff ("Continue on Desktop / Phone")
  async function checkIncomingHandoff(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused || !isFeatureEnabled('syncHandoff')) return;
    const myId = getDeviceId();
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/handoff/${encodeURIComponent(myId)}.json`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const h = await res.json();
      if (!h || !h.imageId) return;

      await fetch(`${RTDB_BASE}/${syncId}/handoff/${encodeURIComponent(myId)}.json`, {
        method: 'DELETE',
      }).catch(() => {});

      const relayBase = getRelayBase();
      const r = await fetch(`${relayBase}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(h.imageId)}`, {
        cache: 'no-store',
      });
      if (!r.ok) return;
      const encBuf = await r.arrayBuffer();
      const { meta, blob } = await decryptPayload(getSyncCode(), encBuf);
      fetch(`${relayBase}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(h.imageId)}`, {
        method: 'DELETE',
      }).catch(() => {});

      const isBatchHandoff = Boolean(meta.isBatch || meta.mimeType === 'application/zip' || (meta.name && meta.name.toLowerCase().endsWith('.zip')));
      const file = new File([blob], meta.name || (isBatchHandoff ? 'handoff.zip' : 'handoff.png'), {
        type: meta.mimeType || (isBatchHandoff ? 'application/zip' : 'image/png')
      });
      if (meta.toolId && typeof window.openToolWorkspace === 'function') {
        window.openToolWorkspace(meta.toolId);
      }
      if (isBatchHandoff) {
        if (meta.toolId === 'batch' && typeof window.handleBatchFilesSelect === 'function') {
          await window.handleBatchFilesSelect({ target: { files: [file] } });
        } else if (meta.toolId === 'batch-convert' && typeof window.handleBatchConvertFilesSelect === 'function') {
          await window.handleBatchConvertFilesSelect({ target: { files: [file] } });
        } else if (meta.toolId === 'batch-pdf' && typeof window.handleBatchPdfFilesSelect === 'function') {
          await window.handleBatchPdfFilesSelect({ target: { files: [file] } });
        } else if (meta.toolId === 'upscale' && typeof window.handleWebUpscaleZipFile === 'function') {
          await window.handleWebUpscaleZipFile(file);
        } else if (typeof window.handleBatchFilesSelect === 'function') {
          if (typeof window.openToolWorkspace === 'function') window.openToolWorkspace('batch');
          await window.handleBatchFilesSelect({ target: { files: [file] } });
        }
      } else if (typeof window.handleImageFile === 'function') {
        await window.handleImageFile(file);
      }
      if (typeof window.updateHeroPreview === 'function') {
        window.updateHeroPreview();
      }
      showSyncToast(`Continued ${meta.name} from ${meta.deviceLabel || 'linked device'}`);
      notifySyncedArrival(meta.name, meta.deviceLabel);
    } catch (_) {}
  }

  async function sendHandoff(targetDeviceId) {
    if (!isSyncEnabled() || !isFeatureEnabled('syncHandoff') || !targetDeviceId) return;
    const code = getSyncCode();
    const syncId = await deriveSyncId(code);
    if (!syncId) return;

    const sendPayload = async (blob, name, toolId, isBatch, count) => {
      if (!blob) return;
      if (blob.size > 20 * 1024 * 1024) {
        showSyncToast('Batch is over 20 MB sync relay limit');
        return;
      }
      const imageId = `ho_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const meta = {
        id: imageId,
        name: name || (isBatch ? 'pixkit-batch.zip' : 'pixkit-handoff.png'),
        toolId: toolId || window.activeTool || 'resize',
        mimeType: blob.type || (isBatch ? 'application/zip' : 'image/png'),
        isBatch: Boolean(isBatch),
        count: count || (isBatch ? 1 : 0),
        deviceLabel: getDeviceLabel(),
      };
      try {
        const encrypted = await encryptPayload(code, meta, blob);
        const up = await fetch(`${getRelayBase()}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(imageId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: encrypted,
        });
        if (!up.ok) return;
        await fetch(`${RTDB_BASE}/${syncId}/handoff/${encodeURIComponent(targetDeviceId)}.json`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageId, ts: Date.now() }),
        });
        const label = cachedDevices[targetDeviceId]?.deviceLabel || 'device';
        showSyncToast(isBatch ? `Sent batch (${count || ''} files) to ${label}` : `Sent to ${label}`);
      } catch (_) {}
    };

    if (typeof window.getActiveBatchHandoffPayload === 'function') {
      const batchPayload = await window.getActiveBatchHandoffPayload();
      if (batchPayload && batchPayload.blob) {
        await sendPayload(batchPayload.blob, batchPayload.name, batchPayload.toolId, batchPayload.isBatch, batchPayload.count);
        return;
      }
    }

    const eng = window.engine;
    if (!eng || !eng.activeCanvas || eng.activeCanvas.width === 0) {
      showSyncToast('Open an image or batch first to send it to another device');
      return;
    }
    eng.activeCanvas.toBlob((blob) => {
      sendPayload(blob, eng.filename || 'pixkit-handoff.png', window.activeTool || 'resize', false, 1);
    }, 'image/png');
  }

  function openHandoffMenu(btn) {
    const existing = document.getElementById('pixkit-handoff-popover');
    if (existing) { existing.remove(); return; }
    const myId = getDeviceId();
    const peers = Object.values(cachedDevices).filter((d) => d.deviceId !== myId && !d.paused);
    if (!peers.length) {
      showSyncToast('No device is synced. Link another device to send.', () => openPixKitSyncDevicesPage());
      return;
    }
    if (peers.length === 1) {
      sendHandoff(peers[0].deviceId);
      return;
    }
    const pop = document.createElement('div');
    pop.id = 'pixkit-handoff-popover';
    pop.style.cssText =
      'position:fixed;z-index:9999;background:var(--white);border:1px solid var(--line-strong);border-radius:14px;box-shadow:var(--shadow-float);padding:8px;min-width:210px;display:flex;flex-direction:column;gap:4px;';
    const rect = btn.getBoundingClientRect();
    pop.style.top = `${rect.bottom + 8}px`;
    pop.style.right = `${Math.max(12, window.innerWidth - rect.right)}px`;
    pop.innerHTML = peers
      .map(
        (p) =>
          `<button type="button" class="mobile-dropdown-item" data-ho-id="${escapeHtml(p.deviceId)}">${escapeHtml(p.deviceLabel || p.platform)}</button>`
      )
      .join('');
    document.body.appendChild(pop);
    pop.addEventListener('click', (e) => {
      const target = e.target.closest('[data-ho-id]');
      if (target) sendHandoff(target.getAttribute('data-ho-id'));
      pop.remove();
    });
    setTimeout(() => {
      const off = (ev) => {
        if (!pop.contains(ev.target) && ev.target !== btn) {
          pop.remove();
          document.removeEventListener('click', off);
        }
      };
      document.addEventListener('click', off);
    }, 0);
  }

  // Workspace Preferences & Presets Sync (Per-field LWW/CRDT PATCH so 2-way edits never clobber each other)
  async function pushWorkspacePrefs(prefsObj) {
    if (!isSyncEnabled() || localDevicePaused || applyingRemote || !isFeatureEnabled('syncTheme')) return;
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;
    const ts = Date.now();
    const myId = getDeviceId();
    const patch = {};
    if (prefsObj.theme) {
      patch.theme = { value: prefsObj.theme, ts, src: myId };
      lastAppliedFieldKey.theme = `${myId}_${ts}`;
    }
    if (typeof prefsObj.dynamicTheme === 'boolean') {
      patch.dynamicTheme = { value: prefsObj.dynamicTheme, ts, src: myId };
      lastAppliedFieldKey.dynamicTheme = `${myId}_${ts}`;
    }
    if (prefsObj.dynamicMode) {
      patch.dynamicMode = { value: prefsObj.dynamicMode, ts, src: myId };
      lastAppliedFieldKey.dynamicMode = `${myId}_${ts}`;
    }
    if (Array.isArray(prefsObj.dynamicC1) && prefsObj.dynamicC1.length === 3 &&
        Array.isArray(prefsObj.dynamicC2) && prefsObj.dynamicC2.length === 3) {
      patch.dynamicColors = { c1: prefsObj.dynamicC1, c2: prefsObj.dynamicC2, ts, src: myId };
      lastAppliedFieldKey.dynamicColors = `${myId}_${ts}`;
    }
    if (prefsObj.lang) {
      patch.lang = { value: prefsObj.lang, ts, src: myId };
      lastAppliedFieldKey.lang = `${myId}_${ts}`;
    }
    if (Object.keys(patch).length === 0) return;
    try {
      await fetch(`${RTDB_BASE}/${syncId}/prefs/fields.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
    } catch (_) {}
  }

  async function pullWorkspacePrefs(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused || !isFeatureEnabled('syncTheme')) return;
    try {
      const r = await fetch(`${RTDB_BASE}/${syncId}/prefs/fields.json`, { cache: 'no-store' });
      const fields = await r.json();
      if (!fields || typeof fields !== 'object') return;
      const myId = getDeviceId();
      const shouldApply = (name, entry) => {
        if (!entry || !entry.src || entry.src === myId) return false;
        const k = `${entry.src}_${entry.ts || 0}`;
        if (lastAppliedFieldKey[name] === k) return false;
        lastAppliedFieldKey[name] = k;
        return true;
      };
      applyingRemote = true;
      try {
        if (shouldApply('theme', fields.theme) && fields.theme.value && typeof window.setAppTheme === 'function') {
          const cur = (document.documentElement.getAttribute('data-theme') === 'dark' || document.documentElement.classList.contains('dark')) ? 'dark' : 'light';
          if (cur !== fields.theme.value) window.setAppTheme(fields.theme.value);
        }
        if (shouldApply('dynamicTheme', fields.dynamicTheme) && typeof fields.dynamicTheme.value === 'boolean' && typeof window.setDynamicThemeEnabled === 'function') {
          window.setDynamicThemeEnabled(fields.dynamicTheme.value);
        }
        const applyMode = shouldApply('dynamicMode', fields.dynamicMode) ? fields.dynamicMode.value : null;
        const applyCols = shouldApply('dynamicColors', fields.dynamicColors) ? fields.dynamicColors : null;
        if (typeof window.applyRemoteDynamicColors === 'function' && (applyMode || applyCols)) {
          window.applyRemoteDynamicColors(applyCols?.c1, applyCols?.c2, applyMode);
        }
      } finally {
        applyingRemote = false;
      }
    } catch (_) {}
  }

  async function savePreset(name, toolId, settings) {
    if (!name || !toolId) return;
    const id = `pre_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    const entry = { id, name, toolId, settings: settings || {}, updatedAt: Date.now() };
    cachedPresets[id] = entry;
    try { localStorage.setItem(SYNC_PRESETS_KEY, JSON.stringify(cachedPresets)); } catch (_) {}
    if (!isSyncEnabled() || localDevicePaused || !isFeatureEnabled('syncPresets')) return;
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;
    await fetch(`${RTDB_BASE}/${syncId}/presets/${encodeURIComponent(id)}.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    }).catch(() => {});
  }

  async function pullPresets(syncId) {
    if (!syncId || !isSyncEnabled() || !isFeatureEnabled('syncPresets')) return;
    try {
      const r = await fetch(`${RTDB_BASE}/${syncId}/presets.json`, { cache: 'no-store' });
      const data = await r.json();
      if (data && typeof data === 'object') {
        cachedPresets = data;
        localStorage.setItem(SYNC_PRESETS_KEY, JSON.stringify(cachedPresets));
      }
    } catch (_) {}
  }

  async function saveReceivedBlobLocally(meta, blob) {
    if (!meta || !meta.id || !meta.name) return false;
    if (getSeenIds().has(meta.id)) return false;
    markSeenId(meta.id);

    applyingRemote = true;
    try {
      const isBatch = Boolean(meta.isBatch || meta.category === 'batch' || meta.mimeType === 'application/zip');
      let thumbUrl = (Array.isArray(meta.previews) && meta.previews[0]) ? meta.previews[0] : (meta.previewUrl || null);
      let sourceFiles = Array.isArray(meta.sourceFiles) ? meta.sourceFiles : null;
      if (!thumbUrl && !isBatch) {
        thumbUrl = await makeThumbDataUrl(blob);
      } else if (isBatch && !thumbUrl && window.JSZip) {
        try {
          const zip = await window.JSZip.loadAsync(blob);
          const firstKey = Object.keys(zip.files).find((k) => !zip.files[k].dir && /\.(jpe?g|png|webp|avif)$/i.test(k));
          if (firstKey) {
            const fb = await zip.files[firstKey].async('blob');
            thumbUrl = await makeThumbDataUrl(fb);
          }
        } catch (_) {}
      }
      let recents = JSON.parse(localStorage.getItem('pixkit_recent_files') || '[]');
      recents = recents.filter((f) => f.name !== meta.name);
      recents.unshift({
        name: meta.name,
        size: blob.size || meta.size || 0,
        type: meta.mimeType || blob.type || (isBatch ? 'application/zip' : 'image/png'),
        width: meta.width || 0,
        height: meta.height || 0,
        previewUrl: thumbUrl,
        category: meta.category || (isBatch ? 'batch' : 'edit'),
        originTool: meta.originTool || 'Synced',
        operation: meta.operation || `Synced from ${meta.deviceLabel || 'another device'}`,
        sourceFiles: sourceFiles,
        syncedFrom: meta.deviceLabel || 'Linked Device',
        timestamp: meta.timestamp || Date.now(),
      });
      if (recents.length > 24) recents = recents.slice(0, 24);
      localStorage.setItem('pixkit_recent_files', JSON.stringify(recents));

      if (typeof PixKitStorage !== 'undefined' && typeof PixKitStorage.saveRecentFile === 'function') {
        await PixKitStorage.saveRecentFile(meta.name, {
          filename: meta.name,
          fileType: meta.mimeType || blob.type || (isBatch ? 'application/zip' : 'image/png'),
          fileSize: blob.size || meta.size || 0,
          activeBlob: blob,
          width: meta.width || 0,
          height: meta.height || 0,
          category: meta.category || (isBatch ? 'batch' : 'edit'),
          originTool: meta.originTool || 'Synced',
          operation: meta.operation || `Synced from ${meta.deviceLabel || 'another device'}`,
          sourceFiles: sourceFiles,
          savedAt: meta.timestamp || Date.now(),
        });
      }
      if (typeof window.renderRecentFilesPage === 'function') {
        window.renderRecentFilesPage();
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      applyingRemote = false;
    }
  }

  async function pushRecentItem(opts) {
    if (!isSyncEnabled() || localDevicePaused || applyingRemote || !isFeatureEnabled('syncImages')) return;
    if (!opts || !opts.name || opts.category === 'pdf') return;
    const blob = opts.blob;
    const isBatch = opts.category === 'batch' || (blob && blob.type === 'application/zip');
    if (!blob || (!blob.type?.startsWith('image/') && !isBatch)) return;
    if (blob.size > 20 * 1024 * 1024) return; // Keep safely under 25 MB KV relay limit

    const code = getSyncCode();
    const syncId = await deriveSyncId(code);
    if (!syncId) return;

    await pullDevices(syncId);
    const myId = getDeviceId();
    const neededBy = {};
    for (const [devId, dev] of Object.entries(cachedDevices)) {
      if (devId !== myId && !dev.removed) neededBy[devId] = true;
    }
    if (Object.keys(neededBy).length === 0) return;

    const ts = opts.timestamp || Date.now();
    const imageId = `img_${ts}_${Math.random().toString(36).slice(2, 7)}`;
    markSeenId(imageId);

    const srcList = Array.isArray(opts.sourceFiles)
      ? opts.sourceFiles.map((s) => ({
          name: s.name || 'image',
          size: s.size || 0,
          type: s.type || 'image/png',
          thumbUrl: s.thumbUrl || null,
        }))
      : null;
    const previews = srcList
      ? srcList.map((s) => s.thumbUrl).filter(Boolean).slice(0, 4)
      : (opts.previewUrl ? [opts.previewUrl] : []);

    const meta = {
      id: imageId,
      name: opts.name,
      category: opts.category || (isBatch ? 'batch' : 'edit'),
      originTool: opts.originTool || 'Edit',
      operation: opts.operation || '',
      width: opts.width || 0,
      height: opts.height || 0,
      size: blob.size || 0,
      mimeType: blob.type || (isBatch ? 'application/zip' : 'image/png'),
      isBatch,
      count: srcList ? srcList.length : (isBatch ? 1 : 0),
      previews,
      sourceFiles: srcList,
      timestamp: ts,
      deviceLabel: getDeviceLabel(),
    };

    try {
      const encrypted = await encryptPayload(code, meta, blob);
      const relayBase = getRelayBase();
      const up = await fetch(`${relayBase}/relay/${encodeURIComponent(syncId)}/${encodeURIComponent(imageId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: encrypted,
      });
      if (!up.ok) return;

      const ticket = { id: imageId, ts, neededBy };
      await fetch(`${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(imageId)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ticket),
      });
      cachedTickets[imageId] = ticket;
    } catch (_) {}
  }

  async function setDevicePaused(targetDeviceId, paused) {
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId || !targetDeviceId) return;
    try {
      await fetch(`${RTDB_BASE}/${syncId}/devices/${encodeURIComponent(targetDeviceId)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: Boolean(paused), lastSeen: Date.now() }),
      });
      if (targetDeviceId === getDeviceId()) {
        localDevicePaused = Boolean(paused);
        if (!paused) processIncomingTickets(syncId);
      }
      if (cachedDevices[targetDeviceId]) cachedDevices[targetDeviceId].paused = Boolean(paused);
      updateSettingsCardUI();
      renderSyncDevicesList();
    } catch (_) {}
  }

  async function removeDevice(targetDeviceId) {
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId || !targetDeviceId) return;
    try {
      await fetch(`${RTDB_BASE}/${syncId}/devices/${encodeURIComponent(targetDeviceId)}.json`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ removed: true, paused: true, online: false, lastSeen: Date.now() }),
      });
      delete cachedDevices[targetDeviceId];
      if (targetDeviceId === getDeviceId()) {
        handleSelfRemoved();
      } else {
        await expireCompletedTickets(syncId);
        renderSyncDevicesList();
        showSyncToast('Device removed from sync');
      }
    } catch (_) {}
  }

  async function pullNow() {
    if (!isSyncEnabled()) return;
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;
    await pullDevices(syncId);
    await processIncomingTickets(syncId);
    await checkIncomingHandoff(syncId);
    await pullWorkspacePrefs(syncId);
    await pullPresets(syncId);
  }

  function stopRealtime() {
    if (rootSse) { try { rootSse.close(); } catch (_) {} rootSse = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  async function startRealtime() {
    stopRealtime();
    updateSettingsCardUI();
    if (!isSyncEnabled()) return;

    try {
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission().catch(() => {});
      }
    } catch (_) {}

    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;

    await pullDevices(syncId);
    if (!isSyncEnabled()) return;
    await registerCurrentDevice(syncId, true);
    await processIncomingTickets(syncId);
    await checkIncomingHandoff(syncId);
    await pullWorkspacePrefs(syncId);
    await pullPresets(syncId);

    if (typeof EventSource === 'function') {
      try {
        rootSse = new EventSource(`${RTDB_BASE}/${syncId}.json`);
        const onSse = (ev) => {
          try {
            const parsed = JSON.parse(ev.data || '{}');
            const p = String(parsed.path || '/');
            if (p === '/') {
              pullDevices(syncId);
              processIncomingTickets(syncId);
              checkIncomingHandoff(syncId);
              pullWorkspacePrefs(syncId);
              pullPresets(syncId);
            } else if (p.startsWith('/devices')) {
              pullDevices(syncId);
            } else if (p.startsWith('/tickets')) {
              processIncomingTickets(syncId);
            } else if (p.startsWith('/handoff')) {
              checkIncomingHandoff(syncId);
            } else if (p.startsWith('/prefs')) {
              pullWorkspacePrefs(syncId);
            } else if (p.startsWith('/presets')) {
              pullPresets(syncId);
            }
          } catch (_) {
            pullNow();
          }
        };
        rootSse.addEventListener('put', onSse);
        rootSse.addEventListener('patch', onSse);
      } catch (_) {}
    }

    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && (!rootSse || rootSse.readyState !== 1)) {
        pullNow();
      }
    }, 30000);
  }

  window.addEventListener('pagehide', () => {
    if (!isSyncEnabled()) return;
    deriveSyncId(getSyncCode()).then((syncId) => {
      if (syncId) registerCurrentDevice(syncId, false);
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (!isSyncEnabled()) return;
    deriveSyncId(getSyncCode()).then((syncId) => {
      if (!syncId) return;
      if (document.visibilityState === 'visible') {
        registerCurrentDevice(syncId, true);
        pullNow();
      }
    });
  });

  function setSyncEnabled(enabled) {
    try {
      localStorage.setItem(SYNC_ENABLED_KEY, enabled ? '1' : '0');
    } catch (_) {}
    if (enabled) {
      localDevicePaused = false;
      getSyncCode();
      startRealtime();
    } else {
      deriveSyncId(getSyncCode()).then((syncId) => {
        if (syncId) registerCurrentDevice(syncId, false);
      });
      stopRealtime();
    }
    updateSettingsCardUI();
    renderSyncDevicesPage();
  }

  function injectToolHandoffButtons() {
    const showHandoff = isSyncEnabled() && isFeatureEnabled('syncHandoff');
    const handoffIcon =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:4px;flex-shrink:0;"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';

    document.querySelectorAll('section[id^="tool-"] .stage-topbar-tools').forEach((bar) => {
      if (bar.id && bar.id.startsWith('pdf-')) return;
      if (bar.querySelector('.pixkit-stage-handoff-btn')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stage-tool-btn pixkit-stage-handoff-btn';
      btn.title = 'Continue editing on another linked device';
      btn.innerHTML = `${handoffIcon}<span>Send to Device</span>`;
      btn.style.display = showHandoff ? 'inline-flex' : 'none';
      btn.style.alignItems = 'center';
      btn.addEventListener('click', () => openHandoffMenu(btn));
      bar.insertBefore(btn, bar.firstChild);
    });

    document.querySelectorAll('section[id^="tool-"] .batch-hud-right').forEach((bar) => {
      const sec = bar.closest('section[id^="tool-"]');
      if (sec && sec.id && sec.id.includes('pdf')) return;
      if (bar.querySelector('.pixkit-stage-handoff-btn')) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'batch-glass-btn pixkit-stage-handoff-btn';
      btn.title = 'Continue editing on another linked device';
      btn.innerHTML = `${handoffIcon}<span>Send to Device</span>`;
      btn.style.display = showHandoff ? 'inline-flex' : 'none';
      btn.style.alignItems = 'center';
      btn.addEventListener('click', () => openHandoffMenu(btn));
      bar.insertBefore(btn, bar.firstChild);
    });
  }

  function updateSettingsCardUI() {
    injectToolHandoffButtons();
    const toggle = document.getElementById('settings-sync-toggle');
    const badge = document.getElementById('settings-sync-status-badge');
    const codeLabel = document.getElementById('settings-sync-code-text');
    const enabled = isSyncEnabled();
    const showHandoff = enabled && isFeatureEnabled('syncHandoff');
    const count = Object.keys(cachedDevices).length;
    if (toggle) toggle.checked = enabled;
    document.querySelectorAll('.pixkit-stage-handoff-btn').forEach((btn) => {
      btn.style.display = showHandoff ? 'inline-flex' : 'none';
    });
    if (badge) {
      badge.textContent = !enabled ? 'Off' : localDevicePaused ? 'Paused' : 'Live';
      badge.style.background = !enabled
        ? 'var(--soft)'
        : localDevicePaused
          ? 'rgba(245,158,11,0.15)'
          : 'rgba(16,185,129,0.14)';
      badge.style.color = !enabled ? 'var(--muted)' : localDevicePaused ? '#D97706' : '#059669';
    }
    if (codeLabel) {
      codeLabel.textContent = enabled
        ? `${count || 1} connected device(s) · Code: ${getSyncCode()}`
        : 'Link Android, Web & Desktop once to sync recent images in real time';
    }
  }

  function renderSyncDevicesList() {
    const listEl = document.getElementById('sync-devices-list');
    const subEl = document.getElementById('sync-devices-count-sub');
    if (!listEl) return;

    const enabled = isSyncEnabled();
    const myDevId = getDeviceId();
    const devices = Object.values(cachedDevices).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));

    if (subEl) {
      subEl.textContent = enabled
        ? `${devices.length} device(s) linked to ${getSyncCode()}`
        : 'Turn on syncing above to connect and manage devices';
    }

    if (!enabled) {
      listEl.innerHTML =
        '<div style="padding:28px 16px;text-align:center;color:var(--muted);border:1px dashed var(--line-strong);border-radius:14px;font-size:13.5px;">Syncing is currently turned off. Turn on syncing at the top or link a code to see connected devices.</div>';
      return;
    }

    if (!devices.length) {
      listEl.innerHTML =
        '<div style="padding:28px 16px;text-align:center;color:var(--muted);border:1px dashed var(--line-strong);border-radius:14px;font-size:13.5px;">No devices registered yet. Click Refresh or open PixKit on another device with this code.</div>';
      return;
    }

    listEl.innerHTML = devices
      .map((d) => {
        const isMe = d.deviceId === myDevId;
        const paused = Boolean(d.paused);
        const online = d.online !== false;
        const dotColor = paused ? '#F59E0B' : online ? '#10B981' : '#9CA3AF';
        const statusText = paused ? 'Paused (staying connected)' : online ? 'Online' : 'Offline';
        const platBadge =
          d.platform === 'android' ? 'Android' : d.platform === 'desktop' ? 'Desktop' : 'Web';

        return `
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border:1px solid var(--line);border-radius:14px;background:var(--stage);">
            <div style="display:flex;flex-direction:column;gap:4px;min-width:220px;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span style="width:8px;height:8px;border-radius:9999px;background:${dotColor};display:inline-block;"></span>
                <strong style="font-size:14px;color:var(--ink);">${escapeHtml(d.deviceLabel || 'PixKit Device')}</strong>
                <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:9999px;background:var(--soft);border:1px solid var(--line);color:var(--muted);">${platBadge}</span>
                ${isMe ? '<span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:9999px;background:var(--lime);color:#161A08;">This device</span>' : ''}
              </div>
              <div style="font-size:12px;color:var(--muted);">
                ${escapeHtml(d.os || '')} ${d.appVersion ? '· ' + escapeHtml(d.appVersion) : ''} · ${statusText} · ${formatTimeAgo(d.lastSeen)}
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <button type="button" class="settings-action-btn" data-sync-action="pause" data-device-id="${escapeHtml(d.deviceId)}" data-paused="${paused ? '1' : '0'}">
                ${paused ? 'Resume Sync' : 'Stop Syncing'}
              </button>
              ${isMe ? '' : `<button type="button" class="settings-action-btn" style="color:#dc2626;border-color:rgba(220,38,38,0.28);" data-sync-action="remove" data-device-id="${escapeHtml(d.deviceId)}">Remove</button>`}
            </div>
          </div>
        `;
      })
      .join('');
  }

  function wireSyncDevicesPage() {
    if (pageWired) return;
    const view = document.getElementById('sync-devices-view');
    if (!view) return;
    pageWired = true;

    const statusMsg = document.getElementById('sync-page-status-msg');
    const copyCode = async () => {
      const code = getSyncCode();
      try {
        await navigator.clipboard.writeText(code);
        if (statusMsg) statusMsg.textContent = `Copied ${code} to clipboard.`;
      } catch (_) {}
    };
    document.getElementById('sync-page-copy-btn')?.addEventListener('click', copyCode);
    document.getElementById('sync-page-paired-copy-btn')?.addEventListener('click', copyCode);

    document.getElementById('sync-page-regen-btn')?.addEventListener('click', () => {
      const next = generateSyncCode();
      localStorage.setItem(SYNC_CODE_KEY, next);
      localStorage.setItem(SYNC_PAIRED_KEY, '0');
      cachedDevices = {};
      cachedTickets = {};
      if (isSyncEnabled()) startRealtime();
      renderSyncDevicesPage();
      if (statusMsg) statusMsg.textContent = `Generated new Sync Code: ${next}`;
    });

    document.getElementById('sync-page-join-btn')?.addEventListener('click', () => {
      const input = document.getElementById('sync-page-join-input');
      const code = normalizeSyncCode(input?.value || '');
      if (code.length < 8) {
        if (statusMsg) statusMsg.textContent = 'Enter a valid Sync Code (e.g. PIX-XXXX-XXXX).';
        return;
      }
      localStorage.setItem(SYNC_CODE_KEY, code);
      localStorage.setItem(SYNC_PAIRED_KEY, '1');
      if (input) input.value = '';
      cachedDevices = {};
      cachedTickets = {};
      setSyncEnabled(true);
      if (statusMsg) statusMsg.textContent = `Linked to ${code}. Syncing devices in real time.`;
    });

    document.getElementById('sync-page-exit-btn')?.addEventListener('click', async () => {
      const oldCode = getSyncCode();
      const myId = getDeviceId();
      try {
        const oldSyncId = await deriveSyncId(oldCode);
        if (oldSyncId) {
          await fetch(`${RTDB_BASE}/${oldSyncId}/devices/${encodeURIComponent(myId)}.json`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ removed: true, paused: true, online: false, lastSeen: Date.now() }),
          }).catch(() => {});
        }
      } catch (_) {}
      const next = generateSyncCode();
      localStorage.setItem(SYNC_CODE_KEY, next);
      localStorage.setItem(SYNC_PAIRED_KEY, '0');
      cachedDevices = {};
      cachedTickets = {};
      if (isSyncEnabled()) startRealtime();
      renderSyncDevicesPage();
      if (statusMsg) statusMsg.textContent = `Exited sync group. Your new code is ${next}.`;
    });

    document.getElementById('sync-page-refresh-btn')?.addEventListener('click', async () => {
      await pullNow();
      renderSyncDevicesPage();
      if (statusMsg) statusMsg.textContent = 'Refreshed connected devices.';
    });

    document.getElementById('sync-devices-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sync-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-sync-action');
      const devId = btn.getAttribute('data-device-id');
      if (action === 'pause') {
        const currentlyPaused = btn.getAttribute('data-paused') === '1';
        setDevicePaused(devId, !currentlyPaused);
      } else if (action === 'remove') {
        removeDevice(devId);
      }
    });

    const showSubpage = (showFeatures) => {
      const mainGrid = document.getElementById('sync-main-grid');
      const subpage = document.getElementById('sync-features-subpage');
      if (!mainGrid || !subpage) return;
      if (showFeatures) {
        const flags = getFeatureFlags();
        document.querySelectorAll('.sync-feature-toggle').forEach((el) => {
          const k = el.getAttribute('data-feature');
          if (k) el.checked = flags[k] !== false;
        });
        mainGrid.style.opacity = '0';
        mainGrid.style.transform = 'translateX(-12px)';
        setTimeout(() => {
          mainGrid.style.display = 'none';
          subpage.style.display = 'flex';
          requestAnimationFrame(() => {
            subpage.style.opacity = '1';
            subpage.style.transform = 'translateX(0)';
          });
        }, 160);
      } else {
        subpage.style.opacity = '0';
        subpage.style.transform = 'translateX(16px)';
        setTimeout(() => {
          subpage.style.display = 'none';
          mainGrid.style.display = '';
          requestAnimationFrame(() => {
            mainGrid.style.opacity = '1';
            mainGrid.style.transform = 'translateX(0)';
          });
        }, 160);
      }
    };

    document.getElementById('sync-open-features-card')?.addEventListener('click', () => showSubpage(true));
    document.getElementById('sync-features-back-btn')?.addEventListener('click', () => showSubpage(false));
    document.querySelectorAll('.sync-feature-toggle').forEach((el) => {
      el.addEventListener('change', () => {
        const k = el.getAttribute('data-feature');
        if (k) setFeatureEnabled(k, el.checked);
      });
    });
  }

  function renderSyncDevicesPage() {
    wireSyncDevicesPage();
    const mainGrid = document.getElementById('sync-main-grid');
    const subpage = document.getElementById('sync-features-subpage');
    if (mainGrid) {
      mainGrid.style.display = '';
      mainGrid.style.opacity = '1';
      mainGrid.style.transform = 'translateX(0)';
    }
    if (subpage) {
      subpage.style.display = 'none';
      subpage.style.opacity = '0';
    }
    const enabled = isSyncEnabled();
    const code = getSyncCode();
    const isPaired = enabled && (localStorage.getItem(SYNC_PAIRED_KEY) === '1' || Object.keys(cachedDevices).length > 1);
    const masterToggle = document.getElementById('sync-page-master-toggle');
    const masterLabel = document.getElementById('sync-page-master-label');
    const codeEl = document.getElementById('sync-page-code-display');
    const pairedCodeEl = document.getElementById('sync-page-paired-code-display');
    const unpairedView = document.getElementById('sync-pair-unpaired-view');
    const pairedView = document.getElementById('sync-pair-paired-view');
    const pairSub = document.getElementById('sync-pair-card-sub');
    if (masterToggle) masterToggle.checked = enabled;
    if (masterLabel) masterLabel.textContent = enabled ? 'Syncing On' : 'Syncing Off';
    if (codeEl) codeEl.textContent = code;
    if (pairedCodeEl) pairedCodeEl.textContent = code;
    if (unpairedView) unpairedView.style.display = isPaired ? 'none' : 'flex';
    if (pairedView) pairedView.style.display = isPaired ? 'flex' : 'none';
    if (pairSub) {
      pairSub.textContent = isPaired
        ? 'Shared Sync Group · Exit first to join a different group'
        : 'Enter your code on another device once to connect it here';
    }
    if (isPaired) {
      drawQrCode(document.getElementById('sync-page-qr-paired-canvas'), code);
    } else {
      drawQrCode(document.getElementById('sync-page-qr-canvas'), code);
    }
    renderSyncDevicesList();
  }

  window.openPixKitSyncDevicesPage = function () {
    renderSyncDevicesPage();
    if (typeof window.showView === 'function') {
      window.showView('sync-devices');
    }
    if (isSyncEnabled()) pullNow();
  };

  window.setPixKitSyncEnabled = setSyncEnabled;
  window.PixKitSync = {
    pushRecentItem,
    pullNow,
    startRealtime,
    stopRealtime,
    isSyncEnabled,
    getSyncCode,
    sendHandoff,
    openHandoffMenu,
    pushWorkspacePrefs,
    savePreset,
    getPresets: () => Object.values(cachedPresets),
    openDevicesPage: window.openPixKitSyncDevicesPage,
  };

  const onBoot = () => {
    injectToolHandoffButtons();
    updateSettingsCardUI();
    renderSyncDevicesPage();
    if (isSyncEnabled()) startRealtime();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onBoot);
  } else {
    onBoot();
  }
})();
