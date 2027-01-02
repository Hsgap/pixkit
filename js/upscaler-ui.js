/**
 * PixKit Web AI Image Upscaler UI Controller
 * Connects #tool-upscale-view in studio.html to window.PixKitWebUpscaler
 */
(function () {
  let selectedModel = 'realesrgan-fast';
  let selectedScale = 4;
  let selectedMime = 'image/png';
  let selectedQuality = 0.95;
  let preferWebGPU = true;
  let zoomLevel = 1;
  let panX = 0;
  let panY = 0;

  let sourceImage = null;
  let sourceName = 'image.png';
  let batchFiles = [];
  let activeBatchIndex = 0;
  let batchStatuses = {};
  let upscaledCanvas = null;
  let batchZipBlob = null;
  let isRunning = false;
  const SESSION_DB = 'pixkit_upscale_session_v1';
  const SESSION_STORE = 'state';

  function openSessionDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(SESSION_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(SESSION_STORE)) {
          req.result.createObjectStore(SESSION_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveSessionState(extra = {}) {
    try {
      const db = await openSessionDB();
      let filesToSave = batchFiles.length > 0 ? batchFiles : [];
      if (filesToSave.length === 0 && sourceImage && sourceImage.src) {
        try {
          const resp = await fetch(sourceImage.src);
          const blob = await resp.blob();
          filesToSave = [new File([blob], sourceName || 'image.png', { type: blob.type || 'image/png' })];
        } catch (_) {}
      }
      const payload = {
        files: filesToSave,
        activeBatchIndex,
        settings: {
          selectedModel,
          selectedScale,
          selectedMime,
          selectedQuality,
          preferWebGPU
        },
        upscaledBlob: extra.upscaledBlob || null,
        upscaledWidth: extra.upscaledWidth || 0,
        upscaledHeight: extra.upscaledHeight || 0
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SESSION_STORE, 'readwrite');
        const req = tx.objectStore(SESSION_STORE).put(payload, 'current');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (_) {}
  }

  async function loadSessionState() {
    try {
      const db = await openSessionDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(SESSION_STORE, 'readonly');
        const req = tx.objectStore(SESSION_STORE).get('current');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function clearSessionState() {
    try {
      const db = await openSessionDB();
      await new Promise((resolve) => {
        const tx = db.transaction(SESSION_STORE, 'readwrite');
        const req = tx.objectStore(SESSION_STORE).delete('current');
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      });
    } catch (_) {}
  }

  function formatDims(w, h) {
    return `${w} × ${h} px`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1048576).toFixed(2)} MB`;
  }

  async function refreshStatus() {
    const pill = document.getElementById('web-upscale-engine-pill');
    if (pill && window.PixKitWebUpscaler) {
      const gpu = await window.PixKitWebUpscaler.detectWebGPU();
      pill.textContent = gpu.supported ? '⚡ WebGPU Ready' : '⚙ WASM CPU Mode';
      pill.style.color = gpu.supported ? '#d7f36a' : '#c7cac0';
    }

    if (window.PixKitWebUpscaler) {
      for (const id of Object.keys(window.PixKitWebUpscaler.MODELS)) {
        const badge = document.getElementById(`web-model-cache-${id}`);
        if (!badge) continue;
        const cached = await window.PixKitWebUpscaler.getCachedModel(id);
        if (cached && cached.byteLength > 100000) {
          badge.textContent = '✓ Ready';
          badge.classList.add('cached');
        } else {
          badge.textContent = window.PixKitWebUpscaler.MODELS[id].sizeLabel;
          badge.classList.remove('cached');
        }
      }
    }
  }

  function getCappedInputDims(w, h) {
    const maxSide = selectedScale === 2 ? 2048 : 1600;
    if (Math.max(w, h) <= maxSide) return { w, h };
    const r = maxSide / Math.max(w, h);
    return { w: Math.round(w * r), h: Math.round(h * r) };
  }

  function updateEstDims() {
    const el = document.getElementById('web-upscale-est-dims');
    if (!el) return;
    if (!sourceImage) {
      el.textContent = '—';
      return;
    }
    const rawW = sourceImage.naturalWidth || sourceImage.width;
    const rawH = sourceImage.naturalHeight || sourceImage.height;
    const capped = getCappedInputDims(rawW, rawH);
    el.textContent = `${capped.w}×${capped.h} → ${capped.w * selectedScale}×${capped.h * selectedScale} px`;
  }

  function setSliderPos(pct) {
    const clamped = Math.max(2, Math.min(98, pct));
    const afterWrap = document.getElementById('web-upscale-after-wrap');
    const divider = document.getElementById('web-upscale-divider');
    if (afterWrap) afterWrap.style.clipPath = `inset(0 0 0 ${clamped}%)`;
    if (divider) divider.style.left = `${clamped}%`;
  }

  function applyTransform() {
    const panWrap = document.getElementById('web-upscale-pan-wrap');
    const resetBtn = document.getElementById('web-upscale-zoom-reset-btn');
    if (panWrap) {
      panWrap.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomLevel})`;
      panWrap.style.cursor = zoomLevel > 1 ? 'grab' : '';
    }
    if (resetBtn) {
      if (zoomLevel > 1.02 || Math.abs(panX) > 2 || Math.abs(panY) > 2) {
        resetBtn.style.display = 'inline-flex';
        resetBtn.textContent = `${Math.round(zoomLevel * 100)}% ↺`;
      } else {
        resetBtn.style.display = 'none';
      }
    }
  }

  window.resetWebUpscaleView = function () {
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  };

  function bindCompareSlider() {
    const viewport = document.getElementById('web-upscale-viewport');
    const stage = document.getElementById('web-upscale-compare-stage');
    const divider = document.getElementById('web-upscale-divider');
    if (!viewport || !stage || stage.dataset.bound) return;
    stage.dataset.bound = '1';

    let mode = null; // 'slider' | 'pan'
    let startX = 0;
    let startY = 0;
    let basePanX = 0;
    let basePanY = 0;

    const updateSlider = (e) => {
      if (!upscaledCanvas) return;
      const rect = stage.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const x = clientX - rect.left;
      setSliderPos((x / rect.width) * 100);
    };

    if (divider) {
      divider.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        mode = 'slider';
        updateSlider(e);
      });
    }

    stage.addEventListener('pointerdown', (e) => {
      if (zoomLevel > 1.02 && (!upscaledCanvas || e.target !== divider)) {
        mode = 'pan';
        startX = e.clientX;
        startY = e.clientY;
        basePanX = panX;
        basePanY = panY;
        return;
      }
      if (upscaledCanvas) {
        mode = 'slider';
        updateSlider(e);
      }
    });

    window.addEventListener('pointermove', (e) => {
      if (mode === 'slider') {
        updateSlider(e);
      } else if (mode === 'pan') {
        panX = basePanX + (e.clientX - startX);
        panY = basePanY + (e.clientY - startY);
        applyTransform();
      }
    });

    window.addEventListener('pointerup', () => { mode = null; });

    viewport.addEventListener('wheel', (e) => {
      if (!sourceImage) return;
      e.preventDefault();
      if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const factor = e.ctrlKey ? (1 - e.deltaY * 0.01) : (e.deltaY < 0 ? 1.12 : 0.89);
        const nextZoom = Math.max(1, Math.min(6, zoomLevel * factor));
        if (nextZoom <= 1.01) {
          zoomLevel = 1;
          panX = 0;
          panY = 0;
        } else {
          zoomLevel = nextZoom;
        }
      } else if (zoomLevel > 1) {
        panX -= e.deltaX;
        panY -= e.deltaY;
      }
      applyTransform();
    }, { passive: false });

    viewport.addEventListener('dblclick', () => {
      if (!sourceImage) return;
      if (zoomLevel > 1.05) {
        window.resetWebUpscaleView();
      } else {
        zoomLevel = 2.5;
        applyTransform();
      }
    });
  }

  function resetResultUI() {
    upscaledCanvas = null;
    batchZipBlob = null;
    const afterWrap = document.getElementById('web-upscale-after-wrap');
    const divider = document.getElementById('web-upscale-divider');
    const tagAfter = document.getElementById('web-upscale-tag-after');
    const dlBtn = document.getElementById('web-upscale-download-btn');
    const applyBtn = document.getElementById('web-upscale-apply-btn');
    const hudSaveBtn = document.getElementById('web-upscale-hud-save-btn');
    if (afterWrap) afterWrap.style.display = 'none';
    if (divider) divider.style.display = 'none';
    if (tagAfter) tagAfter.style.display = 'none';
    if (dlBtn) dlBtn.style.display = 'none';
    if (applyBtn) applyBtn.style.display = 'none';
    if (hudSaveBtn) hudSaveBtn.style.display = 'none';
    const swapSlot = document.getElementById('web-upscale-swap-slot');
    if (swapSlot) swapSlot.classList.remove('is-processing');
  }

  let loadSeq = 0;

  function loadImageIntoStage(imgOrDataUrl, fileName) {
    const emptyState = document.getElementById('web-upscale-empty-state');
    const compareStage = document.getElementById('web-upscale-compare-stage');
    const beforeImg = document.getElementById('web-upscale-before-img');
    const nameEl = document.getElementById('web-upscale-file-name');
    const viewTag = document.getElementById('web-upscale-viewing-tag');

    const seq = ++loadSeq;
    resetResultUI();

    const isAlreadyShowing = compareStage && compareStage.style.display !== 'none' && compareStage.classList.contains('is-visible');
    if (compareStage) {
      compareStage.style.transition = 'opacity 0.16s ease, transform 0.16s ease';
      compareStage.classList.remove('is-visible');
    }

    const fadeOutWait = isAlreadyShowing
      ? new Promise((r) => setTimeout(r, 160))
      : Promise.resolve();

    const srcStr = typeof imgOrDataUrl === 'string'
      ? imgOrDataUrl
      : (imgOrDataUrl && imgOrDataUrl.src ? imgOrDataUrl.src : '');

    const img = new Image();
    const imgLoaded = new Promise((resolve) => {
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
    });
    img.src = srcStr;

    Promise.all([fadeOutWait, imgLoaded]).then(([, ok]) => {
      if (seq !== loadSeq || !ok) return;
      window.resetWebUpscaleView();
      sourceImage = img;
      sourceName = fileName || 'image.png';
      const view = document.getElementById('tool-upscale-view');
      if (view) view.classList.add('has-image');
      if (emptyState) emptyState.style.display = 'none';
      if (beforeImg) {
        beforeImg.style.opacity = '1';
        beforeImg.src = img.src;
      }
      if (compareStage) {
        compareStage.style.display = 'inline-block';
        compareStage.style.transition = 'opacity 0.26s cubic-bezier(0.16, 1, 0.3, 1), transform 0.26s cubic-bezier(0.16, 1, 0.3, 1)';
        void compareStage.offsetWidth;
        compareStage.classList.add('is-visible');
      }
      if (nameEl) {
        nameEl.textContent = batchFiles.length > 1
          ? `${activeBatchIndex + 1} / ${batchFiles.length}`
          : sourceName;
      }
      if (viewTag) viewTag.textContent = formatDims(img.naturalWidth, img.naturalHeight);
      updateEstDims();
    });
  }

  window.initWebUpscaleStage = async function () {
    bindCompareSlider();
    refreshStatus();
    if (window.activeImage && window.activeImage.src && window.activeImage.naturalWidth > 0) {
      batchFiles = [];
      updateBatchUI();
      loadImageIntoStage(window.activeImage.src, window.activeFileName || 'image.png');
    } else if (window.currentImageObj && window.currentImageObj.src) {
      batchFiles = [];
      updateBatchUI();
      loadImageIntoStage(window.currentImageObj.src, window.activeFileName || 'image.png');
    } else if (!sourceImage) {
      const saved = await loadSessionState();
      if (saved && saved.settings) {
        selectedModel = saved.settings.selectedModel || selectedModel;
        selectedScale = saved.settings.selectedScale || selectedScale;
        selectedMime = saved.settings.selectedMime || selectedMime;
        selectedQuality = saved.settings.selectedQuality || selectedQuality;
        preferWebGPU = saved.settings.preferWebGPU !== undefined ? saved.settings.preferWebGPU : preferWebGPU;
        syncSettingsButtons();
      }
      if (saved && saved.files && saved.files.length > 0) {
        batchFiles = saved.files.length > 1 ? saved.files : [];
        activeBatchIndex = Math.min(saved.activeBatchIndex || 0, saved.files.length - 1);
        batchStatuses = {};
        updateBatchUI();
        const activeFile = saved.files[activeBatchIndex];
        if (!activeFile._previewUrl) activeFile._previewUrl = URL.createObjectURL(activeFile);
        loadImageIntoStage(activeFile._previewUrl, activeFile.name);
        if (saved.upscaledBlob && saved.files.length === 1) {
          restoreUpscaledBlob(saved.upscaledBlob, saved.upscaledWidth, saved.upscaledHeight);
        }
        return;
      }
      const emptyState = document.getElementById('web-upscale-empty-state');
      const compareStage = document.getElementById('web-upscale-compare-stage');
      if (emptyState) emptyState.style.display = 'flex';
      if (compareStage) compareStage.style.display = 'none';
    }
  };

  function syncSettingsButtons() {
    document.querySelectorAll('.web-upscale-scale-btn').forEach(b => {
      b.classList.toggle('active', b.textContent.trim().startsWith(selectedScale + '×'));
    });
    document.querySelectorAll('.web-upscale-model-btn').forEach(b => {
      b.classList.toggle('active', (b.getAttribute('onclick') || '').includes(`'${selectedModel}'`));
    });
    document.querySelectorAll('.web-upscale-backend-btn').forEach(b => {
      const isGpuBtn = b.textContent.includes('GPU');
      b.classList.toggle('active', isGpuBtn === !!preferWebGPU);
    });
    document.querySelectorAll('.web-upscale-mime-btn').forEach(b => {
      const m = b.textContent.trim().toLowerCase();
      b.classList.toggle('active', selectedMime.includes(m));
    });
    const qWrap = document.getElementById('web-upscale-quality-wrap');
    if (qWrap) qWrap.style.display = selectedMime === 'image/png' ? 'none' : 'block';
  }

  function restoreUpscaledBlob(blob, w, h) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      upscaledCanvas = c;
      const afterImg = document.getElementById('web-upscale-after-img');
      const afterWrap = document.getElementById('web-upscale-after-wrap');
      const divider = document.getElementById('web-upscale-divider');
      const tagAfter = document.getElementById('web-upscale-tag-after');
      const dlBtn = document.getElementById('web-upscale-download-btn');
      const applyBtn = document.getElementById('web-upscale-apply-btn');
      const hudSaveBtn = document.getElementById('web-upscale-hud-save-btn');
      if (afterImg) afterImg.src = url;
      if (afterWrap) afterWrap.style.display = 'block';
      if (divider) divider.style.display = 'block';
      if (tagAfter) {
        tagAfter.style.display = 'inline-block';
        tagAfter.textContent = `${selectedScale}× (${w || c.width}×${h || c.height})`;
      }
      if (dlBtn) {
        dlBtn.textContent = `↓ Download (${formatBytes(blob.size)})`;
        dlBtn.style.display = 'block';
      }
      if (applyBtn) applyBtn.style.display = 'block';
      if (hudSaveBtn) hudSaveBtn.style.display = 'inline-flex';
      setSliderPos(50);
    };
    img.src = url;
  }

  function renderUpscaleBatchGrid() {
    const view = document.getElementById('tool-upscale-view');
    const panel = document.getElementById('upscale-slider-panel');
    const strip = document.getElementById('upscale-batch-carousel-strip');
    const countPill = document.getElementById('upscale-batch-count-pill');
    const summaryEl = document.getElementById('upscale-batch-meta-summary');
    if (!panel || !strip) return;

    if (batchFiles.length > 1) {
      if (view) view.classList.add('has-batch-items');
      if (countPill) countPill.textContent = `${batchFiles.length} Photos`;
      const totalBytes = batchFiles.reduce((s, f) => s + (f.size || 0), 0);
      if (summaryEl) summaryEl.textContent = formatBytes(totalBytes);

      strip.innerHTML = '';
      batchFiles.forEach((file, idx) => {
        const card = document.createElement('div');
        card.className = 'batch-thumb-card' + (idx === activeBatchIndex ? ' active' : '');
        card.style.animationDelay = `${Math.min(idx, 12) * 30}ms`;
        card.onclick = () => selectWebUpscaleBatchItem(idx);

        const wrap = document.createElement('div');
        wrap.className = 'batch-thumb-img-wrap';
        wrap.style.position = 'relative';
        const img = document.createElement('img');
        img.src = file._previewUrl || '';
        if (!file._previewUrl) {
          file._previewUrl = URL.createObjectURL(file);
          img.src = file._previewUrl;
        }
        img.alt = file.name;
        wrap.appendChild(img);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'batch-thumb-remove';
        rmBtn.textContent = '✕';
        rmBtn.title = 'Remove';
        rmBtn.onclick = (e) => { e.stopPropagation(); removeWebUpscaleBatchItem(idx); };
        wrap.appendChild(rmBtn);

        if (batchStatuses[idx]) {
          const st = document.createElement('span');
          st.className = 'batch-thumb-status';
          st.textContent = batchStatuses[idx];
          wrap.appendChild(st);
        }

        const info = document.createElement('div');
        info.className = 'batch-thumb-info';
        info.innerHTML = `<strong style="font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${file.name}</strong><small style="font-size:9px;opacity:0.7;">${formatBytes(file.size)}</small>`;

        card.appendChild(wrap);
        card.appendChild(info);
        strip.appendChild(card);
      });
    } else {
      if (view) view.classList.remove('has-batch-items');
      setTimeout(() => {
        if (batchFiles.length <= 1 && strip) strip.innerHTML = '';
      }, 520);
    }
  }

  function updateBatchUI() {
    const row = document.getElementById('web-upscale-batch-row');
    const cnt = document.getElementById('web-upscale-batch-count');
    const runBtn = document.getElementById('web-upscale-run-btn');
    const prevBtn = document.getElementById('web-upscale-prev-btn');
    const nextBtn = document.getElementById('web-upscale-next-btn');
    const replacePill = document.getElementById('web-upscale-replace-pill');
    if (batchFiles.length > 1) {
      if (row) row.style.display = 'flex';
      if (cnt) cnt.textContent = `${batchFiles.length} images queued`;
      if (runBtn) runBtn.textContent = `✦ Upscale ${batchFiles.length} Images (ZIP)`;
      if (prevBtn) prevBtn.style.display = 'inline-flex';
      if (nextBtn) nextBtn.style.display = 'inline-flex';
      if (replacePill) replacePill.style.display = 'none';
    } else {
      if (row) row.style.display = 'none';
      if (runBtn) runBtn.textContent = '✦ Upscale Image';
      if (prevBtn) prevBtn.style.display = 'none';
      if (nextBtn) nextBtn.style.display = 'none';
      if (replacePill) replacePill.style.display = 'inline-flex';
    }
    renderUpscaleBatchGrid();
  }

  window.navigateWebUpscaleBatch = function (delta) {
    if (batchFiles.length <= 1) return;
    const next = (activeBatchIndex + delta + batchFiles.length) % batchFiles.length;
    selectWebUpscaleBatchItem(next);
  };

  function syncBatchActiveCardOnly() {
    const strip = document.getElementById('upscale-batch-carousel-strip');
    if (!strip) return;
    const cards = strip.querySelectorAll('.batch-thumb-card');
    cards.forEach((c, i) => c.classList.toggle('active', i === activeBatchIndex));
  }

  function selectWebUpscaleBatchItem(idx) {
    if (idx < 0 || idx >= batchFiles.length) return;
    activeBatchIndex = idx;
    syncBatchActiveCardOnly();
    const f = batchFiles[idx];
    if (!f._previewUrl) f._previewUrl = URL.createObjectURL(f);
    loadImageIntoStage(f._previewUrl, f.name);
    saveSessionState();
  }

  function removeWebUpscaleBatchItem(idx) {
    if (isRunning) return;
    batchFiles.splice(idx, 1);
    batchStatuses = {};
    if (activeBatchIndex >= batchFiles.length) activeBatchIndex = Math.max(0, batchFiles.length - 1);
    updateBatchUI();
    if (batchFiles.length > 0) {
      selectWebUpscaleBatchItem(activeBatchIndex);
    } else {
      saveSessionState();
    }
  }

  window.appendWebUpscaleFiles = function (input) {
    const files = input && input.files ? Array.from(input.files) : [];
    if (!files.length) return;
    batchFiles = batchFiles.concat(files);
    batchStatuses = {};
    updateBatchUI();
    saveSessionState();
  };

  window.exitWebUpscaleBatch = function () {
    if (isRunning) return;
    batchFiles = [];
    batchStatuses = {};
    activeBatchIndex = 0;
    folderDirHandle = null;
    folderFileHandles = [];
    folderName = '';
    batchOutputItems = [];
    const swapSlot = document.getElementById('web-upscale-swap-slot');
    if (swapSlot) swapSlot.classList.remove('is-processing');
    if (typeof window.closeWebUpscaleSaveModal === 'function') window.closeWebUpscaleSaveModal();
    sourceImage = null;
    sourceName = 'image.png';
    resetResultUI();
    updateBatchUI();
    const view = document.getElementById('tool-upscale-view');
    const emptyState = document.getElementById('web-upscale-empty-state');
    const compareStage = document.getElementById('web-upscale-compare-stage');
    const beforeImg = document.getElementById('web-upscale-before-img');
    const nameEl = document.getElementById('web-upscale-file-name');
    const statEl = document.getElementById('web-upscale-stat');
    const fileInput = document.getElementById('web-upscale-file-input');
    if (view) view.classList.remove('has-image');
    if (emptyState) emptyState.style.display = 'flex';
    if (compareStage) compareStage.style.display = 'none';
    if (beforeImg) beforeImg.removeAttribute('src');
    if (nameEl) nameEl.textContent = 'No image selected';
    if (statEl) statEl.textContent = 'Ready for 2× / 3× / 4× super-resolution';
    if (fileInput) fileInput.value = '';
    updateEstDims();
    clearSessionState();
  };

  window.setWebUpscaleZoom = function (z, btn) {
    zoomLevel = z;
    document.querySelectorAll('.web-upscale-zoom-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    const stage = document.getElementById('web-upscale-compare-stage');
    if (stage) {
      stage.style.transform = `scale(${zoomLevel})`;
    }
  };

  window.setWebUpscaleScale = function (scale, btn) {
    selectedScale = scale;
    document.querySelectorAll('.web-upscale-scale-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    updateEstDims();
    saveSessionState();
  };

  const MODEL_INFO_DETAILS = {
    'realesrgan-fast': {
      title: 'RealESRGAN Fast (FP16)',
      bestFor: 'Everyday photos, quick 2×–4× boosts, and fast batch jobs.',
      meta: 'Weight: ~4.9 MB · Speed: Very Fast · Saved locally after first use.'
    },
    'realesrgan-x4plus': {
      title: 'RealESRGAN Photo Pro',
      bestFor: 'Portraits, compressed/blurry photos, textures, and maximum realism.',
      meta: 'Weight: ~67 MB · 23-block RRDBNet · Saved locally after first use.'
    },
    'realesr-anime': {
      title: 'RealESR-Anime v3',
      bestFor: 'Anime, cartoons, logos, vector-style art, and crisp 2D lines.',
      meta: 'Weight: ~2.5 MB · Speed: Ultra Fast · Saved locally after first use.'
    }
  };

  window.showWebModelInfo = function (el) {
    const pop = document.getElementById('web-upscale-info-popover');
    if (!pop || !el) return;
    if (pop.parentElement !== document.body) {
      document.body.appendChild(pop);
    }
    const id = el.getAttribute('data-model');
    const info = MODEL_INFO_DETAILS[id];
    if (!info) return;

    pop.innerHTML = `
      <strong style="display:block;font-size:13px;font-weight:700;margin-bottom:6px;">${info.title}</strong>
      <p style="margin:0 0 8px 0;font-size:12px;line-height:1.45;opacity:0.88;">${info.bestFor}</p>
      <small style="display:block;font-size:11px;line-height:1.35;opacity:0.65;">${info.meta}</small>
    `;

    const panel = el.closest('.settings-panel');
    const btnRect = el.getBoundingClientRect();
    const panelRect = panel ? panel.getBoundingClientRect() : btnRect;
    const popWidth = 248;
    const spaceRight = window.innerWidth - panelRect.right;
    const leftPos = spaceRight >= popWidth + 18
      ? panelRect.right + 12
      : Math.max(12, window.innerWidth - popWidth - 14);
    const popHeight = pop.offsetHeight || 115;
    const topPos = Math.max(16, Math.min(btnRect.top - 14, window.innerHeight - popHeight - 16));

    pop.style.left = `${Math.round(leftPos)}px`;
    pop.style.top = `${Math.round(topPos)}px`;
    pop.classList.add('visible');
  };

  window.hideWebModelInfo = function () {
    const pop = document.getElementById('web-upscale-info-popover');
    if (pop) pop.classList.remove('visible');
  };

  window.setWebUpscaleModel = function (modelId, btn) {
    selectedModel = modelId;
    document.querySelectorAll('.web-upscale-model-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    saveSessionState();
  };

  window.setWebUpscaleBackend = function (useGpu, btn) {
    preferWebGPU = !!useGpu;
    document.querySelectorAll('.web-upscale-backend-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    saveSessionState();
  };

  window.setWebUpscaleMime = function (mime, btn) {
    selectedMime = mime;
    document.querySelectorAll('.web-upscale-mime-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    const qWrap = document.getElementById('web-upscale-quality-wrap');
    if (qWrap) qWrap.style.display = mime === 'image/png' ? 'none' : 'block';
    saveSessionState();
  };

  window.setWebUpscaleQuality = function (val) {
    selectedQuality = Math.max(0.6, Math.min(1, Number(val) / 100));
    const lbl = document.getElementById('web-upscale-quality-val');
    if (lbl) lbl.textContent = `${val}%`;
  };

  window.clearWebUpscaleCache = async function () {
    if (!window.PixKitWebUpscaler) return;
    await window.PixKitWebUpscaler.clearModelCache();
    refreshStatus();
  };

  window.handleWebUpscaleDrop = function (e) {
    e.preventDefault();
    const dropEl = document.getElementById('web-upscale-empty-state');
    if (dropEl) dropEl.style.borderColor = '';
    const files = e.dataTransfer && e.dataTransfer.files
      ? Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/'))
      : [];
    if (!files.length) return;
    folderDirHandle = null;
    folderFileHandles = [];
    folderName = '';
    batchOutputItems = [];
    batchFiles = files.length > 1 ? files : [];
    activeBatchIndex = 0;
    batchStatuses = {};
    updateBatchUI();
    const f = files[0];
    if (!f._previewUrl) f._previewUrl = URL.createObjectURL(f);
    loadImageIntoStage(f._previewUrl, f.name);
    saveSessionState();
  };

  window.handleWebUpscaleFile = function (input) {
    const files = input && input.files ? Array.from(input.files) : [];
    if (!files.length) return;
    folderDirHandle = null;
    folderFileHandles = [];
    folderName = '';
    batchOutputItems = [];
    batchFiles = files.length > 1 ? files : [];
    activeBatchIndex = 0;
    batchStatuses = {};
    updateBatchUI();
    const f = files[0];
    if (!f._previewUrl) f._previewUrl = URL.createObjectURL(f);
    loadImageIntoStage(f._previewUrl, f.name);
    if (files.length === 1) {
      setTimeout(() => saveSessionState(), 150);
    } else {
      saveSessionState();
    }
  };

  window.cancelWebUpscale = function () {
    if (window.PixKitWebUpscaler) window.PixKitWebUpscaler.cancel();
  };

  function fileToImage(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = (e) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = e.target.result;
      };
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  async function upscaleSingleImageObj(img, onProgress) {
    const rawW = img.naturalWidth || img.width;
    const rawH = img.naturalHeight || img.height;
    const capped = getCappedInputDims(rawW, rawH);
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = capped.w;
    srcCanvas.height = capped.h;
    const sCtx = srcCanvas.getContext('2d');
    sCtx.imageSmoothingEnabled = true;
    sCtx.imageSmoothingQuality = 'high';
    sCtx.drawImage(img, 0, 0, capped.w, capped.h);
    return window.PixKitWebUpscaler.upscaleCanvas(
      srcCanvas,
      { modelId: selectedModel, scale: selectedScale, preferWebGPU },
      onProgress
    );
  }

  function makeUpscaledThumbUrl(canvas, maxPx = 120) {
    try {
      const w = canvas.width || 1;
      const h = canvas.height || 1;
      const scale = Math.min(1, maxPx / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const c = document.createElement('canvas');
      c.width = tw;
      c.height = th;
      c.getContext('2d').drawImage(canvas, 0, 0, tw, th);
      return c.toDataURL('image/jpeg', 0.72);
    } catch (_) {
      return '';
    }
  }

  window.runWebUpscale = async function () {
    if (isRunning) return;
    if (!sourceImage && !batchFiles.length) {
      const pick = document.getElementById('web-upscale-file-input');
      if (pick) pick.click();
      return;
    }

    isRunning = true;
    const startMs = performance.now();
    let imageStartMs = startMs;
    const runBtn = document.getElementById('web-upscale-run-btn');
    const cancelBtn = document.getElementById('web-upscale-cancel-btn');
    const progWrap = document.getElementById('web-upscale-progress-wrap');
    const progBar = document.getElementById('web-upscale-progress-bar');
    const progText = document.getElementById('web-upscale-progress-text');
    const progPct = document.getElementById('web-upscale-progress-pct');
    const imgTimerEl = document.getElementById('web-upscale-timer-image');
    const totalTimerEl = document.getElementById('web-upscale-timer-total');

    const updateTimers = () => {
      const now = performance.now();
      if (imgTimerEl) imgTimerEl.textContent = `${((now - imageStartMs) / 1000).toFixed(1)}s`;
      if (totalTimerEl) totalTimerEl.textContent = `${((now - startMs) / 1000).toFixed(1)}s`;
    };
    updateTimers();
    const timerInterval = setInterval(updateTimers, 100);

    if (runBtn) runBtn.style.display = 'none';
    if (cancelBtn) {
      cancelBtn.style.display = 'block';
      cancelBtn.style.marginTop = '0';
    }
    const swapSlot = document.getElementById('web-upscale-swap-slot');
    if (swapSlot) swapSlot.classList.add('is-processing');
    if (progBar) progBar.style.width = '2%';
    if (progPct) progPct.textContent = '2%';
    if (progText) progText.textContent = 'Loading ONNX Runtime & model...';

    try {
      const ext = selectedMime === 'image/jpeg' ? 'jpg' : (selectedMime === 'image/webp' ? 'webp' : 'png');

      if (batchFiles.length > 1 && window.JSZip) {
        const zip = new window.JSZip();
        let lastRes = null;
        const batchRecentSrcs = [];
        batchStatuses = {};
        for (let i = 0; i < batchFiles.length; i++) {
          const f = batchFiles[i];
          imageStartMs = performance.now();
          updateTimers();
          activeBatchIndex = i;
          batchStatuses[i] = '0%';
          renderUpscaleBatchGrid();
          const img = await fileToImage(f);
          lastRes = await upscaleSingleImageObj(img, (ev) => {
            if (ev.phase === 'download') {
              if (progBar) progBar.style.width = `${ev.percent}%`;
              if (progPct) progPct.textContent = `${ev.percent}%`;
              if (progText) progText.textContent = `Downloading model (${(ev.loaded / 1048576).toFixed(1)} MB)...`;
            } else if (ev.phase === 'infer') {
              batchStatuses[i] = `${ev.percent}%`;
              const overall = Math.round(((i + ev.percent / 100) / batchFiles.length) * 100);
              if (progBar) progBar.style.width = `${overall}%`;
              if (progPct) progPct.textContent = `${overall}%`;
              if (progText) progText.textContent = `File ${i + 1}/${batchFiles.length} · Tile ${ev.tile}/${ev.totalTiles}`;
              const cards = document.querySelectorAll('#upscale-batch-carousel-strip .batch-thumb-status');
              if (cards[i]) cards[i].textContent = `${ev.percent}%`;
            }
          });
          const imgElapsed = ((performance.now() - imageStartMs) / 1000).toFixed(1);
          batchStatuses[i] = `✓ ${imgElapsed}s`;
          renderUpscaleBatchGrid();
          const blob = await new Promise((r) => lastRes.canvas.toBlob(r, selectedMime, selectedQuality));
          const outName = f.name.replace(/\.[^.]+$/, '') + `_${selectedScale}x.${ext}`;
          zip.file(outName, blob);
          const upThumb = makeUpscaledThumbUrl(lastRes.canvas, 120);
          batchRecentSrcs.push({
            name: outName,
            origName: f.name,
            size: blob ? blob.size : f.size,
            origSize: f.size || 0,
            type: selectedMime,
            blob: f,
            upscaledBlob: blob,
            thumbUrl: upThumb
          });
          // Brief thermal breather between batch images to prevent GPU throttling
          if (i < batchFiles.length - 1) {
            await new Promise((r) => setTimeout(r, 35));
          }
        }
        batchOutputItems = batchRecentSrcs.slice();
        batchZipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
        upscaledCanvas = lastRes.canvas;
        const elapsed = ((performance.now() - startMs) / 1000).toFixed(1);
        updateTimers();
        if (window.recordRecentFile) {
          window.recordRecentFile(
            `AI Upscale Batch (${batchFiles.length} files)`,
            batchZipBlob.size,
            'application/zip',
            0,
            0,
            'batch',
            batchZipBlob,
            batchRecentSrcs[0] ? batchRecentSrcs[0].thumbUrl : null,
            'upscale',
            batchRecentSrcs,
            'upscale'
          );
        }
        const dlBtn = document.getElementById('web-upscale-download-btn');
        if (dlBtn) {
          dlBtn.textContent = `↓ Download Batch ZIP (${formatBytes(batchZipBlob.size)})`;
          dlBtn.style.display = 'block';
        }
        if (progText) progText.textContent = `Batch complete (${batchFiles.length} files · ${elapsed}s)`;
        refreshStatus();
        return;
      }

      imageStartMs = performance.now();
      updateTimers();
      const res = await upscaleSingleImageObj(sourceImage, (ev) => {
        if (ev.phase === 'download') {
          const mb = (ev.loaded / 1048576).toFixed(1);
          const tot = ev.total ? ` / ${(ev.total / 1048576).toFixed(1)} MB` : ' MB';
          if (progBar) progBar.style.width = `${ev.percent}%`;
          if (progPct) progPct.textContent = `${ev.percent}%`;
          if (progText) progText.textContent = `Downloading model (${mb}${tot})...`;
        } else if (ev.phase === 'init') {
          if (progText) progText.textContent = ev.message || 'Compiling AI graph...';
        } else if (ev.phase === 'infer') {
          if (progBar) progBar.style.width = `${ev.percent}%`;
          if (progPct) progPct.textContent = `${ev.percent}%`;
          if (progText) progText.textContent = `Upscaling (${ev.backend.toUpperCase()}) · Tile ${ev.tile}/${ev.totalTiles}`;
        }
      });

      upscaledCanvas = res.canvas;
      const outBlob = await new Promise((r) => upscaledCanvas.toBlob(r, selectedMime, selectedQuality));
      const previewBlob = await new Promise((r) => upscaledCanvas.toBlob(r, 'image/jpeg', 0.92));
      const previewUrl = previewBlob ? URL.createObjectURL(previewBlob) : '';
      const elapsed = ((performance.now() - startMs) / 1000).toFixed(1);

      const afterImg = document.getElementById('web-upscale-after-img');
      const afterWrap = document.getElementById('web-upscale-after-wrap');
      const divider = document.getElementById('web-upscale-divider');
      const tagAfter = document.getElementById('web-upscale-tag-after');
      const dlBtn = document.getElementById('web-upscale-download-btn');
      const applyBtn = document.getElementById('web-upscale-apply-btn');
      const hudSaveBtn = document.getElementById('web-upscale-hud-save-btn');
      const viewTag = document.getElementById('web-upscale-viewing-tag');

      if (afterImg && previewUrl) afterImg.src = previewUrl;
      if (afterWrap) afterWrap.style.display = 'block';
      if (divider) divider.style.display = 'block';
      if (tagAfter) {
        tagAfter.style.display = 'inline-block';
        tagAfter.textContent = `${selectedScale}× (${res.width}×${res.height})`;
      }
      if (dlBtn) {
        dlBtn.textContent = `↓ Download (${formatBytes(outBlob ? outBlob.size : 0)})`;
        dlBtn.style.display = 'block';
      }
      if (applyBtn) applyBtn.style.display = 'block';
      if (hudSaveBtn) hudSaveBtn.style.display = 'inline-flex';
      if (viewTag) viewTag.textContent = `${formatDims(res.width, res.height)} · ${elapsed}s`;
      setSliderPos(50);
      refreshStatus();
      saveSessionState({ upscaledBlob: outBlob, upscaledWidth: res.width, upscaledHeight: res.height });
      if (window.recordRecentFile && outBlob) {
        try {
          let origBlob = batchFiles.length === 1 ? batchFiles[0] : null;
          if (!origBlob && sourceImage && sourceImage.src) {
            origBlob = await fetch(sourceImage.src).then((r) => r.blob());
          }
          const upThumb = makeUpscaledThumbUrl(upscaledCanvas, 120);
          const outName = sourceName.replace(/\.[^.]+$/, '') + `_${selectedScale}x.${ext}`;
          const srcArr = origBlob ? [{
            name: sourceName,
            origName: sourceName,
            size: origBlob.size || 0,
            type: origBlob.type || 'image/png',
            blob: origBlob,
            upscaledBlob: outBlob,
            thumbUrl: upThumb
          }] : null;
          window.recordRecentFile(outName, outBlob.size, selectedMime, res.width, res.height, 'edit', outBlob, upThumb, 'upscale', srcArr, 'upscale');
        } catch (_) {}
      }
      if (progText) progText.textContent = `Done in ${elapsed}s! Drag slider to compare.`;
    } catch (err) {
      if (progText) progText.textContent = err && err.message ? err.message : 'Upscaling stopped.';
    } finally {
      clearInterval(timerInterval);
      updateTimers();
      isRunning = false;
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.style.display = 'block';
      }
      if (cancelBtn) cancelBtn.style.display = 'none';
    }
  };

  let folderDirHandle = null;
  let folderFileHandles = [];
  let folderName = '';
  let batchOutputItems = [];

  function isSupportedImageName(name) {
    return /\.(png|jpe?g|webp|avif|bmp)$/i.test(name || '');
  }

  function loadFolderEntries(files, dirHandle, handles, dirName) {
    if (!files.length) {
      if (window.showToast) window.showToast('No supported images found in that folder.');
      return;
    }
    folderDirHandle = dirHandle || null;
    folderFileHandles = handles || [];
    folderName = dirName || (dirHandle && dirHandle.name) || 'PixKit_Upscaled';
    batchOutputItems = [];
    batchFiles = files.length > 1 ? files : [];
    activeBatchIndex = 0;
    batchStatuses = {};
    updateBatchUI();
    const f = files[0];
    if (!f._previewUrl) f._previewUrl = URL.createObjectURL(f);
    loadImageIntoStage(f._previewUrl, f.name);
    const nameInput = document.getElementById('web-upscale-separate-folder-name');
    if (nameInput) nameInput.value = `${folderName}_upscaled`;
    saveSessionState();
    if (window.showToast) window.showToast(`Loaded ${files.length} image(s) from "${folderName}"`);
  }

  window.selectWebUpscaleFolder = async function () {
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const files = [];
        const handles = [];
        for await (const entry of dirHandle.values()) {
          if (entry.kind === 'file' && isSupportedImageName(entry.name)) {
            const file = await entry.getFile();
            files.push(file);
            handles.push(entry);
          }
        }
        loadFolderEntries(files, dirHandle, handles, dirHandle.name);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    const fallback = document.getElementById('web-upscale-folder-input');
    if (fallback) fallback.click();
  };

  window.handleWebUpscaleFolderInput = function (input) {
    const raw = input && input.files ? Array.from(input.files) : [];
    const files = raw.filter(f => isSupportedImageName(f.name) || (f.type && f.type.startsWith('image/')));
    const rel = files[0] && files[0].webkitRelativePath ? files[0].webkitRelativePath.split('/')[0] : 'PixKit_Upscaled';
    loadFolderEntries(files, null, [], rel);
    if (input) input.value = '';
  };

  async function collectSingleOutputItem() {
    if (batchOutputItems.length) return batchOutputItems;
    if (!upscaledCanvas) return [];
    const ext = selectedMime === 'image/jpeg' ? 'jpg' : (selectedMime === 'image/webp' ? 'webp' : 'png');
    const outName = sourceName.replace(/\.[^.]+$/, '') + `_${selectedScale}x.${ext}`;
    const blob = await new Promise((r) => upscaledCanvas.toBlob(r, selectedMime, selectedQuality));
    return blob ? [{ name: outName, origName: sourceName, upscaledBlob: blob }] : [];
  }

  async function writeItemsToDirectory(targetDir, items, useOriginalName) {
    let written = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || !it.upscaledBlob) continue;
      const targetName = useOriginalName ? (it.origName || it.name) : it.name;
      const fh = await targetDir.getFileHandle(targetName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(it.upscaledBlob);
      await writable.close();
      written++;
    }
    return written;
  }

  window.openWebUpscaleSaveModal = function () {
    const modal = document.getElementById('web-upscale-folder-save-modal');
    if (modal) modal.classList.add('is-open');
  };

  window.closeWebUpscaleSaveModal = function () {
    const modal = document.getElementById('web-upscale-folder-save-modal');
    if (modal) modal.classList.remove('is-open');
  };

  window.toggleWebUpscaleSeparateBox = function () {
    const box = document.getElementById('web-upscale-separate-folder-box');
    const card = document.getElementById('web-upscale-opt-separate');
    if (!box) return;
    const opening = !box.classList.contains('is-open');
    box.classList.toggle('is-open', opening);
    if (card) card.classList.toggle('active', opening);
  };

  window.saveWebUpscaleSeparateFolder = async function () {
    const items = await collectSingleOutputItem();
    if (!items.length) return;
    const rawName = (document.getElementById('web-upscale-separate-folder-name')?.value || '').trim();
    const targetName = (rawName || `${folderName || 'PixKit'}_upscaled`).replace(/[\\/:"*?<>|]/g, '_');
    const locMode = document.getElementById('web-upscale-separate-location')?.value || 'default';
    try {
      if (typeof window.showDirectoryPicker !== 'function') {
        window.downloadWebUpscaleZipFallback();
        return;
      }
      let parentDir = null;
      if (locMode === 'default' && folderDirHandle) {
        parentDir = folderDirHandle;
      } else {
        parentDir = await window.showDirectoryPicker({
          mode: 'readwrite',
          startIn: folderDirHandle || 'downloads'
        });
      }
      const subDir = await parentDir.getDirectoryHandle(targetName, { create: true });
      const count = await writeItemsToDirectory(subDir, items, false);
      window.closeWebUpscaleSaveModal();
      if (window.showToast) window.showToast(`✓ Saved ${count} image(s) to "${parentDir.name}/${targetName}"`);
      if (window.PixKitRemote && typeof window.PixKitRemote.trackToolCompletion === 'function') {
        window.PixKitRemote.trackToolCompletion('upscale');
      }
    } catch (err) {
      if (err && err.name !== 'AbortError' && window.showToast) {
        window.showToast('Could not save folder: ' + (err.message || err));
      }
    }
  };

  window.saveWebUpscaleExistingFolder = async function () {
    const items = await collectSingleOutputItem();
    if (!items.length) return;
    try {
      const targetDir = folderDirHandle || (typeof window.showDirectoryPicker === 'function' ? await window.showDirectoryPicker({ mode: 'readwrite' }) : null);
      if (!targetDir) {
        window.downloadWebUpscaleZipFallback();
        return;
      }
      const count = await writeItemsToDirectory(targetDir, items, false);
      window.closeWebUpscaleSaveModal();
      if (window.showToast) window.showToast(`✓ Saved ${count} upscaled image(s) into "${targetDir.name}"`);
      if (window.PixKitRemote && typeof window.PixKitRemote.trackToolCompletion === 'function') {
        window.PixKitRemote.trackToolCompletion('upscale');
      }
    } catch (err) {
      if (err && err.name !== 'AbortError' && window.showToast) {
        window.showToast('Could not write to folder: ' + (err.message || err));
      }
    }
  };

  window.replaceWebUpscaleOriginals = async function () {
    const items = await collectSingleOutputItem();
    if (!items.length) return;
    if (!confirm(`Replace ${items.length} original image(s) in "${folderName || 'selected folder'}" with the upscaled versions?`)) return;
    try {
      if (folderFileHandles.length === items.length) {
        for (let i = 0; i < items.length; i++) {
          const writable = await folderFileHandles[i].createWritable();
          await writable.write(items[i].upscaledBlob);
          await writable.close();
        }
      } else {
        const targetDir = folderDirHandle || (typeof window.showDirectoryPicker === 'function' ? await window.showDirectoryPicker({ mode: 'readwrite' }) : null);
        if (!targetDir) {
          window.downloadWebUpscaleZipFallback();
          return;
        }
        await writeItemsToDirectory(targetDir, items, true);
      }
      window.closeWebUpscaleSaveModal();
      if (window.showToast) window.showToast(`✓ Replaced ${items.length} original image(s)`);
      if (window.PixKitRemote && typeof window.PixKitRemote.trackToolCompletion === 'function') {
        window.PixKitRemote.trackToolCompletion('upscale');
      }
    } catch (err) {
      if (err && err.name !== 'AbortError' && window.showToast) {
        window.showToast('Could not replace originals: ' + (err.message || err));
      }
    }
  };

  window.downloadWebUpscaleZipFallback = function () {
    if (batchZipBlob) {
      const url = URL.createObjectURL(batchZipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pixkit_upscaled_${selectedScale}x.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (window.PixKitRemote && typeof window.PixKitRemote.trackToolCompletion === 'function') {
        window.PixKitRemote.trackToolCompletion('upscale');
      }
      return;
    }
    if (!upscaledCanvas) return;
    const ext = selectedMime === 'image/jpeg' ? 'jpg' : (selectedMime === 'image/webp' ? 'webp' : 'png');
    const outName = sourceName.replace(/\.[^.]+$/, '') + `_${selectedScale}x.${ext}`;
    upscaledCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = outName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (window.PixKitRemote && typeof window.PixKitRemote.trackToolCompletion === 'function') {
        window.PixKitRemote.trackToolCompletion('upscale');
      }
    }, selectedMime, selectedQuality);
  };

  window.downloadWebUpscaled = function () {
    if (folderDirHandle || folderName) {
      window.openWebUpscaleSaveModal();
      return;
    }
    window.downloadWebUpscaleZipFallback();
  };

  window.getWebUpscaleHandoffPayload = async function () {
    if (batchZipBlob) {
      return { blob: batchZipBlob, name: 'pixkit_upscaled_batch.zip', toolId: 'upscale', isBatch: true, count: batchFiles.length || 1 };
    }
    if (batchFiles.length > 1 && window.JSZip) {
      const zip = new window.JSZip();
      for (const f of batchFiles) zip.file(f.name, f);
      const zb = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      return { blob: zb, name: 'pixkit_upscale_queue.zip', toolId: 'upscale', isBatch: true, count: batchFiles.length };
    }
    if (upscaledCanvas) {
      const blob = await new Promise((r) => upscaledCanvas.toBlob(r, selectedMime, selectedQuality));
      if (blob) return { blob, name: sourceName || 'upscaled.png', toolId: 'upscale', isBatch: false, count: 1 };
    }
    if (batchFiles.length === 1) {
      return { blob: batchFiles[0], name: batchFiles[0].name, toolId: 'upscale', isBatch: false, count: 1 };
    }
    if (sourceImage && sourceImage.src) {
      const blob = await fetch(sourceImage.src).then((r) => r.blob());
      return { blob, name: sourceName || 'image.png', toolId: 'upscale', isBatch: false, count: 1 };
    }
    return null;
  };

  window.handleWebUpscaleZipFile = async function (zipFile) {
    if (!zipFile || !window.JSZip) return;
    try {
      const zip = await window.JSZip.loadAsync(zipFile);
      const files = [];
      for (const [k, entry] of Object.entries(zip.files)) {
        if (entry.dir || k.startsWith('__MACOSX') || k.endsWith('.DS_Store')) continue;
        if (!isSupportedImageName(k)) continue;
        const b = await entry.async('blob');
        const name = k.split('/').pop();
        files.push(new File([b], name, { type: b.type || 'image/png' }));
      }
      if (files.length) {
        loadFolderEntries(files, null, [], zipFile.name.replace(/\.zip$/i, ''));
      }
    } catch (_) {}
  };

  window.applyWebUpscaledToStudio = function () {
    if (!upscaledCanvas) return;
    upscaledCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        window.activeImage = img;
        window.currentImageObj = img;
        window.activeFileName = sourceName.replace(/\.[^.]+$/, '') + `_${selectedScale}x.png`;
        if (window.showToast) window.showToast('✓ Upscaled image applied to Studio!');
        if (window.showView) window.showView('edit');
      };
      img.src = url;
    }, 'image/png');
  };
})();
