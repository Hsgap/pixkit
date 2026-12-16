/**
 * PixKit AI Video Upscaler — UI controller & worker orchestrator
 * ------------------------------------------------------------------
 * Live shader preview happens on the GPU (cheap, non-blocking); the
 * entire demux → decode → upscale → encode → mux pipeline runs inside
 * a Web Worker (video-upscaler-worker.js) so the UI never freezes.
 */
(function () {
  'use strict';

  const WORKER_URL = 'js/video-upscaler-worker.js';
  const CAP_LONG_SIDE = 1280; // preview canvas only

  let worker = null;
  let sourceFile = null;
  let sourceUrl = null;
  let videoEl = null;
  let previewCanvas = null;
  let previewCtx = null;
  let previewRaf = 0;
  let previewRunning = false;
  let aiPreviewActive = false;

  let tier = 'shader';
  let scale = 2;
  let modelId = 'realesr-anime';
  let preferWebGPU = true;
  let includeAudio = true;
  let codec = 'avc';
  let running = false;
  let resultBlob = null;
  let resultParts = [];
  let resultName = 'pixkit_video_upscaled.mp4';
  let wasPlayingBeforeRun = false;

  const supported = typeof VideoDecoder !== 'undefined' &&
    typeof VideoEncoder !== 'undefined' &&
    typeof VideoFrame !== 'undefined';

  const el = (id) => document.getElementById(id);

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1048576) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1048576).toFixed(2) + ' MB';
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(s / 60);
    return m > 0 ? m + 'm ' + (s % 60) + 's' : s + 's';
  }

  function even(n) {
    const v = Math.max(2, Math.round(n));
    return v % 2 === 0 ? v : v - 1;
  }

  /* ---------------- GPU live preview (bicubic + unsharp) ----------------
   * Mirrors the worker's shader so the "after" side of the slider shows the
   * actual upscaled result instead of a plain copy of the source frame. */

  let previewGL = null;

  function createPreviewGL() {
    try {
      const canvas = new OffscreenCanvas(2, 2);
      const gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, premultipliedAlpha: false,
        preserveDrawingBuffer: true, desynchronized: true
      });
      if (!gl) return null;
      const vs = `#version 300 es
      in vec2 a_pos; out vec2 v_uv;
      void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
      const fs = `#version 300 es
      precision highp float;
      in vec2 v_uv; out vec4 outColor;
      uniform sampler2D u_tex; uniform float u_sharpen;
      vec4 cubic(float v){
        vec4 n = vec4(1.0,2.0,3.0,4.0)-v; vec4 s=n*n*n;
        float x=s.x; float y=s.y-4.0*s.x; float z=s.z-4.0*s.y+6.0*s.x; float w=6.0-x-y-z;
        return vec4(x,y,z,w)*(1.0/6.0);
      }
      vec4 textureBicubic(sampler2D tex, vec2 tc){
        vec2 ts=vec2(textureSize(tex,0)); vec2 inv=1.0/ts;
        tc=tc*ts-0.5; vec2 f=fract(tc); tc-=f;
        vec4 xc=cubic(f.x); vec4 yc=cubic(f.y);
        vec4 c=tc.xxyy+vec2(-0.5,1.5).xyxy;
        vec4 s=vec4(xc.xz+xc.yw, yc.xz+yc.yw);
        vec4 o=c+vec4(xc.yw,yc.yw)/s; o*=inv.xxyy;
        vec4 s0=texture(tex,o.xz); vec4 s1=texture(tex,o.yz);
        vec4 s2=texture(tex,o.xw); vec4 s3=texture(tex,o.yw);
        float sx=s.x/(s.x+s.y); float sy=s.z/(s.z+s.w);
        return mix(mix(s3,s2,sx),mix(s1,s0,sx),sy);
      }
      void main(){
        vec4 c=textureBicubic(u_tex,v_uv);
        vec2 tx=1.0/vec2(textureSize(u_tex,0));
        vec4 b=(texture(u_tex,v_uv+vec2(tx.x,0.0))+texture(u_tex,v_uv-vec2(tx.x,0.0))
               +texture(u_tex,v_uv+vec2(0.0,tx.y))+texture(u_tex,v_uv-vec2(0.0,tx.y)))*0.25;
        vec3 sh=c.rgb+(c.rgb-b.rgb)*u_sharpen;
        outColor=vec4(clamp(sh,0.0,1.0),c.a);
      }`;
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader');
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link');
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.useProgram(prog);
      gl.uniform1f(gl.getUniformLocation(prog, 'u_sharpen'), 1.2);
      return {
        canvas,
        draw(source, w, h) {
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
          gl.viewport(0, 0, w, h);
          gl.useProgram(prog); gl.bindVertexArray(vao); gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
          return canvas;
        }
      };
    } catch (_) { return null; }
  }


  /* ---------------- Worker management ---------------- */

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(WORKER_URL);
    worker.onmessage = (e) => handleWorkerMessage(e.data || {});
    worker.onerror = (e) => {
      onWorkerError(e.message || 'Worker failed to start');
    };
    return worker;
  }

  function onWorkerError(message) {
    running = false;
    resultParts = [];
    setRunningUI(false);
    resumePreviewAfterRun();
    const txt = el('video-upscale-progress-text');
    if (txt) txt.textContent = message;
    showNotice(message, true);
  }

  function handleWorkerMessage(msg) {
    if (msg.type === 'progress') {
      const wrap = el('video-upscale-progress-wrap');
      const bar = el('video-upscale-progress-bar');
      const pct = el('video-upscale-progress-pct');
      const txt = el('video-upscale-progress-text');
      const eta = el('video-upscale-eta');
      if (wrap) wrap.style.display = 'block';
      if (bar) bar.style.width = (msg.percent || 0) + '%';
      if (pct) pct.textContent = (msg.percent || 0) + '%';

      if (msg.phase === 'model') {
        if (txt) txt.textContent = 'Downloading AI model… ' + (msg.percent || 0) + '%';
      } else if (msg.phase === 'demux') {
        if (txt) txt.textContent = msg.message || 'Reading container…';
      } else if (msg.phase === 'infer') {
        if (txt) txt.textContent = 'Processing frame ' + (msg.processed || 0) + ' / ' + (msg.total || 0);
        if (eta && msg.eta) eta.textContent = '~' + formatTime(msg.eta) + ' left';
        else if (eta && msg.processed >= msg.total) eta.textContent = 'Finishing…';
      } else if (msg.phase === 'mux') {
        if (txt) txt.textContent = msg.message || 'Muxing…';
      } else if (msg.phase === 'done') {
        if (txt) txt.textContent = msg.message || 'Finalizing…';
        if (eta) eta.textContent = '';
      }
    } else if (msg.type === 'status') {
      const txt = el('video-upscale-progress-text');
      if (txt) txt.textContent = msg.message;
    } else if (msg.type === 'notice') {
      showNotice(msg.message, false);
    } else if (msg.type === 'error') {
      onWorkerError(msg.message);
    } else if (msg.type === 'chunk') {
      if (msg.data && msg.data.byteLength) {
        try { resultParts.push(new Blob([msg.data], { type: 'video/mp4' })); }
        catch (_) { resultParts.push(msg.data); }
      }
    } else if (msg.type === 'done') {
      finishSuccess(msg);
    } else if (msg.type === 'previewResult') {
      drawBitmap(msg.bitmap);
    }
  }

  /* ---------------- Capability UI ---------------- */

  function applyCapability() {
    const warning = el('video-upscale-capability-note');
    const runBtn = el('video-upscale-run-btn');
    if (!supported) {
      if (warning) {
        warning.style.display = 'block';
        warning.innerHTML = '<strong>WebCodecs not available.</strong> This browser can’t decode/encode video on-device. Please use <strong>Chrome</strong> or <strong>Edge</strong> (desktop) for AI video upscaling.';
      }
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.textContent = 'Unsupported browser';
      }
    } else {
      if (warning) warning.style.display = 'none';
    }
  }

  function showNotice(message, isError) {
    const note = el('video-upscale-notice');
    if (!note) return;
    note.style.display = 'block';
    note.textContent = message;
    note.style.borderColor = isError ? '#d9534f' : 'var(--accent-lime-border)';
    note.style.color = isError ? '#d9534f' : 'var(--ink)';
  }

  function clearNotice() {
    const note = el('video-upscale-notice');
    if (note) note.style.display = 'none';
  }

  /* ---------------- File loading + preview ---------------- */

  function loadVideoFile(file) {
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|m4v|webm|mov|mkv)$/i.test(file.name)) {
      showNotice('Please choose a video file (MP4, WebM, MOV).', true);
      return;
    }
    clearNotice();
    resultBlob = null;
    stopPreview();

    sourceFile = file;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = URL.createObjectURL(file);
    resultName = file.name.replace(/\.[^.]+$/, '') + '_' + scale + 'x.mp4';

    const empty = el('video-upscale-empty-state');
    const stage = el('video-upscale-stage');
    const dl = el('video-upscale-download-btn');
    if (empty) empty.style.display = 'none';
    if (stage) stage.style.display = 'flex';
    if (dl) dl.style.display = 'none';
    const hudDl = el('video-upscale-hud-download-btn');
    if (hudDl) hudDl.style.display = 'none';
    const aiPrev = el('video-upscale-ai-preview-btn');
    if (aiPrev) aiPrev.style.display = tier === 'ai' ? 'block' : 'none';

    videoEl = el('video-upscale-video');
    if (!videoEl) return;
    videoEl.src = sourceUrl;
    videoEl.muted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;

    const onMeta = () => {
      const w = videoEl.videoWidth || 0;
      const h = videoEl.videoHeight || 0;
      setupPreviewCanvas(w, h);
      updateEstimate();
      updateFileName(file.name);
      videoEl.play().catch(() => {});
      startPreview();
    };
    videoEl.addEventListener('loadedmetadata', onMeta, { once: true });
  }

  function setupPreviewCanvas(w, h) {
    previewCanvas = el('video-upscale-canvas');
    if (!previewCanvas || !w || !h) return;
    const outW = Math.min(CAP_LONG_SIDE, even(w * scale));
    const ratio = outW / (w * scale);
    previewCanvas.width = even(w * scale * ratio);
    previewCanvas.height = even(h * scale * ratio);
    previewCtx = previewCanvas.getContext('2d', { alpha: false });
    previewCtx.imageSmoothingEnabled = true;
    previewCtx.imageSmoothingQuality = 'medium';
    if (!previewGL) previewGL = createPreviewGL();
    setSliderPos(50);
  }

  function startPreview() {
    stopPreview();
    previewRunning = true;
    aiPreviewActive = false;
    let lastDraw = 0;
    const loop = (t) => {
      if (!previewRunning) return;
      // Throttle the on-screen preview to ~30fps so it can't starve the UI
      // while the worker is busy decoding/encoding.
      if (!aiPreviewActive && videoEl && previewCtx && videoEl.readyState >= 2 && (t - lastDraw) >= 33) {
        lastDraw = t;
        try {
          const glc = previewGL && previewGL.draw(videoEl, previewCanvas.width, previewCanvas.height);
          if (glc) previewCtx.drawImage(glc, 0, 0, previewCanvas.width, previewCanvas.height);
          else previewCtx.drawImage(videoEl, 0, 0, previewCanvas.width, previewCanvas.height);
        } catch (_) {}
      }
      previewRaf = requestAnimationFrame(loop);
    };
    previewRaf = requestAnimationFrame(loop);
  }

  function pausePreviewForRun() {
    wasPlayingBeforeRun = !!(videoEl && !videoEl.paused);
    stopPreview();
    if (videoEl) { try { videoEl.pause(); } catch (_) {} }
  }

  function resumePreviewAfterRun() {
    if (!sourceFile || !videoEl) return;
    startPreview();
    if (wasPlayingBeforeRun) { try { videoEl.play().catch(() => {}); } catch (_) {} }
    wasPlayingBeforeRun = false;
  }

  function stopPreview() {
    previewRunning = false;
    if (previewRaf) cancelAnimationFrame(previewRaf);
    previewRaf = 0;
  }

  function drawBitmap(bitmap) {
    if (!bitmap) return;
    if (!previewCanvas) previewCanvas = el('video-upscale-canvas');
    const maxW = CAP_LONG_SIDE;
    const bW = bitmap.width;
    const bH = bitmap.height;
    const ratio = Math.min(1, maxW / bW);
    previewCanvas.width = even(bW * ratio);
    previewCanvas.height = even(bH * ratio);
    previewCtx = previewCanvas.getContext('2d', { alpha: false });
    previewCtx.imageSmoothingEnabled = true;
    previewCtx.imageSmoothingQuality = 'high';
    previewCtx.drawImage(bitmap, 0, 0, previewCanvas.width, previewCanvas.height);
    try { bitmap.close(); } catch (_) {}
    aiPreviewActive = true;
    setSliderPos(50);
    const tag = el('video-upscale-tag-after');
    if (tag) tag.textContent = 'AI PREVIEW';
  }

  function updateFileName(name) {
    const strip = el('video-upscale-file-name');
    if (strip) strip.textContent = name;
  }

  function updateEstimate() {
    const est = el('video-upscale-est-dims');
    const meta = el('video-upscale-source-meta');
    if (!videoEl) return;
    const w = videoEl.videoWidth || 0;
    const h = videoEl.videoHeight || 0;
    const dur = isFinite(videoEl.duration) ? videoEl.duration : 0;
    if (est) {
      if (w && h) {
        let ow = even(w * scale);
        let oh = even(h * scale);
        const longSide = Math.max(ow, oh);
        if (longSide > 3840) {
          const shrink = 3840 / longSide;
          ow = even(ow * shrink);
          oh = even(oh * shrink);
        }
        const br = Math.min(ow * oh * 30 * 0.08, 24000000);
        const estBytes = dur ? (br / 8) * dur : 0;
        est.textContent = w + '×' + h + ' → ' + ow + '×' + oh + ' px' + (estBytes ? ' · ~' + formatBytes(estBytes) : '');
      } else {
        est.textContent = '—';
      }
    }
    if (meta) {
      meta.textContent = (sourceFile ? formatBytes(sourceFile.size) : '') + (dur ? ' · ' + formatTime(dur) : '');
    }
    if (sourceNameEl()) sourceNameEl().textContent = videoEl ? (videoEl.videoWidth + ' × ' + videoEl.videoHeight + ' px') : '';
  }

  function sourceNameEl() {
    return el('video-upscale-viewing-tag');
  }

  /* ---------------- Compare slider ---------------- */

  function setSliderPos(pct) {
    const clamped = Math.max(2, Math.min(98, pct));
    const after = el('video-upscale-after-wrap');
    const divider = el('video-upscale-divider');
    if (after) after.style.clipPath = 'inset(0 0 0 ' + clamped + '%)';
    if (divider) divider.style.left = clamped + '%';
  }

  function bindSlider() {
    const stage = el('video-upscale-stage');
    const divider = el('video-upscale-divider');
    if (!stage || stage.dataset.sliderBound) return;
    stage.dataset.sliderBound = '1';
    let dragging = false;
    const update = (clientX) => {
      const rect = stage.getBoundingClientRect();
      if (!rect.width) return;
      setSliderPos(((clientX - rect.left) / rect.width) * 100);
    };
    stage.addEventListener('pointerdown', (e) => {
      dragging = true;
      if (e.target !== divider) update(e.clientX);
      e.preventDefault();
    });
    window.addEventListener('pointermove', (e) => { if (dragging) update(e.clientX); });
    window.addEventListener('pointerup', () => { dragging = false; });
  }

  /* ---------------- Settings setters ---------------- */

  window.setVideoTier = function (nextTier, btn) {
    tier = nextTier === 'ai' ? 'ai' : 'shader';
    document.querySelectorAll('.video-tier-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    const aiOptions = el('video-upscale-ai-options');
    if (aiOptions) aiOptions.style.display = tier === 'ai' ? 'block' : 'none';
    const aiPrev = el('video-upscale-ai-preview-btn');
    if (aiPrev) aiPrev.style.display = tier === 'ai' && sourceFile ? 'block' : 'none';
    updateEstimate();
  };

  window.setVideoScale = function (nextScale, btn) {
    scale = Number(nextScale) || 2;
    document.querySelectorAll('.video-scale-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    if (videoEl && videoEl.videoWidth) setupPreviewCanvas(videoEl.videoWidth, videoEl.videoHeight);
    if (sourceFile) resultName = sourceFile.name.replace(/\.[^.]+$/, '') + '_' + scale + 'x.mp4';
    updateEstimate();
  };

  window.setVideoModel = function (id, btn) {
    modelId = id;
    document.querySelectorAll('.video-model-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  };

  window.setVideoBackend = function (useGpu, btn) {
    preferWebGPU = !!useGpu;
    document.querySelectorAll('.video-backend-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  };

  window.setVideoAudio = function (on, btn) {
    includeAudio = !!on;
    document.querySelectorAll('.video-audio-btn').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  };

  /* ---------------- File inputs ---------------- */

  window.handleVideoUpscaleFile = function (input) {
    const files = input && input.files ? Array.from(input.files) : [];
    if (files.length) loadVideoFile(files[0]);
  };

  window.handleVideoUpscaleDrop = function (e) {
    e.preventDefault();
    const dz = el('video-upscale-empty-state');
    if (dz) dz.style.borderColor = '';
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    const video = files.find((f) => f.type.startsWith('video/') || /\.(mp4|m4v|webm|mov|mkv)$/i.test(f.name));
    if (video) loadVideoFile(video);
    else showNotice('Please drop a video file (MP4, WebM, MOV).', true);
  };

  /* ---------------- AI single-frame preview ---------------- */

  window.previewVideoAIFrame = function () {
    if (!supported || !videoEl || !sourceFile) return;
    try {
      const frame = new VideoFrame(videoEl);
      ensureWorker().postMessage({
        type: 'preview',
        frame,
        settings: { tier: 'ai', modelId, preferWebGPU, scale }
      }, [frame]);
      showNotice('Generating AI preview for the current frame…', false);
    } catch (err) {
      showNotice('Could not capture a frame: ' + (err.message || err), true);
    }
  };

  /* ---------------- Run / cancel / download ---------------- */

  function setRunningUI(isRunning) {
    const runBtn = el('video-upscale-run-btn');
    const cancelBtn = el('video-upscale-cancel-btn');
    const dlBtn = el('video-upscale-download-btn');
    if (runBtn) {
      runBtn.disabled = isRunning;
      runBtn.textContent = isRunning ? 'Upscaling…' : '✦ Upscale Video';
    }
    if (cancelBtn) cancelBtn.style.display = isRunning ? 'block' : 'none';
    if (dlBtn) dlBtn.style.display = !isRunning && resultBlob ? 'block' : 'none';
  }

  window.runVideoUpscale = async function () {
    if (running) return;
    if (!sourceFile) {
      const pick = el('video-upscale-file-input');
      if (pick) pick.click();
      return;
    }
    if (!supported) {
      showNotice('WebCodecs is not supported in this browser. Use Chrome or Edge.', true);
      return;
    }

    running = true;
    resultBlob = null;
    resultParts = [];
    pausePreviewForRun();
    clearNotice();
    setRunningUI(true);
    const wrap = el('video-upscale-progress-wrap');
    const bar = el('video-upscale-progress-bar');
    const pct = el('video-upscale-progress-pct');
    const txt = el('video-upscale-progress-text');
    if (wrap) wrap.style.display = 'block';
    if (bar) bar.style.width = '0%';
    if (pct) pct.textContent = '0%';
    if (txt) txt.textContent = 'Preparing…';

    try {
      const buffer = await sourceFile.arrayBuffer();
      ensureWorker().postMessage({
        type: 'process',
        file: buffer,
        settings: {
          tier,
          scale,
          modelId,
          preferWebGPU,
          includeAudio,
          codec,
          fps: 30
        }
      }, [buffer]);
    } catch (err) {
      running = false;
      setRunningUI(false);
      onWorkerError((err && err.message) || String(err));
    }
  };

  function captureThumbnail() {
    try {
      if (previewCanvas && previewCanvas.width && previewCanvas.height) {
        const maxDim = 160;
        const s = Math.min(1, maxDim / Math.max(previewCanvas.width, previewCanvas.height));
        const w = Math.max(1, Math.round(previewCanvas.width * s));
        const h = Math.max(1, Math.round(previewCanvas.height * s));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(previewCanvas, 0, 0, w, h);
        return c.toDataURL('image/jpeg', 0.72);
      }
    } catch (_) {}
    return null;
  }

  // Save the finished video into the shared Recent Files library so it shows
  // up in the Recent Files page like other upscaled results.
  function recordVideoResult(msg) {
    if (!resultBlob || !sourceFile || typeof window.recordRecentFile !== 'function') return;
    // Don't push huge files into the Recent Files blob store (keeps quota safe).
    if (resultBlob.size > 200 * 1024 * 1024) return;
    try {
      window.recordRecentFile(
        resultName,
        resultBlob.size,
        'video/mp4',
        msg.width || 0,
        msg.height || 0,
        'video',
        resultBlob,
        captureThumbnail(),
        'video-upscale',
        null,
        'upscale'
      );
    } catch (_) {}
  }

  function finishSuccess(msg) {
    running = false;
    try {
      resultBlob = msg.streamed
        ? new Blob(resultParts, { type: msg.mime || 'video/mp4' })
        : new Blob([msg.buffer], { type: msg.mime || 'video/mp4' });
    } catch (_) {
      resultBlob = msg.buffer ? new Blob([msg.buffer], { type: msg.mime || 'video/mp4' }) : null;
    }
    resultParts = [];
    setRunningUI(false);
    resumePreviewAfterRun();

    const dlBtn = el('video-upscale-download-btn');
    if (dlBtn) {
      dlBtn.textContent = '↓ Download MP4 (' + formatBytes(resultBlob.size) + ')';
      dlBtn.style.display = 'block';
    }
    const hudDl = el('video-upscale-hud-download-btn');
    if (hudDl) hudDl.style.display = 'inline-flex';
    const txt = el('video-upscale-progress-text');
    if (txt) txt.textContent = 'Done — ' + (msg.frames || 0) + ' frames · ' + (msg.width) + '×' + (msg.height) + (msg.hasAudio ? ' · audio kept' : '');
    const bar = el('video-upscale-progress-bar');
    if (bar) bar.style.width = '100%';
    const pct = el('video-upscale-progress-pct');
    if (pct) pct.textContent = '100%';
    recordVideoResult(msg);
  }

  window.cancelVideoUpscale = function () {
    if (worker) worker.postMessage({ type: 'cancel' });
    const txt = el('video-upscale-progress-text');
    if (txt) txt.textContent = 'Cancelling…';
  };

  window.downloadVideoUpscaled = function () {
    if (!resultBlob) return;
    const url = URL.createObjectURL(resultBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = resultName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  window.exitVideoUpscale = function () {
    if (running) return;
    stopPreview();
    sourceFile = null;
    resultBlob = null;
    resultParts = [];
    if (sourceUrl) { URL.revokeObjectURL(sourceUrl); sourceUrl = null; }
    const empty = el('video-upscale-empty-state');
    const stage = el('video-upscale-stage');
    const dl = el('video-upscale-download-btn');
    const wrap = el('video-upscale-progress-wrap');
    const input = el('video-upscale-file-input');
    if (empty) empty.style.display = 'flex';
    if (stage) stage.style.display = 'none';
    if (dl) dl.style.display = 'none';
    const hudDl = el('video-upscale-hud-download-btn');
    if (hudDl) hudDl.style.display = 'none';
    const aiPrev = el('video-upscale-ai-preview-btn');
    if (aiPrev) aiPrev.style.display = 'none';
    if (wrap) wrap.style.display = 'none';
    if (input) input.value = '';
    if (videoEl) { try { videoEl.removeAttribute('src'); videoEl.load(); } catch (_) {} }
    clearNotice();
  };

  window.toggleVideoPlayback = function () {
    if (!videoEl) return;
    if (videoEl.paused) videoEl.play().catch(() => {});
    else videoEl.pause();
  };

  function installVisibilityHandling() {
    if (window.__pkVideoVisGuard) return;
    window.__pkVideoVisGuard = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopPreview();
        if (videoEl && !running) { try { videoEl.pause(); } catch (_) {} }
      } else if (sourceFile && !running) {
        startPreview();
      }
    });
  }

  /* ---------------- Init ---------------- */

  window.initVideoUpscaleStage = function () {
    applyCapability();
    bindSlider();
    installVisibilityHandling();
    // reflect defaults in the segmented controls
    const aiOptions = el('video-upscale-ai-options');
    if (aiOptions) aiOptions.style.display = tier === 'ai' ? 'block' : 'none';
    if (sourceFile) return; // already loaded
    const empty = el('video-upscale-empty-state');
    const stage = el('video-upscale-stage');
    if (empty) empty.style.display = 'flex';
    if (stage) stage.style.display = 'none';
  };
})();
