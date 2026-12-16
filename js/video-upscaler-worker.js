/**
 * PixKit Video Upscaler — Off-thread processing pipeline
 * ------------------------------------------------------------------
 * Classic Web Worker. Handles the *entire* heavy pipeline so the main
 * UI thread never blocks:
 *
 *   MP4 demux (mp4box.js) ─▶ WebCodecs VideoDecoder ─▶ Tier processor
 *   (WebGL2 bicubic shader  — or —  ONNX AI super-resolution)
 *   ─▶ WebCodecs VideoEncoder ─▶ mp4-muxer (+ original audio passthrough)
 *
 * The original audio track is copied verbatim (no re-encode) whenever
 * the container holds an AAC or Opus track.
 */
/* eslint-disable no-restricted-globals */

importScripts('vendor/mp4box.all.min.js');
importScripts('vendor/mp4-muxer.min.js');

const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.webgpu.min.js';
const ORT_WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';

const AI_MODELS = {
  'realesr-anime': {
    id: 'realesr-anime',
    name: 'RealESR-Anime Video v3',
    tileSize: 256,
    pad: 6,
    scale: 4,
    url: 'https://huggingface.co/Tomoali/realesr-animevideov3-onnx/resolve/main/animevideov3_nchw_256x256_fp32.onnx'
  },
  'realesrgan-x4plus': {
    id: 'realesrgan-x4plus',
    name: 'RealESRGAN Photo x4plus',
    tileSize: 128,
    pad: 6,
    scale: 4,
    url: 'https://huggingface.co/bukuroo/RealESRGAN-ONNX/resolve/main/real-esrgan-x4plus-128.onnx'
  }
};

let cancelled = false;
const sessionCache = new Map();

function post(msg, transfer) {
  if (transfer && transfer.length) self.postMessage(msg, transfer);
  else self.postMessage(msg);
}

function progress(payload) {
  post({ type: 'progress', ...payload });
}

function notice(message) {
  post({ type: 'notice', message });
}

self.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type === 'cancel') {
    cancelled = true;
    return;
  }
  if (msg.type === 'process') {
    cancelled = false;
    runPipeline(msg).catch((err) => {
      post({ type: 'error', message: (err && err.message) || String(err) });
    });
  } else if (msg.type === 'preview') {
    cancelled = false;
    runPreview(msg).catch((err) => {
      post({ type: 'error', message: (err && err.message) || String(err) });
    });
  }
};

/* ================================================================== *
 *  DEMUX (mp4box.js)
 * ================================================================== */

function getVideoDescription(file, trackId) {
  const trak = file.getTrackById(trackId);
  if (!trak) return null;
  const entries = trak.mdia.minf.stbl.stsd.entries;
  for (const entry of entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8); // strip 8-byte box header
    }
  }
  return null;
}

function getAudioDescription(file, trackId) {
  const trak = file.getTrackById(trackId);
  if (!trak) return null;
  const entries = trak.mdia.minf.stbl.stsd.entries;
  for (const entry of entries) {
    const esds = entry.esds;
    if (!esds) continue;
    // Known mp4box path: esds.esd(ES) → descs[0](DecoderConfig) → descs[0](DecoderSpecificInfo)
    try {
      const d = esds.esd.descs[0].descs[0];
      if (d && d.data && d.data.byteLength) return new Uint8Array(d.data);
    } catch (_) {}
    // Fallback: walk the descriptor tree looking for DecoderSpecificInfo (tag 0x05)
    const seen = new Set();
    const find = (d) => {
      if (!d || typeof d !== 'object' || seen.has(d)) return null;
      seen.add(d);
      if (d.tag === 0x05 && d.data && d.data.byteLength) return new Uint8Array(d.data);
      if (Array.isArray(d.descs)) {
        for (const c of d.descs) {
          const r = find(c);
          if (r) return r;
        }
      }
      return null;
    };
    const asc = find(esds.esd);
    if (asc && asc.byteLength) return asc;
  }
  return null;
}

function demux(arrayBuffer) {
  return new Promise((resolve, reject) => {
    const file = MP4Box.createFile();
    const result = {
      video: null,
      audio: null,
      videoSamples: [],
      audioSamples: [],
      duration: 0
    };
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    file.onError = (e) => fail(new Error('Could not read this video container: ' + e));

    file.onReady = (info) => {
      const vTrack = info.videoTracks && info.videoTracks[0];
      const aTrack = info.audioTracks && info.audioTracks[0];
      if (!vTrack) {
        fail(new Error('No video track found in this file.'));
        return;
      }
      result.duration = info.timescale ? info.duration / info.timescale : 0;
      result.video = {
        id: vTrack.id,
        codec: vTrack.codec,
        timescale: vTrack.timescale,
        width: vTrack.video ? vTrack.video.width : vTrack.track_width,
        height: vTrack.video ? vTrack.video.height : vTrack.track_height,
        nbSamples: vTrack.nb_samples,
        description: getVideoDescription(file, vTrack.id)
      };
      if (aTrack) {
        const codec = aTrack.codec || '';
        const passthrough = /^mp4a/i.test(codec) || /^opus/i.test(codec);
        result.audio = {
          id: aTrack.id,
          codec,
          timescale: aTrack.timescale,
          sampleRate: (aTrack.audio && aTrack.audio.sample_rate) || 48000,
          channels: (aTrack.audio && aTrack.audio.channel_count) || 2,
          nbSamples: aTrack.nb_samples,
          passthrough,
          container: /^mp4a/i.test(codec) ? 'aac' : (/^opus/i.test(codec) ? 'opus' : null),
          description: passthrough ? getAudioDescription(file, aTrack.id) : null
        };
      }

      file.onSamples = (id, user, samples) => {
        if (samples && samples.length) {
          if (id === result.video.id) {
            for (const s of samples) result.videoSamples.push(s);
          } else if (result.audio && id === result.audio.id) {
            for (const s of samples) result.audioSamples.push(s);
          }
        }
      };

      file.setExtractionOptions(result.video.id, null, { nbSamples: 100000 });
      if (result.audio) {
        file.setExtractionOptions(result.audio.id, null, { nbSamples: 100000 });
      }
      file.start();
    };

    try {
      if (!arrayBuffer.fileStart && arrayBuffer.fileStart !== 0) {
        arrayBuffer.fileStart = 0;
      }
      file.appendBuffer(arrayBuffer);
      file.flush();
    } catch (err) {
      fail(err);
    }

    setTimeout(() => {
      if (settled) return;
      if (!result.video) {
        fail(new Error('Could not parse this video. Try an MP4 / WebM file.'));
        return;
      }
      settled = true;
      resolve(result);
    }, 80);
  });
}

/* ================================================================== *
 *  TIER 1 — WebGL2 bicubic shader (fast)
 * ================================================================== */

function createShaderProcessor(sharpenAmount) {
  let gl = null;
  let glCanvas = null;
  let outCanvas = null;
  let outCtx = null;
  let prog = null;
  let vao = null;
  let tex = null;
  let ok = false;
  const SHARPEN = (typeof sharpenAmount === 'number') ? sharpenAmount : 1.2;

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) || 'shader compile failed');
    }
    return sh;
  }

  function init() {
    try {
      glCanvas = new OffscreenCanvas(2, 2);
      gl = glCanvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        desynchronized: true
      });
      if (!gl) return false;

      const vs = `#version 300 es
      in vec2 a_pos;
      out vec2 v_uv;
      void main(){
        v_uv = a_pos * 0.5 + 0.5;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }`;

      const fs = `#version 300 es
      precision highp float;
      in vec2 v_uv;
      out vec4 outColor;
      uniform sampler2D u_tex;
      uniform float u_sharpen;

      vec4 cubic(float v){
        vec4 n = vec4(1.0, 2.0, 3.0, 4.0) - v;
        vec4 s = n * n * n;
        float x = s.x;
        float y = s.y - 4.0 * s.x;
        float z = s.z - 4.0 * s.y + 6.0 * s.x;
        float w = 6.0 - x - y - z;
        return vec4(x, y, z, w) * (1.0 / 6.0);
      }

      vec4 textureBicubic(sampler2D tex, vec2 texCoords){
        vec2 texSize = vec2(textureSize(tex, 0));
        vec2 invTexSize = 1.0 / texSize;
        texCoords = texCoords * texSize - 0.5;
        vec2 fxy = fract(texCoords);
        texCoords -= fxy;
        vec4 xcubic = cubic(fxy.x);
        vec4 ycubic = cubic(fxy.y);
        vec4 c = texCoords.xxyy + vec2(-0.5, 1.5).xyxy;
        vec4 s = vec4(xcubic.xz + xcubic.yw, ycubic.xz + ycubic.yw);
        vec4 offset = c + vec4(xcubic.yw, ycubic.yw) / s;
        offset *= invTexSize.xxyy;
        vec4 s0 = texture(tex, offset.xz);
        vec4 s1 = texture(tex, offset.yz);
        vec4 s2 = texture(tex, offset.xw);
        vec4 s3 = texture(tex, offset.yw);
        float sx = s.x / (s.x + s.y);
        float sy = s.z / (s.z + s.w);
        return mix(mix(s3, s2, sx), mix(s1, s0, sx), sy);
      }

      void main(){
        vec4 c = textureBicubic(u_tex, v_uv);
        // Unsharp mask against neighbouring source texels: restores edge
        // crispness that plain interpolation blurs away.
        vec2 tx = 1.0 / vec2(textureSize(u_tex, 0));
        vec4 blur = (
          texture(u_tex, v_uv + vec2(tx.x, 0.0)) +
          texture(u_tex, v_uv - vec2(tx.x, 0.0)) +
          texture(u_tex, v_uv + vec2(0.0, tx.y)) +
          texture(u_tex, v_uv - vec2(0.0, tx.y))
        ) * 0.25;
        vec3 sharp = c.rgb + (c.rgb - blur.rgb) * u_sharpen;
        outColor = vec4(clamp(sharp, 0.0, 1.0), c.a);
      }`;

      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || 'program link failed');
      }

      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1,
        -1, 1, 1, -1, 1, 1
      ]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.useProgram(prog);
      gl.uniform1f(gl.getUniformLocation(prog, 'u_sharpen'), SHARPEN);

      ok = true;
      return true;
    } catch (err) {
      ok = false;
      return false;
    }
  }

  function ensure(outW, outH) {
    if (!glCanvas && !init()) return false;
    if (!glCanvas) return false;
    if (!outCanvas || outCanvas.width !== outW || outCanvas.height !== outH) {
      outCanvas = new OffscreenCanvas(outW, outH);
      outCtx = outCanvas.getContext('2d', { alpha: false });
    }
    return ok;
  }

  function process(frame, outW, outH) {
    if (!ensure(outW, outH)) return null;
    glCanvas.width = outW;
    glCanvas.height = outH;
    gl.viewport(0, 0, outW, outH);
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    } catch (err) {
      return null;
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    outCtx.drawImage(glCanvas, 0, 0);
    return outCanvas;
  }

  return { process, get ok() { return ok; }, init };
}

function processShader2D(frame, outW, outH, state) {
  if (!state.canvas || state.canvas.width !== outW || state.canvas.height !== outH) {
    state.canvas = new OffscreenCanvas(outW, outH);
    state.ctx = state.canvas.getContext('2d', { alpha: false });
  }
  state.ctx.imageSmoothingEnabled = true;
  state.ctx.imageSmoothingQuality = 'high';
  state.ctx.drawImage(frame, 0, 0, outW, outH);
  return state.canvas;
}

/* ================================================================== *
 *  TIER 2 — ONNX AI super-resolution (quality)
 * ================================================================== */

let ortLoadPromise = null;
let modelBufCache = new Map();

function ensureORT() {
  if (self.ort) return Promise.resolve(self.ort);
  if (!ortLoadPromise) {
    ortLoadPromise = new Promise((resolve, reject) => {
      try {
        importScripts(ORT_CDN);
        if (self.ort && self.ort.env && self.ort.env.wasm) {
          self.ort.env.wasm.wasmPaths = ORT_WASM_PATH;
        }
        resolve(self.ort);
      } catch (err) {
        reject(new Error('Failed to load ONNX Runtime: ' + err));
      }
    });
  }
  return ortLoadPromise;
}

async function fetchModel(model, onProgress) {
  if (modelBufCache.has(model.id)) return modelBufCache.get(model.id);
  const resp = await fetch(model.url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${model.name}`);
  const total = Number(resp.headers.get('content-length') || 0);
  const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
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
        onProgress(total ? Math.min(99, Math.round((loaded / total) * 100)) : 50);
      }
    }
    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
    buf = merged.buffer;
  } else {
    buf = await resp.arrayBuffer();
  }
  modelBufCache.set(model.id, buf);
  return buf;
}

async function getAISession(modelId, preferWebGPU, onProgress) {
  const model = AI_MODELS[modelId] || AI_MODELS['realesr-anime'];
  const key = modelId + (preferWebGPU ? ':gpu' : ':cpu');
  if (sessionCache.has(key)) return { session: sessionCache.get(key), model };
  const ort = await ensureORT();
  post({ type: 'status', message: 'Downloading AI model…' });
  const buf = await fetchModel(model, onProgress);
  post({ type: 'status', message: 'Compiling AI graph…' });
  let session;
  try {
    session = await ort.InferenceSession.create(buf, {
      executionProviders: preferWebGPU ? ['webgpu', 'wasm'] : ['wasm'],
      graphOptimizationLevel: 'all'
    });
  } catch (err) {
    session = await ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
  }
  sessionCache.set(key, session);
  return { session, model };
}

// Async tiled runner (ORT session.run is async)
async function runOnnxTiledAsync(ort, session, srcData, srcW, srcH, model) {
  const scale = model.scale || 4;
  const tile = model.tileSize || 128;
  const pad = model.pad || 6;
  const step = Math.max(32, tile - pad * 2);
  const tilesX = Math.max(1, Math.ceil(srcW / step));
  const tilesY = Math.max(1, Math.ceil(srcH / step));

  const rawW = srcW * scale;
  const rawH = srcH * scale;
  const outImg = new ImageData(rawW, rawH);
  const dst = outImg.data;

  const inputName = (session.inputNames && session.inputNames[0]) || 'input';
  const outputName = (session.outputNames && session.outputNames[0]) || 'output';
  const plane = tile * tile;
  const outTile = tile * scale;
  const outPlane = outTile * outTile;

  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      if (cancelled) throw new Error('Upscaling cancelled');
      const x0 = tx * step;
      const y0 = ty * step;
      const x1 = Math.min(srcW, x0 + step);
      const y1 = Math.min(srcH, y0 + step);
      const padX0 = Math.max(0, x0 - pad);
      const padY0 = Math.max(0, y0 - pad);

      const input = new Float32Array(3 * plane);
      for (let r = 0; r < tile; r++) {
        const sy = Math.min(srcH - 1, padY0 + r);
        const srcRow = sy * srcW;
        const pRow = r * tile;
        for (let c = 0; c < tile; c++) {
          const sx = Math.min(srcW - 1, padX0 + c);
          const idx = (srcRow + sx) * 4;
          const p = pRow + c;
          input[p] = srcData[idx] / 255;
          input[plane + p] = srcData[idx + 1] / 255;
          input[plane * 2 + p] = srcData[idx + 2] / 255;
        }
      }

      const tensor = new ort.Tensor('float32', input, [1, 3, tile, tile]);
      const feeds = {};
      feeds[inputName] = tensor;
      const results = await session.run(feeds);
      const outTensor = results[outputName];
      const out = outTensor.data;
      tensor.dispose && tensor.dispose();

      const cropLeft = (x0 - padX0) * scale;
      const cropTop = (y0 - padY0) * scale;
      const validW = Math.min((x1 - x0) * scale, rawW - x0 * scale);
      const validH = Math.min((y1 - y0) * scale, rawH - y0 * scale);
      const dstX = x0 * scale;
      const dstY = y0 * scale;

      for (let r = 0; r < validH; r++) {
        const oRow = (cropTop + r) * outTile + cropLeft;
        const dRow = ((dstY + r) * rawW + dstX) * 4;
        for (let c = 0; c < validW; c++) {
          const o = oRow + c;
          const d = dRow + c * 4;
          let rv = out[o] * 255;
          let gv = out[outPlane + o] * 255;
          let bv = out[outPlane * 2 + o] * 255;
          dst[d] = rv < 0 ? 0 : (rv > 255 ? 255 : rv);
          dst[d + 1] = gv < 0 ? 0 : (gv > 255 ? 255 : gv);
          dst[d + 2] = bv < 0 ? 0 : (bv > 255 ? 255 : bv);
          dst[d + 3] = 255;
        }
      }
      if (outTensor.dispose) { try { outTensor.dispose(); } catch (_) {} }
    }
  }
  return outImg;
}

/* ================================================================== *
 *  PROCESSING TIER SELECTION
 * ================================================================== */

function makeProcessor(settings) {
  const tier = settings.tier === 'ai' ? 'ai' : 'shader';
  if (tier === 'shader') {
    const sharpen = (typeof settings.sharpen === 'number') ? settings.sharpen : 1.2;
    const shader = createShaderProcessor(sharpen);
    const fallback = { canvas: null, ctx: null };
    let tried = false;
    return async function process(frame, outW, outH) {
      if (!tried) { shader.init(); tried = true; }
      let canvas = null;
      if (shader.ok) canvas = shader.process(frame, outW, outH);
      if (!canvas) canvas = processShader2D(frame, outW, outH, fallback);
      return canvas;
    };
  }

  // AI tier
  let aiState = null;
  return async function process(frame, outW, outH) {
    if (!aiState) {
      aiState = await getAISession(settings.modelId, settings.preferWebGPU !== false, (pct) => {
        progress({ phase: 'model', percent: pct });
      });
      aiState.ort = self.ort;
      aiState.tmpCanvas = new OffscreenCanvas(2, 2);
      aiState.tmpCtx = aiState.tmpCanvas.getContext('2d', { willReadFrequently: true });
      aiState.outCanvas = new OffscreenCanvas(2, 2);
      aiState.outCtx = aiState.outCanvas.getContext('2d', { alpha: false });
    }
    const model = aiState.model;
    const srcW = frame.displayWidth || frame.codedWidth;
    const srcH = frame.displayHeight || frame.codedHeight;

    if (aiState.tmpCanvas.width !== srcW || aiState.tmpCanvas.height !== srcH) {
      aiState.tmpCanvas.width = srcW;
      aiState.tmpCanvas.height = srcH;
    }
    aiState.tmpCtx.drawImage(frame, 0, 0, srcW, srcH);
    const srcImg = aiState.tmpCtx.getImageData(0, 0, srcW, srcH);
    const aiImg = await runOnnxTiledAsync(aiState.ort, aiState.session, srcImg.data, srcW, srcH, model);

    const rawCanvas = new OffscreenCanvas(aiImg.width, aiImg.height);
    rawCanvas.getContext('2d').putImageData(aiImg, 0, 0);

    if (aiState.outCanvas.width !== outW || aiState.outCanvas.height !== outH) {
      aiState.outCanvas.width = outW;
      aiState.outCanvas.height = outH;
    }
    aiState.outCtx.imageSmoothingEnabled = true;
    aiState.outCtx.imageSmoothingQuality = 'high';
    aiState.outCtx.drawImage(rawCanvas, 0, 0, outW, outH);
    return aiState.outCanvas;
  };
}

/* ================================================================== *
 *  ENCODER / MUXER
 * ================================================================== */

function muxerVideoCodec(codecString) {
  if (/^avc/i.test(codecString)) return 'avc';
  if (/^hvc/i.test(codecString) || /^hev/i.test(codecString)) return 'hevc';
  if (/^vp0?9/i.test(codecString)) return 'vp9';
  if (/^av01/i.test(codecString)) return 'av1';
  return 'avc';
}

function avcCandidates(width, height) {
  const mb = Math.ceil(width / 16) * Math.ceil(height / 16);
  const list = [];
  const push = (s) => { if (!list.includes(s)) list.push(s); };
  // Pick the lowest level that can actually hold this frame, then escalates.
  if (mb <= 8192) push('avc1.640028');   // High 4.0  (~1080p)
  if (mb <= 22080) push('avc1.640032');  // High 5.0  (~1440p)
  push('avc1.640033');                   // High 5.1  (~4K30)
  push('avc1.640034');                   // High 5.2  (~4K60)
  push('avc1.4d0028');                   // Main 4.0 fallback
  push('avc1.42E01E');                   // Baseline 3.0 fallback
  return list;
}

async function pickEncoder(codecPref, width, height, bitrate, fps) {
  const candidates = [];
  if (codecPref === 'avc') candidates.push(...avcCandidates(width, height));
  else if (codecPref === 'vp9') candidates.push('vp09.00.10.08', 'vp09.00.51.08');
  else if (codecPref === 'av1') candidates.push('av01.0.04M.08', 'av01.0.12M.08');
  for (const c of avcCandidates(width, height)) candidates.push(c);
  candidates.push('vp09.00.51.08', 'av01.0.12M.08');

  for (const codec of candidates) {
    const cfg = { codec, width, height, bitrate, framerate: fps };
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support && support.supported) {
        return { codec, config: support.config };
      }
    } catch (_) {}
  }
  throw new Error('No supported video encoder was found in this browser.');
}

function even(n) {
  const v = Math.max(2, Math.round(n));
  return v % 2 === 0 ? v : v - 1;
}

/* ================================================================== *
 *  MAIN PIPELINE
 * ================================================================== */

async function runPipeline(msg) {
  const settings = msg.settings || {};
  if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') {
    throw new Error('WebCodecs is not supported in this browser. Try Chrome or Edge.');
  }

  progress({ phase: 'demux', percent: 0, message: 'Reading video container…' });
  // The main thread transfers ownership of this buffer, so read it in place
  // instead of copying the whole file again.
  const demuxed = await demux(msg.file);
  if (!demuxed.videoSamples.length) {
    throw new Error('No video frames were found in this file.');
  }

  const srcW = demuxed.video.width;
  const srcH = demuxed.video.height;
  const scale = Math.max(1, Math.min(4, settings.scale || 2));
  let outW = even(srcW * scale);
  let outH = even(srcH * scale);
  const MAX_LONG_SIDE = 3840;
  const longSide = Math.max(outW, outH);
  if (longSide > MAX_LONG_SIDE) {
    const shrink = MAX_LONG_SIDE / longSide;
    outW = even(outW * shrink);
    outH = even(outH * shrink);
    notice('Output limited to 4K (' + outW + '×' + outH + ') for stability.');
  }
  const totalFrames = demuxed.videoSamples.length;

  // ---- Audio passthrough decision ----
  let audioConfig = null;
  if (settings.includeAudio !== false && demuxed.audio && demuxed.audio.passthrough &&
      demuxed.audio.container && demuxed.audio.description && demuxed.audioSamples.length) {
    audioConfig = demuxed.audio;
  } else if (settings.includeAudio !== false && demuxed.audio && demuxed.audio.passthrough) {
    notice('Original audio could not be copied — exporting video-only.');
  } else if (settings.includeAudio !== false && demuxed.audio && !demuxed.audio.passthrough) {
    notice('Original audio format (' + demuxed.audio.codec + ') can’t be copied — exporting video-only.');
  }

  // ---- Muxer ----
  const fps = Math.max(1, Math.min(120, settings.fps || 30));
  const bitrate = Math.min(
    settings.bitrate || Math.round(outW * outH * fps * 0.08),
    24000000
  );
  const codecPref = settings.codec || 'avc';
  const enc = await pickEncoder(codecPref, outW, outH, bitrate, fps);
  const vCodec = muxerVideoCodec(enc.codec);

  // Stream the output in chunks instead of holding the whole MP4 in memory.
  // This is what keeps long clips from exhausting RAM and crashing the tab.
  let outputBytes = 0;
  const streamTarget = new Mp4Muxer.StreamTarget({
    chunked: true,
    chunkSize: 8 * 1024 * 1024,
    onData: (data, position) => {
      try {
        const copy = data.slice();
        outputBytes += copy.byteLength;
        post({ type: 'chunk', data: copy }, [copy.buffer]);
      } catch (_) {}
    }
  });

  const muxerOptions = {
    target: streamTarget,
    video: { codec: vCodec, width: outW, height: outH },
    fastStart: 'fragmented',
    // Real-world files (B-frames / edit lists) often start at a non-zero
    // timestamp; normalize each track to begin at 0 instead of failing.
    firstTimestampBehavior: 'offset'
  };
  if (audioConfig) {
    muxerOptions.audio = {
      codec: audioConfig.container,
      numberOfChannels: audioConfig.channels,
      sampleRate: audioConfig.sampleRate
    };
  }
  const muxer = new Mp4Muxer.Muxer(muxerOptions);

  // ---- Encoder ----
  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try { muxer.addVideoChunk(chunk, meta); } catch (err) { encoderError = err; }
    },
    error: (err) => { encoderError = err; }
  });
  const baseEncConfig = {
    codec: enc.codec,
    width: outW,
    height: outH,
    bitrate,
    framerate: fps,
    latencyMode: 'quality'
  };
  try {
    encoder.configure({ ...baseEncConfig, hardwareAcceleration: 'prefer-hardware' });
  } catch (_) {
    encoder.configure(baseEncConfig);
  }

  const processFrame = makeProcessor(settings);
  let processed = 0;
  let pending = 0;
  let lastReport = 0;
  let processChain = Promise.resolve();
  const keyInterval = Math.max(1, Math.round(fps * 2));
  const start = Date.now();

  const handleFrame = async (frame) => {
    try {
      if (cancelled || encoderError) { try { frame.close(); } catch (_) {} return; }
      const canvas = await processFrame(frame, outW, outH);
      if (!canvas) { try { frame.close(); } catch (_) {} return; }
      // Keep the encoder queue short so progress tracks real encoding and
      // we don't dump a huge backlog into flush() at 99%.
      while (!cancelled && !encoderError && encoder.encodeQueueSize > 5) {
        await new Promise((r) => setTimeout(r, 4));
      }
      if (cancelled || encoderError) { try { frame.close(); } catch (_) {} return; }
      const vframe = new VideoFrame(canvas, {
        timestamp: frame.timestamp,
        duration: frame.duration || Math.round(1e6 / fps)
      });
      encoder.encode(vframe, { keyFrame: (processed % keyInterval === 0) });
      vframe.close();
      frame.close();
      processed++;
      const now = Date.now();
      if (now - lastReport > 180 || processed === totalFrames) {
        lastReport = now;
        const elapsed = (now - start) / 1000;
        const rate = processed / Math.max(0.001, elapsed);
        const eta = rate > 0 ? Math.round((totalFrames - processed) / rate) : 0;
        progress({
          phase: 'infer',
          percent: Math.min(99, Math.round((processed / totalFrames) * 100)),
          processed,
          total: totalFrames,
          elapsed: Math.round(elapsed),
          eta
        });
      }
    } catch (err) {
      try { frame.close(); } catch (_) {}
      encoderError = encoderError || err;
    } finally {
      pending--;
    }
  };

  // Frames are processed strictly one-at-a-time (GPU / ORT sessions are serial)
  const decoder = new VideoDecoder({
    output: (frame) => {
      pending++;
      processChain = processChain.then(() => handleFrame(frame));
    },
    error: (err) => { encoderError = err; }
  });

  const baseDecConfig = {
    codec: demuxed.video.codec,
    description: demuxed.video.description || undefined,
    codedWidth: srcW,
    codedHeight: srcH,
    optimizeForLatency: true
  };
  try {
    decoder.configure({ ...baseDecConfig, hardwareAcceleration: 'prefer-hardware' });
  } catch (_) {
    decoder.configure(baseDecConfig);
  }

  progress({ phase: 'infer', percent: 0, processed: 0, total: totalFrames, message: 'Decoding frames…' });

  try {
    for (const s of demuxed.videoSamples) {
      if (cancelled || encoderError) break;
      while (decoder.decodeQueueSize > 3 || pending > 4 || encoder.encodeQueueSize > 8) {
        if (cancelled || encoderError) break;
        await new Promise((r) => setTimeout(r, 6));
      }
      const chunk = new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round((s.cts / s.timescale) * 1e6),
        duration: Math.round((s.duration / s.timescale) * 1e6),
        data: s.data
      });
      decoder.decode(chunk);
      try { s.data = null; } catch (_) {}
    }
    try { await decoder.flush(); } catch (_) {}
    try { demuxed.videoSamples.length = 0; } catch (_) {}
    // Let every queued frame finish processing/encoding
    progress({ phase: 'infer', percent: 99, processed: totalFrames, total: totalFrames, message: 'Encoding final frames…' });
    post({ type: 'status', message: 'Encoding final frames…' });
    try { await processChain; } catch (_) {}
    await encoder.flush();
  } catch (err) {
    encoderError = encoderError || err;
  }

  try { decoder.close(); } catch (_) {}
  try { encoder.close(); } catch (_) {}

  if (cancelled) throw new Error('Upscaling cancelled');
  if (encoderError) throw encoderError;

  // ---- Append original audio chunks (passthrough, no re-encode) ----
  if (audioConfig) {
    progress({ phase: 'mux', percent: 99, message: 'Muxing audio…' });
    for (const s of demuxed.audioSamples) {
      try {
        const achunk = new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((s.cts / s.timescale) * 1e6),
          duration: Math.round((s.duration / s.timescale) * 1e6),
          data: s.data
        });
        muxer.addAudioChunk(achunk, {
          decoderConfig: {
            codec: audioConfig.codec,
            description: audioConfig.description,
            sampleRate: audioConfig.sampleRate,
            numberOfChannels: audioConfig.channels
          }
        });
      } catch (_) {}
      try { s.data = null; } catch (_) {}
    }
    try { demuxed.audioSamples.length = 0; } catch (_) {}
  }

  muxer.finalize();
  progress({ phase: 'done', percent: 100, message: 'Finalizing…' });
  post({
    type: 'done',
    streamed: true,
    bytes: outputBytes,
    mime: 'video/mp4',
    width: outW,
    height: outH,
    frames: processed,
    hasAudio: !!audioConfig,
    codec: enc.codec
  });
}

/* ================================================================== *
 *  SINGLE-FRAME AI PREVIEW
 * ================================================================== */

async function runPreview(msg) {
  const settings = msg.settings || {};
  const frame = msg.frame;
  if (!frame) throw new Error('No frame supplied');
  const srcW = frame.displayWidth || frame.codedWidth;
  const srcH = frame.displayHeight || frame.codedHeight;

  let bitmap;
  if (settings.tier === 'ai') {
    const ort = await ensureORT();
    const { session, model } = await getAISession(settings.modelId, settings.preferWebGPU !== false, (pct) => {
      progress({ phase: 'model', percent: pct });
    });
    const tmp = new OffscreenCanvas(srcW, srcH);
    tmp.getContext('2d', { willReadFrequently: true }).drawImage(frame, 0, 0);
    const img = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, srcW, srcH);
    const aiImg = await runOnnxTiledAsync(ort, session, img.data, srcW, srcH, model);
    const out = new OffscreenCanvas(aiImg.width, aiImg.height);
    out.getContext('2d').putImageData(aiImg, 0, 0);
    const targetW = even(srcW * (settings.scale || 2));
    const targetH = even(srcH * (settings.scale || 2));
    const scaled = new OffscreenCanvas(targetW, targetH);
    const sctx = scaled.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(out, 0, 0, targetW, targetH);
    bitmap = scaled.transferToImageBitmap();
  } else {
    const sharpen = (typeof settings.sharpen === 'number') ? settings.sharpen : 1.2;
    const shader = createShaderProcessor(sharpen);
    shader.init();
    const outW = even(srcW * (settings.scale || 2));
    const outH = even(srcH * (settings.scale || 2));
    let canvas = shader.ok ? shader.process(frame, outW, outH) : null;
    if (!canvas) {
      const st = { canvas: null, ctx: null };
      canvas = processShader2D(frame, outW, outH, st);
    }
    bitmap = canvas.transferToImageBitmap();
  }

  try { frame.close(); } catch (_) {}
  post({ type: 'previewResult', bitmap }, [bitmap]);
}
