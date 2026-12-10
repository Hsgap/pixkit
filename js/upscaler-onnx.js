/**
 * PixKit Web AI Image Upscaler Engine (ONNX Runtime Web: WebGPU + WASM)
 * 100% client-side, IndexedDB model caching, tiled inference, 2x / 3x / 4x output.
 */
(function () {
  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.webgpu.min.js';
  const ORT_WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const IDB_NAME = 'pixkit_onnx_models_v1';
  const IDB_STORE = 'models';

  const MODELS = {
    'realesrgan-fast': {
      id: 'realesrgan-fast',
      name: 'RealESRGAN Fast (FP16)',
      badge: 'FAST · ~5 MB',
      sizeLabel: '~4.9 MB',
      tileSize: 128,
      pad: 4,
      scale: 4,
      fp16: true,
      desc: 'Fast lightweight super-resolution — downloads in seconds, great for quick 2×–4× boosts.',
      url: 'https://huggingface.co/Jamesb040/realesrganfp16-onnx-5mb/resolve/main/model.onnx'
    },
    'realesrgan-x4plus': {
      id: 'realesrgan-x4plus',
      name: 'RealESRGAN-x4plus',
      badge: 'FLAGSHIP · ~67 MB',
      sizeLabel: '~67 MB',
      tileSize: 128,
      pad: 6,
      scale: 4,
      desc: 'Full 23-block RRDBNet for maximum photo detail, restoration & crisp edges.',
      url: 'https://huggingface.co/bukuroo/RealESRGAN-ONNX/resolve/main/real-esrgan-x4plus-128.onnx'
    },
    'realesr-anime': {
      id: 'realesr-anime',
      name: 'RealESR-Anime v3',
      badge: 'ANIME / 2D · ~2.5 MB',
      sizeLabel: '~2.5 MB',
      tileSize: 256,
      pad: 6,
      scale: 4,
      desc: 'Ultra-clean line art, illustrations, 2D graphics, logos & anime frames.',
      url: 'https://huggingface.co/Tomoali/realesr-animevideov3-onnx/resolve/main/animevideov3_nchw_256x256_fp32.onnx'
    }
  };

  let ortLoadPromise = null;
  const sessionCache = new Map();
  let cancelRequested = false;

  // Precomputed IEEE-754 float16 <-> uint8 lookup tables (O(1) per pixel, zero math in loop)
  function floatToHalfBits(val) {
    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = val;
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    let mant = x & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      mant = (mant | 0x00800000) >>> (1 - exp);
      return sign | ((mant + 0x1000) >>> 13);
    }
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
  }

  const U8_TO_F16 = new Uint16Array(256);
  for (let i = 0; i < 256; i++) U8_TO_F16[i] = floatToHalfBits(i / 255);

  let F16_TO_U8 = null;
  function getF16ToU8Table() {
    if (F16_TO_U8) return F16_TO_U8;
    F16_TO_U8 = new Uint8Array(65536);
    for (let h = 0; h < 65536; h++) {
      const s = (h & 0x8000) ? -1 : 1;
      const e = (h >>> 10) & 0x1f;
      const m = h & 0x03ff;
      let val;
      if (e === 0) {
        val = s * Math.pow(2, -14) * (m / 1024);
      } else if (e === 31) {
        val = m ? 0 : (s > 0 ? 1 : 0);
      } else {
        val = s * Math.pow(2, e - 15) * (1 + m / 1024);
      }
      const u = val <= 0 ? 0 : (val >= 1 ? 255 : Math.round(val * 255));
      F16_TO_U8[h] = u;
    }
    return F16_TO_U8;
  }

  function openModelDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function getCachedModel(id) {
    try {
      const db = await openModelDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  async function setCachedModel(id, buffer) {
    try {
      const db = await openModelDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).put(buffer, id);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (_) {}
  }

  async function ensureOrtLoaded() {
    if (window.ort) return window.ort;
    if (!ortLoadPromise) {
      ortLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = ORT_CDN;
        script.async = true;
        script.onload = () => {
          if (window.ort && window.ort.env && window.ort.env.wasm) {
            window.ort.env.wasm.wasmPaths = ORT_WASM_PATH;
          }
          resolve(window.ort);
        };
        script.onerror = () => reject(new Error('Failed to load ONNX Runtime Web from CDN.'));
        document.head.appendChild(script);
      });
    }
    return ortLoadPromise;
  }

  async function detectWebGPU() {
    if (!navigator.gpu) return { supported: false, label: 'WASM CPU Mode' };
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return { supported: false, label: 'WASM CPU Mode' };
      const name = (adapter.info && (adapter.info.description || adapter.info.architecture)) || 'WebGPU Ready';
      return { supported: true, label: name };
    } catch (_) {
      return { supported: false, label: 'WASM CPU Mode' };
    }
  }

  async function fetchModelBuffer(modelId, onProgress) {
    const model = MODELS[modelId];
    if (!model) throw new Error('Unknown model: ' + modelId);
    const cached = await getCachedModel(modelId);
    if (cached && cached.byteLength > 100000) {
      return cached;
    }

    const resp = await fetch(model.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${model.name}`);
    const total = Number(resp.headers.get('content-length') || 0);
    const reader = resp.body ? resp.body.getReader() : null;
    let buf;
    if (reader) {
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        if (onProgress) {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 50;
          onProgress({ phase: 'download', percent: pct, loaded, total });
        }
      }
      const merged = new Uint8Array(loaded);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      buf = merged.buffer;
    } else {
      buf = await resp.arrayBuffer();
    }
    await setCachedModel(modelId, buf);
    return buf;
  }

  async function getSession(modelId, preferWebGPU, onProgress) {
    const gpuInfo = await detectWebGPU();
    const useGpu = !!preferWebGPU && gpuInfo.supported;
    const cacheKey = `${modelId}:${useGpu ? 'webgpu' : 'wasm'}`;
    if (sessionCache.has(cacheKey)) {
      return { session: sessionCache.get(cacheKey), backend: useGpu ? 'webgpu' : 'wasm' };
    }

    const ort = await ensureOrtLoaded();
    const modelBuffer = await fetchModelBuffer(modelId, onProgress);
    if (onProgress) onProgress({ phase: 'init', percent: 99, message: 'Compiling AI graph...' });

    let session = null;
    let backend = useGpu ? 'webgpu' : 'wasm';
    try {
      session = await ort.InferenceSession.create(modelBuffer, {
        executionProviders: useGpu ? ['webgpu', 'wasm'] : ['wasm'],
        graphOptimizationLevel: 'all'
      });
    } catch (err) {
      if (useGpu) {
        backend = 'wasm';
        session = await ort.InferenceSession.create(modelBuffer, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
      } else {
        throw err;
      }
    }
    sessionCache.set(cacheKey, session);
    return { session, backend };
  }

  async function upscaleCanvas(sourceCanvas, options = {}, onProgress) {
    cancelRequested = false;
    const modelId = options.modelId || 'realesrgan-fast';
    const targetScale = options.scale || 4;
    const preferWebGPU = options.preferWebGPU !== false;
    const model = MODELS[modelId] || MODELS['realesrgan-fast'];

    const { session, backend } = await getSession(modelId, preferWebGPU, onProgress);
    const ort = window.ort;

    const modelScale = model.scale || 4;
    // Guard against browser canvas / OOM tab crashes on very large photos
    const MAX_OUT_DIM = 8192;
    const MAX_OUT_PIXELS = 48000000;
    let workCanvas = sourceCanvas;
    let srcW = sourceCanvas.width;
    let srcH = sourceCanvas.height;
    const estOutW = srcW * modelScale;
    const estOutH = srcH * modelScale;
    const dimRatio = Math.min(1, MAX_OUT_DIM / estOutW, MAX_OUT_DIM / estOutH);
    const pixRatio = estOutW * estOutH > MAX_OUT_PIXELS ? Math.sqrt(MAX_OUT_PIXELS / (estOutW * estOutH)) : 1;
    const safeRatio = Math.min(dimRatio, pixRatio);
    if (safeRatio < 1) {
      const safeW = Math.max(1, Math.floor(srcW * safeRatio));
      const safeH = Math.max(1, Math.floor(srcH * safeRatio));
      const tmp = document.createElement('canvas');
      tmp.width = safeW;
      tmp.height = safeH;
      const tCtx = tmp.getContext('2d');
      tCtx.imageSmoothingEnabled = true;
      tCtx.imageSmoothingQuality = 'high';
      tCtx.drawImage(sourceCanvas, 0, 0, safeW, safeH);
      workCanvas = tmp;
      srcW = safeW;
      srcH = safeH;
    }

    const sCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    const srcImg = sCtx.getImageData(0, 0, srcW, srcH).data;

    const rawW = srcW * modelScale;
    const rawH = srcH * modelScale;
    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = rawW;
    rawCanvas.height = rawH;
    const rawCtx = rawCanvas.getContext('2d');
    const rawOut = rawCtx.createImageData(rawW, rawH);
    const dstData = rawOut.data;

    const tile = model.tileSize || 128;
    const pad = model.pad || 8;
    const step = Math.max(32, tile - pad * 2);
    const tilesX = Math.max(1, Math.ceil(srcW / step));
    const tilesY = Math.max(1, Math.ceil(srcH / step));
    const totalTiles = tilesX * tilesY;

    const inputNames = session.inputNames || ['input'];
    const metaMap = session.inputMetadata || {};
    const imageInputName = inputNames.find((n) => {
      const m = metaMap[n];
      return (m && Array.isArray(m.shape) && m.shape.length === 4) || !/denoise|strength|scale/i.test(n);
    }) || inputNames[0];
    const imgMeta = metaMap[imageInputName] || {};
    const useFp16Input = !!model.fp16 || imgMeta.type === 'float16';
    const hasNativeF16 = typeof Float16Array !== 'undefined';
    const extraFeeds = {};
    for (const n of inputNames) {
      if (n === imageInputName) continue;
      if (/denoise|strength/i.test(n)) {
        const m = metaMap[n] || {};
        const dims = (Array.isArray(m.shape) && m.shape.length === 0) ? [] : [1];
        const isFp16 = useFp16Input || m.type === 'float16';
        extraFeeds[n] = isFp16
          ? new ort.Tensor('float16', hasNativeF16 ? new Float16Array([0.5]) : new Uint16Array([floatToHalfBits(0.5)]), dims)
          : new ort.Tensor('float32', new Float32Array([0.5]), dims);
      }
    }
    const outputName = session.outputNames[0];
    const inputBuf = useFp16Input
      ? (hasNativeF16 ? new Float16Array(3 * tile * tile) : new Uint16Array(3 * tile * tile))
      : new Float32Array(3 * tile * tile);
    const inputTensorType = useFp16Input ? 'float16' : 'float32';
    const useU16Lookup = useFp16Input && !hasNativeF16;
    const f16ToU8 = useU16Lookup ? getF16ToU8Table() : null;
    const planeSize = tile * tile;
    const planeSize2 = planeSize * 2;
    const outTileW = tile * modelScale;
    const outPlane = outTileW * outTileW;
    const outPlane2 = outPlane * 2;
    const INV_255 = 1 / 255;

    const yieldFrame = () => new Promise((r) => setTimeout(r, 0));

    let doneTiles = 0;
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        if (cancelRequested) {
          throw new Error('Upscaling cancelled');
        }

        const x0 = tx * step;
        const y0 = ty * step;
        const x1 = Math.min(srcW, x0 + step);
        const y1 = Math.min(srcH, y0 + step);

        const padX0 = Math.max(0, x0 - pad);
        const padY0 = Math.max(0, y0 - pad);

        // Fill fixed tile x tile tensor with precomputed row offsets (fast NCHW pack)
        if (useU16Lookup) {
          for (let r = 0; r < tile; r++) {
            const sy = padY0 + r;
            const clampedY = sy < srcH ? sy : (srcH - 1);
            const srcRowBase = clampedY * srcW;
            const pRowBase = r * tile;
            for (let c = 0; c < tile; c++) {
              const sx = padX0 + c;
              const clampedX = sx < srcW ? sx : (srcW - 1);
              const idx = (srcRowBase + clampedX) * 4;
              const pIdx = pRowBase + c;
              inputBuf[pIdx] = U8_TO_F16[srcImg[idx]];
              inputBuf[planeSize + pIdx] = U8_TO_F16[srcImg[idx + 1]];
              inputBuf[planeSize2 + pIdx] = U8_TO_F16[srcImg[idx + 2]];
            }
          }
        } else {
          for (let r = 0; r < tile; r++) {
            const sy = padY0 + r;
            const clampedY = sy < srcH ? sy : (srcH - 1);
            const srcRowBase = clampedY * srcW;
            const pRowBase = r * tile;
            for (let c = 0; c < tile; c++) {
              const sx = padX0 + c;
              const clampedX = sx < srcW ? sx : (srcW - 1);
              const idx = (srcRowBase + clampedX) * 4;
              const pIdx = pRowBase + c;
              inputBuf[pIdx] = srcImg[idx] * INV_255;
              inputBuf[planeSize + pIdx] = srcImg[idx + 1] * INV_255;
              inputBuf[planeSize2 + pIdx] = srcImg[idx + 2] * INV_255;
            }
          }
        }

        const tensor = new ort.Tensor(inputTensorType, inputBuf, [1, 3, tile, tile]);
        const feeds = Object.assign({ [imageInputName]: tensor }, extraFeeds);
        const results = await session.run(feeds);
        const outTensor = results[outputName];
        const outData = outTensor.data;
        const outIsU16Fp16 = outData instanceof Uint16Array;
        const outLookup = outIsU16Fp16 ? (f16ToU8 || getF16ToU8Table()) : null;

        const cropLeft = (x0 - padX0) * modelScale;
        const cropTop = (y0 - padY0) * modelScale;
        const validW = Math.min((x1 - x0) * modelScale, rawW - x0 * modelScale);
        const validH = Math.min((y1 - y0) * modelScale, rawH - y0 * modelScale);
        const dstX = x0 * modelScale;
        const dstY = y0 * modelScale;

        // Write directly into Uint8ClampedArray (auto-clamps 0..255, zero Math.max/min/round calls)
        if (outLookup) {
          for (let r = 0; r < validH; r++) {
            const outRowBase = (cropTop + r) * outTileW + cropLeft;
            const dstRowBase = ((dstY + r) * rawW + dstX) * 4;
            for (let c = 0; c < validW; c++) {
              const oIdx = outRowBase + c;
              const dIdx = dstRowBase + c * 4;
              dstData[dIdx] = outLookup[outData[oIdx]];
              dstData[dIdx + 1] = outLookup[outData[outPlane + oIdx]];
              dstData[dIdx + 2] = outLookup[outData[outPlane2 + oIdx]];
              dstData[dIdx + 3] = 255;
            }
          }
        } else {
          for (let r = 0; r < validH; r++) {
            const outRowBase = (cropTop + r) * outTileW + cropLeft;
            const dstRowBase = ((dstY + r) * rawW + dstX) * 4;
            for (let c = 0; c < validW; c++) {
              const oIdx = outRowBase + c;
              const dIdx = dstRowBase + c * 4;
              dstData[dIdx] = (outData[oIdx] * 255 + 0.5) | 0;
              dstData[dIdx + 1] = (outData[outPlane + oIdx] * 255 + 0.5) | 0;
              dstData[dIdx + 2] = (outData[outPlane2 + oIdx] * 255 + 0.5) | 0;
              dstData[dIdx + 3] = 255;
            }
          }
        }

        if (typeof outTensor.dispose === 'function') outTensor.dispose();
        tensor.dispose();

        doneTiles++;
        if (onProgress) {
          onProgress({
            phase: 'infer',
            backend,
            tile: doneTiles,
            totalTiles,
            percent: Math.round((doneTiles / totalTiles) * 100)
          });
        }
        await yieldFrame();
      }
    }

    for (const k of Object.keys(extraFeeds)) {
      if (extraFeeds[k] && typeof extraFeeds[k].dispose === 'function') {
        extraFeeds[k].dispose();
      }
    }

    rawCtx.putImageData(rawOut, 0, 0);

    if (targetScale === 4) {
      return { canvas: rawCanvas, width: rawW, height: rawH, backend };
    }

    const outW = srcW * targetScale;
    const outH = srcH * targetScale;
    const finalCanvas = document.createElement('canvas');
    finalCanvas.width = outW;
    finalCanvas.height = outH;
    const fCtx = finalCanvas.getContext('2d');
    fCtx.imageSmoothingEnabled = true;
    fCtx.imageSmoothingQuality = 'high';
    fCtx.drawImage(rawCanvas, 0, 0, outW, outH);
    return { canvas: finalCanvas, width: outW, height: outH, backend };
  }

  async function clearModelCache() {
    sessionCache.clear();
    try {
      const db = await openModelDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).clear();
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (_) {}
  }

  window.PixKitWebUpscaler = {
    MODELS,
    detectWebGPU,
    getCachedModel,
    clearModelCache,
    upscaleCanvas,
    cancel: () => { cancelRequested = true; }
  };
})();
