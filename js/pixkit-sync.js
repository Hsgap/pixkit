(() => {
  'use strict';

  const RTDB_BASE =
    'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/device_sync';
  const SYNC_ENABLED_KEY = 'pixkit_sync_enabled_v1';
  const SYNC_CODE_KEY = 'pixkit_sync_code_v1';
  const SYNC_DEVICE_ID_KEY = 'pixkit_sync_device_id_v1';
  const SYNC_SEEN_KEY = 'pixkit_sync_seen_v1';
  const MAX_REMOTE_ITEMS = 10;
  const MAX_SYNC_DATAURL_CHARS = 1400000;

  let sseSource = null;
  let devicesSse = null;
  let pollTimer = null;
  let applyingRemote = false;
  let localDevicePaused = false;
  let cachedDevices = {};
  let pageWired = false;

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
    if (window.crypto?.subtle) {
      const buf = new TextEncoder().encode(`pixkit-sync:${clean}`);
      const hash = await window.crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(hash))
        .slice(0, 16)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    let h = 2166136261;
    for (let i = 0; i < clean.length; i++) {
      h ^= clean.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'sync_' + (h >>> 0).toString(16);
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
      if (list.length > 60) list.length = 60;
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

  function blobToCompressedDataUrls(blob) {
    return new Promise((resolve, reject) => {
      if (!blob || !blob.type?.startsWith('image/')) {
        reject(new Error('Only image files are synced'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const w = img.naturalWidth || img.width || 1;
        const h = img.naturalHeight || img.height || 1;

        const thumbScale = Math.min(1, 240 / Math.max(w, h));
        const tc = document.createElement('canvas');
        tc.width = Math.max(1, Math.round(w * thumbScale));
        tc.height = Math.max(1, Math.round(h * thumbScale));
        tc.getContext('2d').drawImage(img, 0, 0, tc.width, tc.height);
        const thumbDataUrl = tc.toDataURL('image/jpeg', 0.72);

        const maxDim = Math.max(w, h) > 2048 ? 2048 : Math.max(w, h);
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const fc = document.createElement('canvas');
        fc.width = Math.max(1, Math.round(w * scale));
        fc.height = Math.max(1, Math.round(h * scale));
        fc.getContext('2d').drawImage(img, 0, 0, fc.width, fc.height);

        let fileDataUrl = fc.toDataURL('image/webp', 0.86);
        let mimeType = 'image/webp';
        if (!fileDataUrl.startsWith('data:image/webp') || fileDataUrl.length > MAX_SYNC_DATAURL_CHARS) {
          fileDataUrl = fc.toDataURL('image/jpeg', 0.84);
          mimeType = 'image/jpeg';
        }
        if (fileDataUrl.length > MAX_SYNC_DATAURL_CHARS) {
          fileDataUrl = fc.toDataURL('image/jpeg', 0.68);
        }
        resolve({
          thumbDataUrl,
          fileDataUrl,
          mimeType,
          width: fc.width,
          height: fc.height,
        });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not decode image for sync'));
      };
      img.src = url;
    });
  }

  async function dataUrlToBlob(dataUrl) {
    const res = await fetch(dataUrl);
    return await res.blob();
  }

  function showSyncToast(msg) {
    try {
      let toast = document.getElementById('pixkit-sync-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'pixkit-sync-toast';
        toast.style.cssText =
          'position:fixed;bottom:22px;right:22px;z-index:9999;background:var(--ink,#161A08);color:var(--white,#fff);padding:10px 16px;border-radius:9999px;font-size:12.5px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,0.22);opacity:0;transform:translateY(8px);transition:opacity .22s,transform .22s;pointer-events:none;';
        document.body.appendChild(toast);
      }
      toast.textContent = msg;
      requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
      });
      clearTimeout(toast._t);
      toast._t = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(8px)';
      }, 3200);
    } catch (_) {}
  }

  async function registerCurrentDevice(syncId) {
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
        if (typeof fn === 'function') appVer = 'Desktop v' + (await fn());
        else appVer = 'Desktop Studio';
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
      lastSeen: Date.now(),
    };
    try {
      await fetch(`${RTDB_BASE}/${syncId}/devices/${encodeURIComponent(devId)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      cachedDevices[devId] = payload;
      renderSyncDevicesList();
    } catch (_) {}
  }

  function handleSelfRemoved() {
    localDevicePaused = false;
    cachedDevices = {};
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
        if (!v.removed) {
          clean[k] = v;
        }
      }
    }
    cachedDevices = clean;
    if (clean[devId]) {
      localDevicePaused = Boolean(clean[devId].paused);
    }
    updateSettingsCardUI();
    renderSyncDevicesList();
  }

  async function pullDevices(syncId) {
    if (!syncId) return;
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/devices.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      processDevicesSnapshot(data || {});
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
      }
      if (cachedDevices[targetDeviceId]) {
        cachedDevices[targetDeviceId].paused = Boolean(paused);
      }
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
        body: JSON.stringify({ removed: true, paused: true, lastSeen: Date.now() }),
      });
      delete cachedDevices[targetDeviceId];
      if (targetDeviceId === getDeviceId()) {
        handleSelfRemoved();
      } else {
        renderSyncDevicesList();
        showSyncToast('Device removed from sync');
      }
    } catch (_) {}
  }

  async function importRemoteItem(item) {
    if (!item || !item.id || !item.name || !item.fileDataUrl) return false;
    const myDevId = getDeviceId();
    if (item.sourceDeviceId === myDevId) return false;
    const seen = getSeenIds();
    if (seen.has(item.id)) return false;

    markSeenId(item.id);
    try {
      const blob = await dataUrlToBlob(item.fileDataUrl);
      let recents = JSON.parse(localStorage.getItem('pixkit_recent_files') || '[]');
      recents = recents.filter((f) => f.name !== item.name);
      recents.unshift({
        name: item.name,
        size: blob.size || item.size || 0,
        type: item.type || blob.type || 'image/webp',
        width: item.width || 0,
        height: item.height || 0,
        previewUrl: item.thumbDataUrl || null,
        category: item.category || 'edit',
        originTool: item.originTool || 'Synced',
        operation: item.operation || `Synced from ${item.deviceLabel || 'another device'}`,
        syncedFrom: item.deviceLabel || 'Linked Device',
        timestamp: item.timestamp || Date.now(),
      });
      if (recents.length > 24) recents = recents.slice(0, 24);
      localStorage.setItem('pixkit_recent_files', JSON.stringify(recents));

      if (typeof PixKitStorage !== 'undefined' && typeof PixKitStorage.saveRecentFile === 'function') {
        await PixKitStorage.saveRecentFile(item.name, {
          filename: item.name,
          fileType: item.type || blob.type || 'image/webp',
          fileSize: blob.size || item.size || 0,
          activeBlob: blob,
          width: item.width || 0,
          height: item.height || 0,
          category: item.category || 'edit',
          originTool: item.originTool || 'Synced',
          operation: item.operation || `Synced from ${item.deviceLabel || 'another device'}`,
          savedAt: item.timestamp || Date.now(),
        });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function applyRemoteMap(mapObj) {
    if (!mapObj || typeof mapObj !== 'object' || applyingRemote) return;
    if (localDevicePaused) return;
    applyingRemote = true;
    let importedCount = 0;
    let lastDevice = '';
    try {
      const items = Object.values(mapObj)
        .filter((x) => x && typeof x === 'object' && x.id)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      for (const item of items) {
        const ok = await importRemoteItem(item);
        if (ok) {
          importedCount++;
          lastDevice = item.deviceLabel || 'Linked Device';
        }
      }
      if (importedCount > 0) {
        if (typeof window.renderRecentFilesPage === 'function') {
          window.renderRecentFilesPage();
        }
        showSyncToast(`Synced ${importedCount} recent file${importedCount > 1 ? 's' : ''} from ${lastDevice}`);
      }
    } finally {
      applyingRemote = false;
    }
  }

  async function pullNow() {
    if (!isSyncEnabled()) return;
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;
    await pullDevices(syncId);
    if (localDevicePaused || !isSyncEnabled()) return;
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/recent.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && typeof data === 'object') {
        await applyRemoteMap(data);
      }
    } catch (_) {}
  }

  async function pruneRemote(syncId) {
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/recent.json?shallow=true`, { cache: 'no-store' });
      if (!res.ok) return;
      const keys = Object.keys((await res.json()) || {}).sort();
      if (keys.length > MAX_REMOTE_ITEMS) {
        const toDelete = keys.slice(0, keys.length - MAX_REMOTE_ITEMS);
        await Promise.allSettled(
          toDelete.map((k) =>
            fetch(`${RTDB_BASE}/${syncId}/recent/${encodeURIComponent(k)}.json`, { method: 'DELETE' })
          )
        );
      }
    } catch (_) {}
  }

  async function pushRecentItem(opts) {
    if (!isSyncEnabled() || localDevicePaused || applyingRemote) return;
    if (!opts || !opts.name || opts.category === 'pdf') return;
    const blob = opts.blob;
    if (!blob || !blob.type?.startsWith('image/')) return;

    const code = getSyncCode();
    const syncId = await deriveSyncId(code);
    if (!syncId) return;

    try {
      const compressed = await blobToCompressedDataUrls(blob);
      const ts = opts.timestamp || Date.now();
      const itemId = `sync_${ts}_${Math.random().toString(36).slice(2, 7)}`;
      const key = `${ts}_${itemId}`;
      markSeenId(itemId);

      const payload = {
        id: itemId,
        name: opts.name,
        category: opts.category || 'edit',
        originTool: opts.originTool || 'Edit',
        operation: opts.operation || '',
        width: opts.width || compressed.width,
        height: opts.height || compressed.height,
        size: blob.size || 0,
        type: compressed.mimeType,
        timestamp: ts,
        sourceDeviceId: getDeviceId(),
        deviceLabel: getDeviceLabel(),
        platform: isDesktopRuntime() ? 'desktop' : 'web',
        thumbDataUrl: compressed.thumbDataUrl,
        fileDataUrl: compressed.fileDataUrl,
      };

      const res = await fetch(`${RTDB_BASE}/${syncId}/recent/${encodeURIComponent(key)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        pruneRemote(syncId);
      }
    } catch (_) {}
  }

  function stopRealtime() {
    if (sseSource) {
      try { sseSource.close(); } catch (_) {}
      sseSource = null;
    }
    if (devicesSse) {
      try { devicesSse.close(); } catch (_) {}
      devicesSse = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function startRealtime() {
    stopRealtime();
    updateSettingsCardUI();
    if (!isSyncEnabled()) return;

    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;

    await pullDevices(syncId);
    if (!isSyncEnabled()) return;
    await registerCurrentDevice(syncId);
    await pullNow();

    if (typeof EventSource === 'function') {
      try {
        sseSource = new EventSource(`${RTDB_BASE}/${syncId}/recent.json`);
        const handleEvent = (ev) => {
          try {
            const parsed = JSON.parse(ev.data || '{}');
            if (!parsed || parsed.data == null) return;
            if (parsed.path === '/' && typeof parsed.data === 'object') {
              applyRemoteMap(parsed.data);
            } else if (parsed.data && typeof parsed.data === 'object' && parsed.data.id) {
              applyRemoteMap({ item: parsed.data });
            }
          } catch (_) {}
        };
        sseSource.addEventListener('put', handleEvent);
        sseSource.addEventListener('patch', handleEvent);

        devicesSse = new EventSource(`${RTDB_BASE}/${syncId}/devices.json`);
        const handleDevEvent = () => {
          pullDevices(syncId);
        };
        devicesSse.addEventListener('put', handleDevEvent);
        devicesSse.addEventListener('patch', handleDevEvent);
      } catch (_) {}
    }

    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        pullNow();
      }
    }, 10000);
  }

  function setSyncEnabled(enabled) {
    try {
      localStorage.setItem(SYNC_ENABLED_KEY, enabled ? '1' : '0');
    } catch (_) {}
    if (enabled) {
      localDevicePaused = false;
      getSyncCode();
      startRealtime();
    } else {
      stopRealtime();
    }
    updateSettingsCardUI();
    renderSyncDevicesPage();
  }

  function updateSettingsCardUI() {
    const toggle = document.getElementById('settings-sync-toggle');
    const badge = document.getElementById('settings-sync-status-badge');
    const codeLabel = document.getElementById('settings-sync-code-text');
    const enabled = isSyncEnabled();
    const count = Object.keys(cachedDevices).length;
    if (toggle) toggle.checked = enabled;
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
        const dotColor = paused ? '#F59E0B' : '#10B981';
        const statusText = paused ? 'Paused (staying connected)' : 'Syncing';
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
              <button type="button" class="settings-action-btn" style="color:#dc2626;border-color:rgba(220,38,38,0.28);" data-sync-action="remove" data-device-id="${escapeHtml(d.deviceId)}">
                Remove
              </button>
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
    document.getElementById('sync-page-copy-btn')?.addEventListener('click', async () => {
      const code = getSyncCode();
      try {
        await navigator.clipboard.writeText(code);
        if (statusMsg) statusMsg.textContent = `Copied ${code} to clipboard.`;
      } catch (_) {}
    });

    document.getElementById('sync-page-regen-btn')?.addEventListener('click', () => {
      const next = generateSyncCode();
      localStorage.setItem(SYNC_CODE_KEY, next);
      cachedDevices = {};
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
      if (input) input.value = '';
      cachedDevices = {};
      setSyncEnabled(true);
      if (statusMsg) statusMsg.textContent = `Linked to ${code}. Syncing devices in real time.`;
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
  }

  function renderSyncDevicesPage() {
    wireSyncDevicesPage();
    const enabled = isSyncEnabled();
    const masterToggle = document.getElementById('sync-page-master-toggle');
    const masterLabel = document.getElementById('sync-page-master-label');
    const codeEl = document.getElementById('sync-page-code-display');
    if (masterToggle) masterToggle.checked = enabled;
    if (masterLabel) masterLabel.textContent = enabled ? 'Syncing On' : 'Syncing Off';
    if (codeEl) codeEl.textContent = getSyncCode();
    renderSyncDevicesList();
  }

  window.openPixKitSyncDevicesPage = function () {
    renderSyncDevicesPage();
    if (typeof window.showView === 'function') {
      window.showView('sync-devices');
    }
    if (isSyncEnabled()) {
      pullNow();
    }
  };

  window.setPixKitSyncEnabled = setSyncEnabled;
  window.PixKitSync = {
    pushRecentItem,
    pullNow,
    startRealtime,
    stopRealtime,
    isSyncEnabled,
    getSyncCode,
    openDevicesPage: window.openPixKitSyncDevicesPage,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      updateSettingsCardUI();
      if (isSyncEnabled()) startRealtime();
    });
  } else {
    updateSettingsCardUI();
    if (isSyncEnabled()) startRealtime();
  }
})();
