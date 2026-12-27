(() => {
  'use strict';

  const RTDB_BASE =
    'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/device_sync';
  const SYNC_ENABLED_KEY = 'pixkit_sync_enabled_v1';
  const SYNC_CODE_KEY = 'pixkit_sync_code_v1';
  const SYNC_DEVICE_ID_KEY = 'pixkit_sync_device_id_v1';
  const SYNC_SEEN_KEY = 'pixkit_sync_seen_v1';
  const SYNC_LOCAL_OWNED_KEY = 'pixkit_sync_owned_v1';
  const CHUNK_SIZE = 64 * 1024;
  const BUFFER_HIGH_WATER = 2 * 1024 * 1024;
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ];

  let devicesSse = null;
  let ticketsSse = null;
  let webrtcSse = null;
  let signalsSse = null;
  let pollTimer = null;
  let applyingRemote = false;
  let localDevicePaused = false;
  let cachedDevices = {};
  let cachedTickets = {};
  let pageWired = false;

  const activePeers = new Map();
  const warmChannels = new Map(); // peerId -> { pc, dc }
  const pendingSdpCallbacks = new Map(); // callKey -> fn
  const ownedBlobs = new Map(); // imageId -> Blob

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
      if (list.length > 80) list.length = 80;
      localStorage.setItem(SYNC_SEEN_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function readOwnedMap() {
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_LOCAL_OWNED_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }

  function recordOwnedLocal(imageId, name) {
    if (!imageId || !name) return;
    try {
      const map = readOwnedMap();
      map[imageId] = name;
      const keys = Object.keys(map);
      if (keys.length > 25) {
        keys.slice(0, keys.length - 25).forEach((k) => delete map[k]);
      }
      localStorage.setItem(SYNC_LOCAL_OWNED_KEY, JSON.stringify(map));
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

  async function resolveOwnedBlob(imageId, fallbackName) {
    if (ownedBlobs.has(imageId)) return ownedBlobs.get(imageId);
    const name = readOwnedMap()[imageId] || fallbackName;
    if (name && typeof PixKitStorage !== 'undefined' && typeof PixKitStorage.getRecentFile === 'function') {
      try {
        const rec = await PixKitStorage.getRecentFile(name);
        if (rec && rec.activeBlob) {
          ownedBlobs.set(imageId, rec.activeBlob);
          return rec.activeBlob;
        }
      } catch (_) {}
    }
    return null;
  }

  // Device Presence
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

  async function sendSyncRequestSignal(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused) return;
    const devId = getDeviceId();
    try {
      await fetch(`${RTDB_BASE}/${syncId}/signals/${encodeURIComponent(devId)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'sync_request', from: devId, ts: Date.now() }),
      });
    } catch (_) {}
  }

  function handleSelfRemoved() {
    localDevicePaused = false;
    cachedDevices = {};
    cachedTickets = {};
    try {
      localStorage.setItem(SYNC_ENABLED_KEY, '0');
      localStorage.setItem(SYNC_CODE_KEY, generateSyncCode());
      localStorage.removeItem(SYNC_LOCAL_OWNED_KEY);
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
      processDevicesSnapshot((await res.json()) || {});
    } catch (_) {}
  }

  async function pullTickets(syncId) {
    if (!syncId) return;
    try {
      const res = await fetch(`${RTDB_BASE}/${syncId}/tickets.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      cachedTickets = data && typeof data === 'object' ? data : {};
      await expireCompletedTickets(syncId);
    } catch (_) {}
  }

  async function expireCompletedTickets(syncId) {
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
      }
    }
  }

  async function markTicketDeliveredToMe(syncId, imageId) {
    const myId = getDeviceId();
    try {
      await fetch(
        `${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(imageId)}/owners/${encodeURIComponent(myId)}.json`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: 'true' }
      );
      await fetch(
        `${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(imageId)}/neededBy/${encodeURIComponent(myId)}.json`,
        { method: 'DELETE' }
      );
      if (cachedTickets[imageId]) {
        if (!cachedTickets[imageId].owners) cachedTickets[imageId].owners = {};
        cachedTickets[imageId].owners[myId] = true;
        if (cachedTickets[imageId].neededBy) delete cachedTickets[imageId].neededBy[myId];
      }
      await expireCompletedTickets(syncId);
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
        if (!paused) {
          await sendSyncRequestSignal(syncId);
          seedNeededPeers(syncId);
        }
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

  // =========================================================================
  // MESH WEBRTC P2P TRANSFER ENGINE (Any Online Owner -> Needed Peers)
  // =========================================================================

  function getCallKey(senderId, receiverId) {
    return `${senderId}__to__${receiverId}`;
  }

  async function streamEntriesOnChannel(dc, entries) {
    for (const entry of entries) {
      const t = entry.ticket;
      const buf = await entry.blob.arrayBuffer();
      dc.send(
        JSON.stringify({
          type: 'meta',
          id: entry.id,
          name: t.name,
          category: t.category,
          originTool: t.originTool,
          operation: t.operation,
          width: t.width,
          height: t.height,
          size: buf.byteLength,
          mimeType: entry.blob.type || t.mimeType || 'image/png',
          timestamp: t.timestamp,
          deviceLabel: getDeviceLabel(),
        })
      );
      for (let offset = 0; offset < buf.byteLength; offset += CHUNK_SIZE) {
        while (dc.bufferedAmount > BUFFER_HIGH_WATER) {
          await new Promise((r) => setTimeout(r, 5));
        }
        dc.send(buf.slice(offset, offset + CHUNK_SIZE));
      }
      dc.send(JSON.stringify({ type: 'eof', id: entry.id }));
    }
  }

  async function seedTicketsToPeer(syncId, peerId) {
    if (!syncId || !peerId || localDevicePaused || !isSyncEnabled()) return;

    const peer = cachedDevices[peerId];
    if (!peer || peer.removed || peer.paused || !peer.online) return;

    const myId = getDeviceId();
    const ticketsToSend = [];
    for (const [tid, t] of Object.entries(cachedTickets)) {
      if (!t || typeof t !== 'object') continue;
      const owners = t.owners || {};
      const neededBy = t.neededBy || {};
      if (owners[myId] && neededBy[peerId]) {
        // Origin-first seeder: creator seeds first if online; otherwise lowest-ID online owner
        const creatorOnline =
          t.creatorId &&
          owners[t.creatorId] &&
          cachedDevices[t.creatorId] &&
          !cachedDevices[t.creatorId].paused &&
          cachedDevices[t.creatorId].online;
        const canSeed = creatorOnline
          ? t.creatorId === myId
          : (() => {
              const onlineOwners = Object.keys(owners)
                .filter((oid) => owners[oid] && cachedDevices[oid] && !cachedDevices[oid].paused && cachedDevices[oid].online)
                .sort();
              return !onlineOwners.length || onlineOwners[0] === myId;
            })();
        if (canSeed) {
          const blob = await resolveOwnedBlob(tid, t.name);
          if (blob) ticketsToSend.push({ ticket: t, id: tid, blob });
        }
      }
    }
    if (!ticketsToSend.length) return;

    // Fast path: reuse already-open warm DataChannel (< 100ms)
    const warm = warmChannels.get(peerId);
    if (warm && warm.dc && warm.dc.readyState === 'open') {
      try {
        await streamEntriesOnChannel(warm.dc, ticketsToSend);
        return;
      } catch (_) {
        warmChannels.delete(peerId);
      }
    }

    if (activePeers.has(peerId)) return;
    if (typeof RTCPeerConnection !== 'function') return;

    const callKey = getCallKey(myId, peerId);
    const callUrl = `${RTDB_BASE}/${syncId}/webrtc/${encodeURIComponent(callKey)}`;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    activePeers.set(peerId, pc);

    const cleanup = async () => {
      activePeers.delete(peerId);
      warmChannels.delete(peerId);
      pendingSdpCallbacks.delete(callKey);
      try { pc.close(); } catch (_) {}
      try { await fetch(`${callUrl}.json`, { method: 'DELETE' }); } catch (_) {}
    };
    const connectTimeout = setTimeout(() => {
      if (!warmChannels.has(peerId)) cleanup();
    }, 30000);

    try {
      await fetch(`${callUrl}.json`, { method: 'DELETE' }).catch(() => {});
      const dc = pc.createDataChannel('pixkit-sync', { ordered: true });
      dc.binaryType = 'arraybuffer';

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          fetch(`${callUrl}/offerCandidates.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(e.candidate.toJSON()),
          }).catch(() => {});
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed' || pc.iceConnectionState === 'disconnected') {
          cleanup();
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await fetch(`${callUrl}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: myId,
          to: peerId,
          offer: { type: offer.type, sdp: offer.sdp },
          ts: Date.now(),
        }),
      });

      let answered = false;
      const seenRemoteIce = new Set();
      const checkAnswerAndIce = async () => {
        if (pc.signalingState === 'closed') return;
        try {
          const r = await fetch(`${callUrl}.json`, { cache: 'no-store' });
          const data = await r.json();
          if (!data) return;
          if (!answered && data.answer && data.answer.sdp) {
            answered = true;
            await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
          }
          if (data.answerCandidates && pc.remoteDescription) {
            for (const [k, c] of Object.entries(data.answerCandidates)) {
              if (!seenRemoteIce.has(k) && c) {
                seenRemoteIce.add(k);
                await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
              }
            }
          }
        } catch (_) {}
      };
      pendingSdpCallbacks.set(callKey, checkAnswerAndIce);
      const pollAnswer = setInterval(checkAnswerAndIce, 250);

      dc.onopen = async () => {
        clearInterval(pollAnswer);
        clearTimeout(connectTimeout);
        pendingSdpCallbacks.delete(callKey);
        activePeers.delete(peerId);
        warmChannels.set(peerId, { pc, dc });
        try {
          await streamEntriesOnChannel(dc, ticketsToSend);
        } catch (_) {
          cleanup();
        }
      };

      dc.onclose = () => {
        clearInterval(pollAnswer);
        cleanup();
      };
    } catch (_) {
      clearTimeout(connectTimeout);
      cleanup();
    }
  }

  async function acceptIncomingOffer(syncId, callKey, callData) {
    if (!callData || !callData.offer || callData.to !== getDeviceId()) return;
    if (localDevicePaused || !isSyncEnabled()) return;
    const peerId = callData.from;
    if (!peerId || activePeers.has(`in_${peerId}`)) return;
    if (typeof RTCPeerConnection !== 'function') return;

    const callUrl = `${RTDB_BASE}/${syncId}/webrtc/${encodeURIComponent(callKey)}`;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    activePeers.set(`in_${peerId}`, pc);

    const cleanup = () => {
      activePeers.delete(`in_${peerId}`);
      try { pc.close(); } catch (_) {}
    };
    const timeout = setTimeout(cleanup, 45000);

    try {
      pc.onicecandidate = (e) => {
        if (e.candidate) {
          fetch(`${callUrl}/answerCandidates.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(e.candidate.toJSON()),
          }).catch(() => {});
        }
      };

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        dc.binaryType = 'arraybuffer';
        let currentMeta = null;
        let chunks = [];

        dc.onmessage = async (msgEv) => {
          if (typeof msgEv.data === 'string') {
            const msg = JSON.parse(msgEv.data);
            if (msg.type === 'meta') {
              currentMeta = msg;
              chunks = [];
            } else if (msg.type === 'eof' && currentMeta) {
              const meta = currentMeta;
              const blob = new Blob(chunks, { type: meta.mimeType || 'image/png' });
              currentMeta = null;
              chunks = [];
              const imported = await saveReceivedBlobLocally(meta, blob);
              ownedBlobs.set(meta.id, blob);
              recordOwnedLocal(meta.id, meta.name);
              await markTicketDeliveredToMe(syncId, meta.id);
              dc.send(JSON.stringify({ type: 'ack', id: meta.id }));
              if (imported) {
                showSyncToast(`Synced ${meta.name} from ${meta.deviceLabel || 'linked device'}`);
              }
            }
          } else if (msgEv.data instanceof ArrayBuffer) {
            chunks.push(msgEv.data);
          }
        };

        dc.onclose = () => {
          clearTimeout(timeout);
          cleanup();
        };
      };

      await pc.setRemoteDescription(new RTCSessionDescription(callData.offer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await fetch(`${callUrl}/answer.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: answer.type, sdp: answer.sdp }),
      });

      const seenIce = new Set();
      const checkOfferIce = async () => {
        if (pc.signalingState === 'closed') return;
        try {
          const r = await fetch(`${callUrl}/offerCandidates.json`, { cache: 'no-store' });
          const cands = await r.json();
          if (cands && typeof cands === 'object') {
            for (const [k, c] of Object.entries(cands)) {
              if (!seenIce.has(k) && c) {
                seenIce.add(k);
                await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
              }
            }
          }
        } catch (_) {}
      };
      pendingSdpCallbacks.set(callKey, checkOfferIce);
      checkOfferIce();
      const pollIce = setInterval(() => {
        if (pc.signalingState === 'closed' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          clearInterval(pollIce);
          pendingSdpCallbacks.delete(callKey);
          return;
        }
        checkOfferIce();
      }, 200);
    } catch (_) {
      clearTimeout(timeout);
      pendingSdpCallbacks.delete(callKey);
      cleanup();
    }
  }

  async function saveReceivedBlobLocally(meta, blob) {
    if (!meta || !meta.id || !meta.name) return false;
    const seen = getSeenIds();
    if (seen.has(meta.id)) return false;
    markSeenId(meta.id);

    applyingRemote = true;
    try {
      const thumbUrl = await makeThumbDataUrl(blob);
      let recents = JSON.parse(localStorage.getItem('pixkit_recent_files') || '[]');
      recents = recents.filter((f) => f.name !== meta.name);
      recents.unshift({
        name: meta.name,
        size: blob.size || meta.size || 0,
        type: meta.mimeType || blob.type || 'image/png',
        width: meta.width || 0,
        height: meta.height || 0,
        previewUrl: thumbUrl,
        category: meta.category || 'edit',
        originTool: meta.originTool || 'Synced',
        operation: meta.operation || `Synced from ${meta.deviceLabel || 'another device'}`,
        syncedFrom: meta.deviceLabel || 'Linked Device',
        timestamp: meta.timestamp || Date.now(),
      });
      if (recents.length > 24) recents = recents.slice(0, 24);
      localStorage.setItem('pixkit_recent_files', JSON.stringify(recents));

      if (typeof PixKitStorage !== 'undefined' && typeof PixKitStorage.saveRecentFile === 'function') {
        await PixKitStorage.saveRecentFile(meta.name, {
          filename: meta.name,
          fileType: meta.mimeType || blob.type || 'image/png',
          fileSize: blob.size || meta.size || 0,
          activeBlob: blob,
          width: meta.width || 0,
          height: meta.height || 0,
          category: meta.category || 'edit',
          originTool: meta.originTool || 'Synced',
          operation: meta.operation || `Synced from ${meta.deviceLabel || 'another device'}`,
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

  async function seedNeededPeers(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused) return;
    const myId = getDeviceId();
    for (const [peerId, peer] of Object.entries(cachedDevices)) {
      if (peerId !== myId && !peer.removed && !peer.paused && peer.online) {
        seedTicketsToPeer(syncId, peerId);
      }
    }
  }

  async function pushRecentItem(opts) {
    if (!isSyncEnabled() || localDevicePaused || applyingRemote) return;
    if (!opts || !opts.name || opts.category === 'pdf') return;
    const blob = opts.blob;
    if (!blob || !blob.type?.startsWith('image/')) return;

    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;

    await pullDevices(syncId);
    const myId = getDeviceId();
    const neededBy = {};
    for (const [devId, dev] of Object.entries(cachedDevices)) {
      if (devId !== myId && !dev.removed) {
        neededBy[devId] = true;
      }
    }
    if (Object.keys(neededBy).length === 0) return;

    const ts = opts.timestamp || Date.now();
    const imageId = `img_${ts}_${Math.random().toString(36).slice(2, 7)}`;
    markSeenId(imageId);
    ownedBlobs.set(imageId, blob);
    recordOwnedLocal(imageId, opts.name);

    const ticket = {
      id: imageId,
      name: opts.name,
      category: opts.category || 'edit',
      originTool: opts.originTool || 'Edit',
      operation: opts.operation || '',
      width: opts.width || 0,
      height: opts.height || 0,
      size: blob.size || 0,
      mimeType: blob.type || 'image/png',
      timestamp: ts,
      creatorId: myId,
      owners: { [myId]: true },
      neededBy,
    };

    try {
      await fetch(`${RTDB_BASE}/${syncId}/tickets/${encodeURIComponent(imageId)}.json`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ticket),
      });
      cachedTickets[imageId] = ticket;
      seedNeededPeers(syncId);
    } catch (_) {}
  }

  async function checkWebrtcOffers(syncId) {
    if (!syncId || !isSyncEnabled() || localDevicePaused) return;
    try {
      const r = await fetch(`${RTDB_BASE}/${syncId}/webrtc.json`, { cache: 'no-store' });
      const data = await r.json();
      if (!data || typeof data !== 'object') return;
      const myId = getDeviceId();
      for (const [callKey, callData] of Object.entries(data)) {
        if (callData && callData.to === myId && callData.offer && !callData.answer) {
          acceptIncomingOffer(syncId, callKey, callData);
        }
      }
    } catch (_) {}
  }

  async function pullNow() {
    if (!isSyncEnabled()) return;
    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;
    await pullDevices(syncId);
    await pullTickets(syncId);
    await checkWebrtcOffers(syncId);
    await seedNeededPeers(syncId);
  }

  function stopRealtime() {
    if (devicesSse) { try { devicesSse.close(); } catch (_) {} devicesSse = null; }
    if (ticketsSse) { try { ticketsSse.close(); } catch (_) {} ticketsSse = null; }
    if (webrtcSse) { try { webrtcSse.close(); } catch (_) {} webrtcSse = null; }
    if (signalsSse) { try { signalsSse.close(); } catch (_) {} signalsSse = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    warmChannels.forEach((w) => { try { w.pc.close(); } catch (_) {} });
    warmChannels.clear();
    activePeers.forEach((pc) => { try { pc.close(); } catch (_) {} });
    activePeers.clear();
    pendingSdpCallbacks.clear();
  }

  async function startRealtime() {
    stopRealtime();
    updateSettingsCardUI();
    if (!isSyncEnabled()) return;

    const syncId = await deriveSyncId(getSyncCode());
    if (!syncId) return;

    await pullDevices(syncId);
    if (!isSyncEnabled()) return;
    await registerCurrentDevice(syncId, true);
    await pullTickets(syncId);
    await sendSyncRequestSignal(syncId);
    await checkWebrtcOffers(syncId);
    await seedNeededPeers(syncId);

    if (typeof EventSource === 'function') {
      try {
        devicesSse = new EventSource(`${RTDB_BASE}/${syncId}/devices.json`);
        const onDev = () => pullDevices(syncId);
        devicesSse.addEventListener('put', onDev);
        devicesSse.addEventListener('patch', onDev);

        ticketsSse = new EventSource(`${RTDB_BASE}/${syncId}/tickets.json`);
        const onTicket = async () => {
          await pullTickets(syncId);
          await seedNeededPeers(syncId);
        };
        ticketsSse.addEventListener('put', onTicket);
        ticketsSse.addEventListener('patch', onTicket);

        webrtcSse = new EventSource(`${RTDB_BASE}/${syncId}/webrtc.json`);
        const onRtc = () => {
          pendingSdpCallbacks.forEach((fn) => fn());
          checkWebrtcOffers(syncId);
        };
        webrtcSse.addEventListener('put', onRtc);
        webrtcSse.addEventListener('patch', onRtc);

        signalsSse = new EventSource(`${RTDB_BASE}/${syncId}/signals.json`);
        const onSig = async () => {
          await pullDevices(syncId);
          await pullTickets(syncId);
          await seedNeededPeers(syncId);
        };
        signalsSse.addEventListener('put', onSig);
        signalsSse.addEventListener('patch', onSig);
      } catch (_) {}
    }

    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        pullNow();
      }
    }, 8000);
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
        sendSyncRequestSignal(syncId);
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
      if (input) input.value = '';
      cachedDevices = {};
      cachedTickets = {};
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
