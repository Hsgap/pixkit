/**
 * PixKit Ecosystem Remote SDK (pixkit-remote.js)
 * Live connector between admin.pixkit.site and pixkit.site / pixkit-mobile.
 * Subscribes to real-time Firebase ecosystem state (kill switches, maintenance, feature flags, broadcasts).
 * Enforces dynamic feature flags (tools, community options like leaderboard and support modal),
 * and automatically evicts active users from any tool that gets paused or disabled remotely.
 */

(function (window) {
  'use strict';

  const RTDB_ENDPOINT = 'https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app/ecosystem.json';
  const STATIC_FALLBACK_URL = 'https://admin.pixkit.site/config/ecosystem-state.json';
  const DEFAULT_CONFIG_URL = RTDB_ENDPOINT;
  const STORAGE_KEY = 'pixkit_remote_ecosystem_cache';

  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDCueyN5HjZWuCFuXbVcV5v27QhM3jC0vw",
    authDomain: "pixkit-a7862.firebaseapp.com",
    databaseURL: "https://pixkit-a7862-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "pixkit-a7862",
    storageBucket: "pixkit-a7862.firebasestorage.app",
    messagingSenderId: "704646920606",
    appId: "1:704646920606:web:f50077d6ab0a913bb2fe8f"
  };

  let rtdbInstance = null;
  function getRTDB() {
    if (rtdbInstance) return rtdbInstance;
    try {
      if (typeof firebase !== 'undefined') {
        if (!firebase.apps || !firebase.apps.length) {
          firebase.initializeApp(FIREBASE_CONFIG);
        }
        rtdbInstance = firebase.database();
        return rtdbInstance;
      }
    } catch (_) {}
    return null;
  }

  const PixKitRemote = {
    state: null,
    platform: 'web', // 'web' | 'mobile'
    appVersion: '1.0.2',
    configUrl: DEFAULT_CONFIG_URL,
    listeners: [],
    _toastTimer: null,
    _evictToastTimer: null,
    _eventSource: null,

    detectPlatform: function () {
      if (window.__TAURI__ || document.documentElement.classList.contains('pixkit-desktop')) {
        return 'pc';
      }
      if (window.Capacitor) {
        return 'mobile';
      }
      return 'web';
    },

    init: async function (options = {}) {
      this.platform = options.platform || this.detectPlatform();
      this.appVersion = options.appVersion || window.PIXKIT_APP_VERSION || '1.0.2';
      if (this.platform === 'pc' && window.__TAURI__ && window.__TAURI__.app && typeof window.__TAURI__.app.getVersion === 'function') {
        try {
          const v = await window.__TAURI__.app.getVersion();
          if (v) this.appVersion = v;
        } catch (_) {}
      }
      this.configUrl = options.configUrl || DEFAULT_CONFIG_URL;

      this.injectStyles();

      // 1. Load cached state first for immediate UI responsiveness
      try {
        const cached = localStorage.getItem(STORAGE_KEY);
        if (cached) {
          this.state = JSON.parse(cached);
          this.evaluateState();
        }
      } catch (_) {}

      // 1b. Real-Time BroadcastChannel for instant same-browser cross-tab sync
      if (typeof window !== 'undefined' && typeof window.BroadcastChannel !== 'undefined') {
        try {
          const fleetChan = new BroadcastChannel('pixkit_fleet_channel');
          fleetChan.onmessage = (event) => {
            if (event.data && (event.data.type === 'ECOSYSTEM_UPDATE' || event.data.type === 'PIXKIT_ECOSYSTEM_UPDATE')) {
              const fresh = event.data.state || event.data.payload;
              if (fresh && typeof fresh === 'object') {
                this.state = fresh;
                try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state)); } catch (_) {}
                this.evaluateState();
                this.notifyListeners();
              }
            }
          };
        } catch (_) {}
      }

      // 1c. Cross-tab storage event sync
      if (typeof window !== 'undefined') {
        window.addEventListener('storage', (e) => {
          if (e.key === STORAGE_KEY && e.newValue) {
            try {
              this.state = JSON.parse(e.newValue);
              this.evaluateState();
              this.notifyListeners();
            } catch (_) {}
          }
        });
      }

      // 2. Connect to Realtime Stream (EventSource SSE or Firebase RTDB)
      this.connectRealtimeStream();

      // 3. Initial sync from Cloud
      await this.sync();

      // 4. Poll every 2s on localhost (15s in production) and immediately on app resume or tab focus
      const isLocalEnv = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
      setInterval(() => this.sync(), isLocalEnv ? 2000 : 15000);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) this.sync();
      });
      window.addEventListener('focus', () => this.sync());
    },

    injectStyles: function () {
      if (document.getElementById('pixkit-remote-styles')) return;
      const style = document.createElement('style');
      style.id = 'pixkit-remote-styles';
      style.textContent = `
        /* Disabled feature & tool card styling: Keep icons visible, calm greyscale with zero badge collision */
        .pixkit-tool-card-disabled,
        .pixkit-feature-disabled,
        body.pixkit-no-recent .floating-dock-item#dock-btn-recent,
        body.pixkit-no-support [data-community="supportModal"],
        body.pixkit-no-support a[href*="support"]:not(.support-back-btn),
        body.pixkit-no-support .leaderboard-support-btn,
        body.pixkit-no-leaderboard .leaderboard-bottom-arrow-wrap,
        body.pixkit-no-leaderboard .leaderboard-trigger,
        body.pixkit-no-leaderboard [data-community="leaderboard"] {
          opacity: 0.38 !important;
          filter: grayscale(1) !important;
          cursor: not-allowed !important;
          position: relative !important;
          pointer-events: auto !important;
          transition: opacity 0.25s ease, filter 0.25s ease;
        }

        /* Clean Minimal Pop-In Animations for Maintenance Modal */
        @keyframes pixkitFadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }

        @keyframes pixkitPopIn {
          from { opacity: 0; transform: scale(0.92) translateY(10px); }
          to { opacity: 1; transform: scale(1) translateY(0); }
        }
      `;
      (document.head || document.documentElement).appendChild(style);
    },

    connectRealtimeStream: function () {
      // 1. Try Firebase RTDB SDK if available
      try {
        const db = getRTDB();
        if (db) {
          db.ref('ecosystem').on('value', snapshot => {
            const fresh = snapshot.val();
            if (fresh && typeof fresh === 'object') {
              this.state = fresh;
              try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
              } catch (_) {}
              this.evaluateState();
              this.notifyListeners();
            }
          });
          return;
        }
      } catch (_) {}

      // 2. Direct Real-Time Streaming via Server-Sent Events (SSE) - 100% Native, zero external dependencies!
      if (typeof window.EventSource !== 'undefined') {
        try {
          if (this._eventSource) {
            this._eventSource.close();
            this._eventSource = null;
          }
          const es = new EventSource(RTDB_ENDPOINT);
          this._eventSource = es;

          es.addEventListener('put', (event) => {
            try {
              const payload = JSON.parse(event.data);
              if (payload && payload.data && typeof payload.data === 'object') {
                if (payload.path === '/' || !payload.path) {
                  this.state = payload.data;
                } else {
                  if (!this.state) this.state = {};
                  const pathParts = payload.path.replace(/^\//, '').split('/');
                  let cur = this.state;
                  for (let i = 0; i < pathParts.length - 1; i++) {
                    if (!cur[pathParts[i]] || typeof cur[pathParts[i]] !== 'object') {
                      cur[pathParts[i]] = {};
                    }
                    cur = cur[pathParts[i]];
                  }
                  if (pathParts.length > 0) {
                    cur[pathParts[pathParts.length - 1]] = payload.data;
                  }
                }
                try {
                  localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
                } catch (_) {}
                this.evaluateState();
                this.notifyListeners();
              }
            } catch (_) {}
          });

          es.onerror = () => {
            this.sync();
          };
        } catch (_) {}
      }
    },

    sync: async function () {
      let loaded = false;

      // 0. Localhost Admin & Studio Server Direct Sync
      if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
        try {
          let localRes = await fetch('/api/status?t=' + Date.now(), { cache: 'no-store' });
          if (!localRes.ok || localRes.status === 404) {
            localRes = await fetch('http://localhost:3001/api/status?t=' + Date.now(), { cache: 'no-store' });
          }
          if (localRes.ok) {
            const localState = await localRes.json();
            if (localState && typeof localState === 'object' && !localState.error) {
              const stateChanged = JSON.stringify(this.state) !== JSON.stringify(localState);
              this.state = localState;
              try { localStorage.setItem(STORAGE_KEY, JSON.stringify(localState)); } catch (_) {}
              if (stateChanged) {
                this.evaluateState();
                this.notifyListeners();
              }
              loaded = true;
            }
          }
        } catch (_) {}
      }

      if (loaded) return;

      // 1. Try Firebase RTDB SDK
      try {
        const db = getRTDB();
        if (db) {
          const snap = await db.ref('ecosystem').once('value');
          const val = snap.val();
          if (val && typeof val === 'object') {
            this.state = val;
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(val)); } catch (_) {}
            this.evaluateState();
            this.notifyListeners();
            loaded = true;
          }
        }
      } catch (_) {}

      if (loaded) return;

      // 2. Direct Live HTTP fetch from Firebase RTDB (bypasses static file caching completely)
      try {
        const res = await fetch(RTDB_ENDPOINT + '?t=' + Date.now(), { cache: 'no-store' });
        if (res.ok) {
          const fresh = await res.json();
          if (fresh && typeof fresh === 'object') {
            this.state = fresh;
            try { localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh)); } catch (_) {}
            this.evaluateState();
            this.notifyListeners();
            loaded = true;
          }
        }
      } catch (_) {}

      if (loaded) return;

      // 3. Static fallback if Firebase is blocked or offline
      try {
        const res = await fetch(STATIC_FALLBACK_URL + '?t=' + Date.now(), { cache: 'no-store' });
        if (res.ok) {
          const fresh = await res.json();
          if (fresh && typeof fresh === 'object') {
            this.state = fresh;
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
            } catch (_) {}
            this.evaluateState();
            this.notifyListeners();
          }
        }
      } catch (_) {}
    },

    onUpdate: function (cb) {
      if (typeof cb === 'function') this.listeners.push(cb);
    },

    notifyListeners: function () {
      this.listeners.forEach(cb => {
        try { cb(this.state); } catch (_) {}
      });
    },

    // Check if current platform is under maintenance
    isMaintenanceActive: function () {
      if (!this.state || !this.state.maintenance) return false;
      const m = this.state.maintenance;
      if (m.global) return true;
      if (m.platforms && m.platforms[this.platform]) return true;
      return false;
    },

    // Check if a specific tool or community feature flag is enabled for current platform & version
    isFeatureEnabled: function (category, toolKey) {
      if (!this.state) return true;

      // 1. Check Per-Version Feature Overrides FIRST (takes highest precedence)
      let clientVersion = this.appVersion || '1.0.2';
      if (clientVersion === '1.0.1') clientVersion = '1.0.2';
      
      const registry = this.state.versionRegistry ? (this.state.versionRegistry[this.platform] || []) : [];
      const versionEntry = Array.isArray(registry) ? registry.find(v => v.versionName === clientVersion) : null;

      if (versionEntry && versionEntry.featureOverrides && typeof versionEntry.featureOverrides === 'object') {
        if (versionEntry.featureOverrides[toolKey] !== undefined) {
          return !!versionEntry.featureOverrides[toolKey];
        }
      }

      // 2. Check Platform-level Feature Flags
      const flags = this.state.featureFlags;
      if (!flags) return true;

      if (flags[this.platform] && flags[this.platform][category] && flags[this.platform][category][toolKey] !== undefined) {
        return !!flags[this.platform][category][toolKey];
      }
      if (flags[category] && flags[category][toolKey] !== undefined) {
        return !!flags[category][toolKey];
      }
      return true;
    },

    // Map studio toolId to ecosystem category and tool key (All 25 Studio Tools)
    getToolInfo: function (toolId) {
      if (!toolId) return null;
      const id = String(toolId).toLowerCase().trim();

      const toolMap = {
        // --- 1. IMAGE EDIT SUITE (10 TOOLS) ---
        'crop': { cat: 'editTools', key: 'crop', name: 'Crop & Aspect Ratio' },
        'crop-image': { cat: 'editTools', key: 'crop', name: 'Crop & Aspect Ratio' },
        'resize': { cat: 'editTools', key: 'resize', name: 'Resize & Dimensions' },
        'resize-image': { cat: 'editTools', key: 'resize', name: 'Resize & Dimensions' },
        'rotate': { cat: 'editTools', key: 'rotateFlip', name: 'Rotate & Flip' },
        'rotate-image': { cat: 'editTools', key: 'rotateFlip', name: 'Rotate & Flip' },
        'rotateflip': { cat: 'editTools', key: 'rotateFlip', name: 'Rotate & Flip' },
        'rotate-flip': { cat: 'editTools', key: 'rotateFlip', name: 'Rotate & Flip' },
        'compress': { cat: 'editTools', key: 'compress', name: 'Compress Image' },
        'compress-image': { cat: 'editTools', key: 'compress', name: 'Compress Image' },
        'adjust': { cat: 'editTools', key: 'adjust', name: 'Adjust Tones' },
        'adjust-image': { cat: 'editTools', key: 'adjust', name: 'Adjust Tones' },
        'filters': { cat: 'editTools', key: 'filters', name: 'Preset Filters' },
        'filter': { cat: 'editTools', key: 'filters', name: 'Preset Filters' },
        'blur': { cat: 'editTools', key: 'blur', name: 'Focus & Depth (Blur)' },
        'blur-image': { cat: 'editTools', key: 'blur', name: 'Focus & Depth (Blur)' },
        'blur-focus': { cat: 'editTools', key: 'blur', name: 'Focus & Depth (Blur)' },
        'canvas': { cat: 'editTools', key: 'canvas', name: 'Canvas & Framing' },
        'canvas-expand': { cat: 'editTools', key: 'canvas', name: 'Canvas & Framing' },
        'watermark': { cat: 'editTools', key: 'watermark', name: 'Watermark Overlay' },
        'watermark-overlay': { cat: 'editTools', key: 'watermark', name: 'Watermark Overlay' },
        'batch': { cat: 'editTools', key: 'batchEdit', name: 'Batch Image Processor' },
        'batch-edit': { cat: 'editTools', key: 'batchEdit', name: 'Batch Image Processor' },
        'batchedit': { cat: 'editTools', key: 'batchEdit', name: 'Batch Image Processor' },
        'upscale': { cat: 'editTools', key: 'upscale', name: 'AI Image Upscaler' },
        'ai-upscale': { cat: 'editTools', key: 'upscale', name: 'AI Image Upscaler' },
        'upscaler': { cat: 'editTools', key: 'upscale', name: 'AI Image Upscaler' },
        'video-upscale': { cat: 'editTools', key: 'videoUpscale', name: 'AI Video Upscaler' },
        'video-upscaler': { cat: 'editTools', key: 'videoUpscale', name: 'AI Video Upscaler' },
        'draw': { cat: 'editTools', key: 'drawShapes', name: 'Draw & Shapes' },
        'drawshapes': { cat: 'editTools', key: 'drawShapes', name: 'Draw & Shapes' },
        'draw-shapes': { cat: 'editTools', key: 'drawShapes', name: 'Draw & Shapes' },
        'text': { cat: 'editTools', key: 'addText', name: 'Add Text' },
        'addtext': { cat: 'editTools', key: 'addText', name: 'Add Text' },
        'add-text': { cat: 'editTools', key: 'addText', name: 'Add Text' },

        // --- 2. FORMAT CONVERSION SUITE (7 TOOLS) ---
        'convert-format': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'convert': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'convert-image': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'formatconverter': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'format-converter': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'format': { cat: 'convertTools', key: 'formatConverter', name: 'Target Format & Quality' },
        'png-to-jpg': { cat: 'convertTools', key: 'formatConverter', name: 'PNG to JPG' },
        'jpg-to-png': { cat: 'convertTools', key: 'formatConverter', name: 'JPG to PNG' },
        'webp-to-jpg': { cat: 'convertTools', key: 'formatConverter', name: 'WebP to JPG' },
        'jpg-to-webp': { cat: 'convertTools', key: 'formatConverter', name: 'JPG to WebP' },
        'convert-heic': { cat: 'convertTools', key: 'heicToJpg', name: 'Apple HEIC Decoder' },
        'heic-to-jpg': { cat: 'convertTools', key: 'heicToJpg', name: 'Apple HEIC Decoder' },
        'heic': { cat: 'convertTools', key: 'heicToJpg', name: 'Apple HEIC Decoder' },
        'heictojpg': { cat: 'convertTools', key: 'heicToJpg', name: 'Apple HEIC Decoder' },
        'convert-svg': { cat: 'convertTools', key: 'svgToPng', name: 'SVG Vector Rasterizer' },
        'svg-to-png': { cat: 'convertTools', key: 'svgToPng', name: 'SVG Vector Rasterizer' },
        'svgtopng': { cat: 'convertTools', key: 'svgToPng', name: 'SVG Vector Rasterizer' },
        'svg': { cat: 'convertTools', key: 'svgToPng', name: 'SVG Vector Rasterizer' },
        'convert-ico': { cat: 'convertTools', key: 'imageToIco', name: 'Favicon & ICO Package' },
        'png-to-ico': { cat: 'convertTools', key: 'imageToIco', name: 'Favicon & ICO Package' },
        'image-to-ico': { cat: 'convertTools', key: 'imageToIco', name: 'Favicon & ICO Package' },
        'favicon-generator': { cat: 'convertTools', key: 'imageToIco', name: 'Favicon & ICO Package' },
        'convert-base64': { cat: 'convertTools', key: 'imageToBase64', name: 'Base64 & Data URLs' },
        'image-to-base64': { cat: 'convertTools', key: 'imageToBase64', name: 'Base64 & Data URLs' },
        'imagetobase64': { cat: 'convertTools', key: 'imageToBase64', name: 'Base64 & Data URLs' },
        'base64': { cat: 'convertTools', key: 'imageToBase64', name: 'Base64 & Data URLs' },
        'convert-pdf': { cat: 'convertTools', key: 'imageToPdf', name: 'Images to PDF Document' },
        'imagetopdf': { cat: 'convertTools', key: 'imageToPdf', name: 'Images to PDF Document' },
        'image-to-pdf': { cat: 'convertTools', key: 'imageToPdf', name: 'Images to PDF Document' },
        'image-to-pdf-convert': { cat: 'convertTools', key: 'imageToPdf', name: 'Images to PDF Document' },
        'batch-convert': { cat: 'convertTools', key: 'batchConvert', name: 'Batch Convert Processor' },
        'batchconvert': { cat: 'convertTools', key: 'batchConvert', name: 'Batch Convert Processor' },

        // --- 3. PDF DOCUMENT SUITE (8 TOOLS) ---
        'doc-convert-pdf': { cat: 'pdfTools', key: 'convertPdf', name: 'Convert to PDF Document' },
        'doc-pdf-to-images': { cat: 'pdfTools', key: 'pdfToImages', name: 'PDF to Images Rasterizer' },
        'pdf-to-images': { cat: 'pdfTools', key: 'pdfToImages', name: 'PDF to Images Rasterizer' },
        'pdf-to-jpg': { cat: 'pdfTools', key: 'pdfToImages', name: 'PDF to Images Rasterizer' },
        'pdf-to-image': { cat: 'pdfTools', key: 'pdfToImages', name: 'PDF to Images Rasterizer' },
        'pdftoimages': { cat: 'pdfTools', key: 'pdfToImages', name: 'PDF to Images Rasterizer' },
        'doc-merge-pdf': { cat: 'pdfTools', key: 'mergePdf', name: 'Merge PDF Documents' },
        'merge-pdf': { cat: 'pdfTools', key: 'mergePdf', name: 'Merge PDF Documents' },
        'mergepdf': { cat: 'pdfTools', key: 'mergePdf', name: 'Merge PDF Documents' },
        'doc-split-pdf': { cat: 'pdfTools', key: 'splitPdf', name: 'Split & Extract PDF Pages' },
        'split-pdf': { cat: 'pdfTools', key: 'splitPdf', name: 'Split & Extract PDF Pages' },
        'splitpdf': { cat: 'pdfTools', key: 'splitPdf', name: 'Split & Extract PDF Pages' },
        'doc-compress-pdf': { cat: 'pdfTools', key: 'compressPdf', name: 'Compress PDF' },
        'compress-pdf': { cat: 'pdfTools', key: 'compressPdf', name: 'Compress PDF' },
        'compresspdf': { cat: 'pdfTools', key: 'compressPdf', name: 'Compress PDF' },
        'doc-rotate-pdf': { cat: 'pdfTools', key: 'rotatePdf', name: 'Rotate PDF Pages' },
        'rotate-pdf': { cat: 'pdfTools', key: 'rotatePdf', name: 'Rotate PDF Pages' },
        'rotatepdf': { cat: 'pdfTools', key: 'rotatePdf', name: 'Rotate PDF Pages' },
        'doc-delete-pdf': { cat: 'pdfTools', key: 'deletePdfPages', name: 'Delete PDF Pages' },
        'delete-pdf-pages': { cat: 'pdfTools', key: 'deletePdfPages', name: 'Delete PDF Pages' },
        'deletepdfpages': { cat: 'pdfTools', key: 'deletePdfPages', name: 'Delete PDF Pages' },
        'batch-pdf': { cat: 'pdfTools', key: 'batchPdf', name: 'Batch PDF Processor' },
        'batchpdf': { cat: 'pdfTools', key: 'batchPdf', name: 'Batch PDF Processor' },

        // --- 4. COMMUNITY FEATURES ---
        'leaderboard': { cat: 'community', key: 'leaderboard', name: 'Supporter Leaderboard' },
        'supportmodal': { cat: 'community', key: 'supportModal', name: 'Donate / Support' },
        'support': { cat: 'community', key: 'supportModal', name: 'Donate / Support' },
        'donate': { cat: 'community', key: 'supportModal', name: 'Donate / Support' },
        'recentfiles': { cat: 'community', key: 'recentFiles', name: 'Recent Files' },
        'recent': { cat: 'community', key: 'recentFiles', name: 'Recent Files' }
      };

      return toolMap[id] || null;
    },
    // Check if tool access is allowed before opening workspace
    checkToolAccess: function (toolId, suppressToast = false) {
      const mapped = this.getToolInfo(toolId);
      if (!mapped) return true; // Unmapped tools default to enabled

      const isEnabled = this.isFeatureEnabled(mapped.cat, mapped.key);
      if (!isEnabled) {
        if (!suppressToast) {
          this.showToolDisabledToast(mapped.name);
        }
        return false;
      }
      return true;
    },

    // Identify currently active tool across app state, DOM view, and URL hash
    getCurrentActiveTool: function () {
      if (typeof window.getActiveTool === 'function') {
        const tool = window.getActiveTool();
        if (tool) return tool;
      }
      if (window.activeTool) return window.activeTool;

      // Check DOM for active tool workspace section
      const activeSection = document.querySelector('.view.active[id^="tool-"]');
      if (activeSection) {
        return activeSection.id.replace(/^tool-/, '').replace(/-view$/, '');
      }

      // Check URL hash (#/tool/crop)
      const hash = window.location.hash || '';
      const match = hash.match(/^#\/tool\/([^/?#]+)/);
      if (match && match[1]) {
        return match[1];
      }

      // Check SEO tool landing page pathname (/crop-image -> crop)
      const pathname = window.location.pathname || '';
      const pathMatch = pathname.match(/\/([a-zA-Z0-9_-]+)(?:\.html)?$/);
      if (pathMatch && pathMatch[1]) {
        const page = pathMatch[1].toLowerCase();
        if (page !== 'index' && page !== 'studio' && page !== 'support' && page !== 'privacy-policy') {
          return page;
        }
      }

      return null;
    },

    // Enforce Active Tool Eviction: Kick out user if currently in a disabled tool
    enforceActiveToolAccess: function () {
      const currentTool = this.getCurrentActiveTool();
      if (!currentTool) return;

      const toolInfo = this.getToolInfo(currentTool);
      if (!toolInfo) return;

      const isEnabled = this.isFeatureEnabled(toolInfo.cat, toolInfo.key);
      if (!isEnabled) {
        console.warn(`[PixKitRemote] Tool "${toolInfo.name}" (${currentTool}) has been disabled remotely by admin. Evicting user to studio home.`);
        
        this.showToolEvictedToast(toolInfo.name);

        if (this.platform === 'mobile') {
          setTimeout(() => {
            if (typeof window.go === 'function') {
              window.go('tools');
            } else {
              window.location.href = 'tools.html';
            }
          }, 1200);
          return;
        }

        // Check if on dedicated SEO tool page
        const pathname = window.location.pathname || '';
        if (pathname.includes(currentTool)) {
          setTimeout(() => {
            window.location.href = 'studio';
          }, 1200);
          return;
        }

        // Safely exit the tool workspace to home
        if (typeof window.showView === 'function') {
          window.showView('home');
        } else if (typeof window.renderViewDirect === 'function') {
          window.renderViewDirect('home');
        } else {
          window.location.hash = '#/home';
        }

        // Reset active tool references
        if (typeof window.activeTool !== 'undefined') window.activeTool = null;
        try { localStorage.setItem('pixkit_last_route', '#/home'); } catch (_) {}
        try { localStorage.removeItem('pixkit_target_route'); } catch (_) {}
      }
    },

    // Check if an entire category is completely disabled
    isCategoryAllDisabled: function (category) {
      if (!this.state || !this.state.featureFlags) return false;
      const flags = this.state.featureFlags;
      const catFlags = (flags.web && flags.web[category]) || flags[category];
      if (!catFlags || typeof catFlags !== 'object') return false;
      const values = Object.values(catFlags);
      if (values.length === 0) return false;
      return values.every(v => v === false);
    },

    // Clean, Minimal App-Themed Modal Popup
    showMaintenanceModal: function (title, message, icon = '🛠️') {
      const existing = document.getElementById('pixkit-maintenance-modal-backdrop');
      if (existing) existing.remove();

      const backdrop = document.createElement('div');
      backdrop.id = 'pixkit-maintenance-modal-backdrop';
      backdrop.style.cssText = `
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 999999999;
        background: rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        box-sizing: border-box;
        animation: pixkitFadeIn 0.2s cubic-bezier(0.16, 1, 0.3, 1) forwards;
      `;

      backdrop.innerHTML = `
        <div id="pixkit-maintenance-modal-card" style="width: 100%; max-width: 350px; background: var(--paper, #161713); border: 1px solid var(--line-strong, rgba(255, 255, 255, 0.12)); border-radius: 20px; padding: 28px 24px 22px; text-align: center; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.05); position: relative; box-sizing: border-box; font-family: 'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif; animation: pixkitPopIn 0.22s cubic-bezier(0.16, 1, 0.3, 1) forwards;">
          <button type="button" onclick="window.closePixKitMaintenanceModal()" aria-label="Close" style="position: absolute; top: 14px; right: 14px; width: 28px; height: 28px; border-radius: 8px; background: var(--soft, rgba(255, 255, 255, 0.05)); border: 1px solid var(--line, rgba(255, 255, 255, 0.08)); color: var(--muted, #85877F); display: flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.15s ease;" onmouseover="this.style.color='var(--ink, #fff)'; this.style.borderColor='var(--line-strong, #fff)';" onmouseout="this.style.color='var(--muted, #85877F)'; this.style.borderColor='var(--line, rgba(255, 255, 255, 0.08))';">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
          <div style="width: 44px; height: 44px; border-radius: 12px; background: var(--soft, rgba(255, 255, 255, 0.05)); border: 1px solid var(--line, rgba(255, 255, 255, 0.1)); display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; font-size: 20px;">
            ${icon}
          </div>
          <h3 style="font: 700 16.5px/1.3 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif; color: var(--ink, #FFFFFF); margin: 0 0 8px; letter-spacing: -0.015em;">
            ${this.escapeHtml(title)}
          </h3>
          <p style="font-size: 13.5px; line-height: 1.55; color: var(--muted, #8B8D85); margin: 0 0 22px; font-weight: 400;">
            ${this.escapeHtml(message)}
          </p>
          <button type="button" onclick="window.closePixKitMaintenanceModal()" style="width: 100%; padding: 11px 16px; border-radius: 10px; background: var(--lime, #D7F36A); color: #121310; font: 700 13px/1 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif; border: none; cursor: pointer; transition: transform 0.15s ease, filter 0.15s ease; box-shadow: 0 2px 8px rgba(215, 243, 106, 0.25);" onmouseover="this.style.filter='brightness(1.06)'; this.style.transform='translateY(-1px)';" onmouseout="this.style.filter='none'; this.style.transform='none';">
            Understood
          </button>
        </div>
      `;

      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          window.closePixKitMaintenanceModal();
        }
      });

      document.body.appendChild(backdrop);
    },

    showToolDisabledToast: function (toolName) {
      this.showMaintenanceModal(
        (toolName || 'Tool') + ' Paused',
        'This feature is temporarily paused for scheduled maintenance. Back shortly!',
        '🛠️'
      );
    },

    showToolEvictedToast: function (toolName) {
      this.showMaintenanceModal(
        (toolName || 'Feature') + ' Notice',
        'This feature was temporarily paused for scheduled maintenance. Safely returned to home.',
        '🛠️'
      );
    },

    // Enforce Community Feature Flags (Leaderboard, Support Modal, and Recent Files & History)
    applyCommunityFeatureFlags: function () {
      const isLeaderboard = this.isFeatureEnabled('community', 'leaderboard');
      const isSupport = this.isFeatureEnabled('community', 'supportModal');
      const isRecent = this.isFeatureEnabled('community', 'recentFiles');

      // Toggle CSS root flags on body
      if (document.body) {
        document.body.classList.toggle('pixkit-no-leaderboard', !isLeaderboard);
        document.body.classList.toggle('pixkit-no-support', !isSupport);
        document.body.classList.toggle('pixkit-no-recent', !isRecent);
      }

      // 1. Leaderboard: Keep icon visible, grey out and intercept clicks if paused
      const lbElements = document.querySelectorAll(
        '.leaderboard-bottom-arrow-wrap, .leaderboard-bottom-arrow-btn, #leaderboard-floating-trigger, .leaderboard-trigger, [data-community="leaderboard"], a[href*="view=leaderboard"]'
      );
      lbElements.forEach(el => {
        if (!isLeaderboard) {
          el.classList.add('pixkit-feature-disabled');
          if (!el._pixkitLbHandler) {
            el._pixkitLbHandler = (e) => {
              if (!PixKitRemote.isFeatureEnabled('community', 'leaderboard')) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                PixKitRemote.showMaintenanceModal(
                  'Leaderboard Paused',
                  'The Supporter Leaderboard is temporarily paused for routine moderation.',
                  '🏆'
                );
                return false;
              }
            };
            el.addEventListener('click', el._pixkitLbHandler, true);
          }
        } else {
          el.classList.remove('pixkit-feature-disabled');
          if (el._pixkitLbHandler) {
            el.removeEventListener('click', el._pixkitLbHandler, true);
            el._pixkitLbHandler = null;
          }
        }
      });

      // If user is currently looking at leaderboard, close it immediately
      if (!isLeaderboard && document.body && document.body.classList.contains('leaderboard-active')) {
        if (typeof window.closeLeaderboardScreen === 'function') {
          window.closeLeaderboardScreen();
        } else {
          document.body.classList.remove('leaderboard-active');
        }
      }

      // 2. Support Modal & Page: Keep icons visible, grey out and intercept clicks if paused
      const supportToast = document.getElementById('support-toast-card');
      if (!isSupport) {
        if (typeof window.dismissSupportToast === 'function') {
          window.dismissSupportToast();
        }
        if (supportToast) {
          supportToast.classList.remove('visible');
        }
      }

      const supportElements = document.querySelectorAll(
        '[data-community="supportModal"], a[href*="support"]:not(.support-back-btn), .leaderboard-support-btn'
      );
      supportElements.forEach(el => {
        if (!isSupport) {
          el.classList.add('pixkit-feature-disabled');
          if (!el._pixkitSupportHandler) {
            el._pixkitSupportHandler = (e) => {
              if (!PixKitRemote.isFeatureEnabled('community', 'supportModal')) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                PixKitRemote.showMaintenanceModal(
                  'Support Contributions Paused',
                  'Community contributions & donations are temporarily paused for maintenance. Back shortly!',
                  '☕'
                );
                return false;
              }
            };
            el.addEventListener('click', el._pixkitSupportHandler, true);
          }
        } else {
          el.classList.remove('pixkit-feature-disabled');
          if (el._pixkitSupportHandler) {
            el.removeEventListener('click', el._pixkitSupportHandler, true);
            el._pixkitSupportHandler = null;
          }
        }
      });

      // In-page handling if user visits support.html directly
      if (window.location.pathname.includes('support')) {
        let banner = document.getElementById('pixkit-support-paused-banner');
        if (!isSupport) {
          if (!banner) {
            banner = document.createElement('div');
            banner.id = 'pixkit-support-paused-banner';
            banner.style.cssText = `
              position: sticky;
              top: 0;
              z-index: 999999;
              background: #78350F;
              color: #FEF3C7;
              padding: 14px 24px;
              text-align: center;
              font-weight: 700;
              font-size: 13.5px;
              border-bottom: 2px solid #D97706;
              box-shadow: 0 4px 20px rgba(0,0,0,0.5);
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            `;
            banner.innerHTML = `
              ⚠️ <strong>Support Contributions Paused:</strong> Voluntary donations and sponsorships are temporarily closed for scheduled maintenance. All image & PDF tools remain 100% free and functional!
            `;
            document.body.prepend(banner);
          }
          const checkoutElements = document.querySelectorAll('.checkout-hero-btn, .gateway-tab, .currency-btn, #customAmountInput');
          checkoutElements.forEach(btn => {
            btn.style.opacity = '0.4';
            btn.style.pointerEvents = 'none';
          });
        } else {
          if (banner) banner.remove();
          const checkoutElements = document.querySelectorAll('.checkout-hero-btn, .gateway-tab, .currency-btn, #customAmountInput');
          checkoutElements.forEach(btn => {
            btn.style.removeProperty('opacity');
            btn.style.removeProperty('pointer-events');
          });
        }
      }

      // 3. Recent Files & History: Keep dock icon visible, grey out and intercept clicks if paused
      const dockBtn = document.getElementById('dock-btn-recent');
      if (dockBtn) {
        if (!isRecent) {
          dockBtn.classList.add('pixkit-tool-card-disabled');
          const tooltip = dockBtn.querySelector('.dock-tooltip');
          if (tooltip) tooltip.textContent = 'Recent Files (Temporarily Paused)';
          if (!dockBtn._pixkitRecentHandler) {
            dockBtn._pixkitRecentHandler = (e) => {
              if (!PixKitRemote.isFeatureEnabled('community', 'recentFiles')) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                PixKitRemote.showMaintenanceModal(
                  'Recent Files Paused',
                  'Recent Files & History is temporarily paused for routine maintenance.',
                  '📁'
                );
                return false;
              }
            };
            dockBtn.addEventListener('click', dockBtn._pixkitRecentHandler, true);
          }
        } else {
          dockBtn.classList.remove('pixkit-tool-card-disabled');
          const tooltip = dockBtn.querySelector('.dock-tooltip');
          if (tooltip) tooltip.textContent = 'Recent Files';
          if (dockBtn._pixkitRecentHandler) {
            dockBtn.removeEventListener('click', dockBtn._pixkitRecentHandler, true);
            dockBtn._pixkitRecentHandler = null;
          }
        }
      }

      // If user is currently looking at Recent Files and the flag gets turned off, evict back to home!
      if (!isRecent) {
        const hash = window.location.hash || '';
        const isCurrentRecent = hash.includes('recent') ||
          (typeof window.getActiveTool === 'function' && window.getActiveTool() === 'recent') ||
          document.getElementById('recent-view')?.classList.contains('active');

        if (isCurrentRecent) {
          if (typeof window.showView === 'function') {
            window.showView('home');
          } else {
            window.location.hash = '#/home';
          }
          this.showMaintenanceModal(
            'Recent Files Unavailable',
            'Recent Files & History is currently disabled for maintenance. Returned to home.',
            '📁'
          );
        }
      }
    },

    // Visually update tool cards and buttons in Home/Edit/Convert/Doc suites, hubs and landing pages
    applyToolCardsState: function () {
      const toolCards = document.querySelectorAll(
        '[onclick*="openToolWorkspace"], [onclick*="go("], .tool-row-card, .shortcut-pill, .seo-tool-card, .quick, .toolrow, a[href*=".html"]'
      );

      toolCards.forEach(card => {
        let toolId = null;
        const onclickAttr = card.getAttribute('onclick') || '';
        let match = onclickAttr.match(/openToolWorkspace\(['"]([^'"]+)['"]\)/);
        if (match && match[1]) {
          toolId = match[1];
        } else {
          match = onclickAttr.match(/go\(['"]([^'"]+)['"]\)/);
          if (match && match[1]) {
            toolId = match[1];
          } else {
            const href = card.getAttribute('href') || '';
            const hrefMatch = href.match(/([a-zA-Z0-9_-]+)(?:\.html)?$/);
            if (hrefMatch && hrefMatch[1]) {
              toolId = hrefMatch[1];
            }
          }
        }

        if (!toolId) return;
        const cleanToolId = String(toolId).toLowerCase().trim();
        if (['home', 'tools', 'files', 'settings', 'complete', 'privacy-policy', 'terms'].includes(cleanToolId)) {
          return;
        }

        const toolInfo = this.getToolInfo(cleanToolId);
        if (!toolInfo) return;

        const isEnabled = this.isFeatureEnabled(toolInfo.cat, toolInfo.key);
        if (!isEnabled) {
          card.classList.add('pixkit-tool-card-disabled');
          card.style.opacity = '0.35';
          card.style.filter = 'grayscale(1)';
          card.style.cursor = 'not-allowed';
          card.setAttribute('data-disabled-notice', toolInfo.name + ' is paused for maintenance');

          // Intercept click in capturing phase before workspace or navigation can fire
          if (!card._pixkitDisabledHandler) {
            card._pixkitDisabledHandler = (e) => {
              const currentEnabled = PixKitRemote.isFeatureEnabled(toolInfo.cat, toolInfo.key);
              if (!currentEnabled) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                PixKitRemote.showToolDisabledToast(toolInfo.name);
                return false;
              }
            };
            card.addEventListener('click', card._pixkitDisabledHandler, true);
          }
        } else {
          card.classList.remove('pixkit-tool-card-disabled');
          card.style.opacity = '';
          card.style.filter = '';
          card.style.cursor = '';
          card.removeAttribute('data-disabled-notice');
          if (card._pixkitDisabledHandler) {
            card.removeEventListener('click', card._pixkitDisabledHandler, true);
            card._pixkitDisabledHandler = null;
          }
        }
      });
      this.applySubFlags();
    },

    applySubFlags: function () {
      const flags = this.state && this.state.featureFlags;
      const platFlags = flags ? (flags[this.platform] || flags.web || {}) : {};
      const subFlags = platFlags.subFlags || {};
      const selectorMaps = {
        resize: {
          dimensionsInput: '#tool-resize-view #resize-w, #tool-resize-view #resize-h',
          aspectLock: '#tool-resize-view #aspect-btn',
          presetOriginal: '#tool-resize-view .preset-card:nth-child(1)',
          presetSquare: '#tool-resize-view .preset-card:nth-child(2)',
          presetStory: '#tool-resize-view .preset-card:nth-child(3)',
          presetSocial: '#tool-resize-view .preset-card:nth-child(4)',
          downloadBtn: '#tool-resize-view .btn-primary',
          applyBtn: '#tool-resize-view .btn-secondary',
          fullscreenBtn: '#tool-resize-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-resize-view [onclick*="undoEdit"]',
          resetBtn: '#tool-resize-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-resize-view .replace-dropdown-wrap'
        },
        crop: {
          cropBoxOverlay: '#tool-crop-view #crop-box, #tool-crop-view .crop-canvas-wrapper, #tool-crop-view #canvas-crop',
          presetFreeform: '#tool-crop-view .preset-card:nth-child(1), #tool-crop-view #crop-box, #tool-crop-view .crop-canvas-wrapper',
          presetSquare: '#tool-crop-view .preset-card:nth-child(2)',
          presetPortrait: '#tool-crop-view .preset-card:nth-child(3)',
          presetLandscape: '#tool-crop-view .preset-card:nth-child(4)',
          presetClassic: '#tool-crop-view .preset-card:nth-child(5)',
          presetStory: '#tool-crop-view .preset-card:nth-child(6)',
          downloadBtn: '#tool-crop-view .btn-primary',
          applyBtn: '#tool-crop-view .btn-secondary',
          fullscreenBtn: '#tool-crop-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-crop-view [onclick*="undoEdit"]',
          resetBtn: '#tool-crop-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-crop-view .replace-dropdown-wrap'
        },
        rotateFlip: {
          rotateLeft: '#tool-rotate-view [onclick*="stepRotate(-90)"]',
          rotateRight: '#tool-rotate-view [onclick*="stepRotate(90)"]',
          flipHoriz: '#tool-rotate-view [onclick*="flipAxis(\'h\')"]',
          flipVert: '#tool-rotate-view [onclick*="flipAxis(\'v\')"]',
          downloadBtn: '#tool-rotate-view .btn-primary',
          applyBtn: '#tool-rotate-view [onclick*="applyRotateAction(false)"]',
          fullscreenBtn: '#tool-rotate-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-rotate-view [onclick*="undoEdit"]',
          resetBtn: '#tool-rotate-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-rotate-view .replace-dropdown-wrap'
        },
        compress: {
          modeTarget: '#tool-compress-view #compress-tab-target',
          modePixels: '#tool-compress-view #compress-tab-pixels',
          modeManual: '#tool-compress-view #compress-tab-manual',
          targetSizeInput: '#tool-compress-view #compress-mode-target-panel',
          formatJpeg: '#tool-compress-view input[name="compress-format"][value="image/jpeg"]',
          formatWebp: '#tool-compress-view input[name="compress-format"][value="image/webp"]',
          downloadBtn: '#tool-compress-view .btn-primary',
          applyBtn: '#tool-compress-view [onclick*="applyCompressedToStudio"]',
          fullscreenBtn: '#tool-compress-view [onclick*="openFullscreenPreview"]',
          compareBtn: '#tool-compress-view #btn-compress-compare',
          replaceBtn: '#tool-compress-view .replace-dropdown-wrap'
        },
        adjust: {
          brightnessSlider: '#tool-adjust-view #adj-bright',
          contrastSlider: '#tool-adjust-view #adj-contrast',
          saturationSlider: '#tool-adjust-view #adj-sat',
          warmthSlider: '#tool-adjust-view #adj-warmth',
          downloadBtn: '#tool-adjust-view .btn-primary',
          applyBtn: '#tool-adjust-view .btn-secondary',
          fullscreenBtn: '#tool-adjust-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-adjust-view [onclick*="undoEdit"]',
          resetBtn: '#tool-adjust-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-adjust-view .replace-dropdown-wrap'
        },
        filters: {
          filterNatural: '#tool-filters-view .preset-card:nth-child(1)',
          filterBW: '#tool-filters-view .preset-card:nth-child(2)',
          filterVintage: '#tool-filters-view .preset-card:nth-child(3)',
          filterWarm: '#tool-filters-view .preset-card:nth-child(4)',
          filterCool: '#tool-filters-view .preset-card:nth-child(5)',
          filterCrisp: '#tool-filters-view .preset-card:nth-child(6)',
          downloadBtn: '#tool-filters-view .btn-primary',
          applyBtn: '#tool-filters-view .btn-secondary',
          fullscreenBtn: '#tool-filters-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-filters-view [onclick*="undoEdit"]',
          resetBtn: '#tool-filters-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-filters-view .replace-dropdown-wrap'
        },
        addText: {
          canvasTextDrag: '#tool-text-view #canvas-text',
          textContentInput: '#tool-text-view #txt-content',
          alignCenter: '#tool-text-view [onclick*="\'center\'"]',
          alignBottomRight: '#tool-text-view [onclick*="\'bottom-right\'"]',
          alignTopLeft: '#tool-text-view [onclick*="\'top-left\'"]',
          alignTopRight: '#tool-text-view [onclick*="\'top-right\'"]',
          fontSizeSlider: '#tool-text-view #txt-size',
          textColorPicker: '#tool-text-view #txt-color, #tool-text-view #txt-color-custom',
          downloadBtn: '#tool-text-view .btn-primary',
          applyBtn: '#tool-text-view .btn-secondary',
          fullscreenBtn: '#tool-text-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-text-view [onclick*="undoEdit"]',
          resetBtn: '#tool-text-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-text-view .replace-dropdown-wrap'
        },
        drawShapes: {
          canvasDraw: '#tool-draw-view #canvas-draw',
          clearAllBtn: '#tool-draw-view [onclick*="clearDrawings"]',
          modePen: '#tool-draw-view #tool-pen',
          modeMove: '#tool-draw-view #tool-move',
          shapeRect: '#tool-draw-view #tool-rect',
          shapeCircle: '#tool-draw-view #tool-circle',
          shapeArrow: '#tool-draw-view #tool-arrow-btn',
          strokeWidthSlider: '#tool-draw-view #draw-stroke',
          shapeColorPicker: '#tool-draw-view #draw-color, #tool-draw-view #draw-color-custom',
          downloadBtn: '#tool-draw-view .btn-primary',
          applyBtn: '#tool-draw-view [onclick*="commitDrawAction(false)"]',
          fullscreenBtn: '#tool-draw-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-draw-view [onclick*="undoEdit"]',
          resetBtn: '#tool-draw-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-draw-view .replace-dropdown-wrap'
        },
        blur: {
          canvasBlurDrag: '#tool-blur-view #canvas-blur-overlay, #tool-blur-view #canvas-blur',
          modeRadial: '#tool-blur-view #blur-mode-radial',
          modeTiltShift: '#tool-blur-view #blur-mode-tilt',
          modeBrush: '#tool-blur-view #blur-mode-brush',
          modeFull: '#tool-blur-view #blur-mode-full',
          typeGaussian: '#tool-blur-view #blur-type-gaussian',
          typePixelate: '#tool-blur-view #blur-type-pixelate',
          typeMotion: '#tool-blur-view #blur-type-motion',
          typeZoom: '#tool-blur-view #blur-type-zoom',
          typeFrosted: '#tool-blur-view #blur-type-frosted',
          blurRadiusSlider: '#tool-blur-view #blur-radius',
          focusAreaSlider: '#tool-blur-view #blur-focus-size',
          guidesToggle: '#tool-blur-view #blur-show-guides',
          downloadBtn: '#tool-blur-view .btn-primary',
          applyBtn: '#tool-blur-view [onclick*="commitBlurAction(false)"]',
          fullscreenBtn: '#tool-blur-view [onclick*="openFullscreenPreview"]',
          undoBtn: '#tool-blur-view [onclick*="undoEdit"]',
          resetBtn: '#tool-blur-view [onclick*="resetEdit"]',
          replaceBtn: '#tool-blur-view .replace-dropdown-wrap'
        },
        batchEdit: {
          compareBtn: '#tool-batch-edit-view [onclick*="toggleBatchCompare"]',
          fullscreenBtn: '#tool-batch-edit-view [onclick*="openFullscreenPreview"]',
          saveSingleBtn: '#tool-batch-edit-view [onclick*="downloadCurrentBatchImage"]',
          clearQueueBtn: '#tool-batch-edit-view [onclick*="clearBatchQueue"]',
          addPhotosBtn: '#tool-batch-edit-view [onclick*="triggerBatchUpload"]',
          loadSampleBtn: '#tool-batch-edit-view [onclick*="loadSampleBatchImages"]',
          scopeAll: '#tool-batch-edit-view #batch-scope-all-btn',
          scopeSingle: '#tool-batch-edit-view #batch-scope-single-btn',
          configCompress: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'compress\')"], #tool-batch-edit-view #batch-toggle-compress',
          configResize: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'resize\')"], #tool-batch-edit-view #batch-toggle-resize',
          configCrop: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'crop\')"], #tool-batch-edit-view #batch-toggle-crop',
          configRotate: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'rotate\')"], #tool-batch-edit-view #batch-toggle-rotate',
          configAdjust: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'adjust\')"], #tool-batch-edit-view #batch-toggle-adjust',
          configFilters: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'filters\')"], #tool-batch-edit-view #batch-toggle-filters',
          configBlur: '#tool-batch-edit-view [onclick*="openBatchToolDetail(\'blur\')"], #tool-batch-edit-view #batch-toggle-blur',
          processAllBtn: '#tool-batch-edit-view #btn-batch-process-all'
        },
        upscale: {
          saveSingleBtn: '#tool-upscale-view #web-upscale-hud-save-btn, #tool-upscale-view #web-upscale-download-btn',
          clearQueueBtn: '#tool-upscale-view #web-upscale-exit-batch-btn',
          replaceBtn: '#tool-upscale-view #web-upscale-replace-pill',
          addPhotosBtn: '#tool-upscale-view #upscale-slider-panel .batch-dock-btn-accent',
          scale2x: '#tool-upscale-view [onclick*="setWebUpscaleScale(2"]',
          scale3x: '#tool-upscale-view [onclick*="setWebUpscaleScale(3"]',
          scale4x: '#tool-upscale-view [onclick*="setWebUpscaleScale(4"]',
          clearCacheBtn: '#tool-upscale-view [onclick*="clearWebUpscaleCache"]',
          modelFast: '#tool-upscale-view [onclick*="setWebUpscaleModel(\'realesrgan-fast\'"]',
          modelPhotoPro: '#tool-upscale-view [onclick*="setWebUpscaleModel(\'realesrgan-x4plus\'"]',
          modelAnime: '#tool-upscale-view [onclick*="setWebUpscaleModel(\'realesr-anime\'"]',
          backendGpu: '#tool-upscale-view [onclick*="setWebUpscaleBackend(true"]',
          backendCpu: '#tool-upscale-view [onclick*="setWebUpscaleBackend(false"]',
          formatPng: '#tool-upscale-view [onclick*="setWebUpscaleMime(\'image/png\'"]',
          formatJpeg: '#tool-upscale-view [onclick*="setWebUpscaleMime(\'image/jpeg\'"]',
          formatWebp: '#tool-upscale-view [onclick*="setWebUpscaleMime(\'image/webp\'"]',
          upscaleRunBtn: '#tool-upscale-view #web-upscale-run-btn'
        },
        formatConverter: {
          fullscreenBtn: '#tool-convert-format-view [onclick*="openFullscreenPreview"]',
          replaceBtn: '#tool-convert-format-view .replace-dropdown-wrap',
          fmtJpeg: '#tool-convert-format-view #fmt-opt-jpeg',
          fmtPng: '#tool-convert-format-view #fmt-opt-png',
          fmtWebp: '#tool-convert-format-view #fmt-opt-webp',
          fmtAvif: '#tool-convert-format-view #fmt-opt-avif',
          fmtHeic: '#tool-convert-format-view #fmt-opt-heic',
          fmtSvg: '#tool-convert-format-view #fmt-opt-svg',
          fmtIco: '#tool-convert-format-view #fmt-opt-ico',
          fmtBmp: '#tool-convert-format-view #fmt-opt-bmp',
          qualitySlider: '#tool-convert-format-view #convert-quality-group',
          bgColorPicker: '#tool-convert-format-view #convert-bg-fill-group',
          downloadBtn: '#tool-convert-format-view #btn-convert-download',
          applyBtn: '#tool-convert-format-view [onclick*="commitConvertAction(false)"]'
        },
        heicToJpg: {
          fullscreenBtn: '#tool-convert-heic-view [onclick*="openFullscreenPreview"]',
          replaceBtn: '#tool-convert-heic-view .replace-dropdown-wrap',
          fmtJpg: '#tool-convert-heic-view #heic-fmt-jpg',
          fmtPng: '#tool-convert-heic-view #heic-fmt-png',
          qualitySlider: '#tool-convert-heic-view #heic-quality-group',
          downloadBtn: '#tool-convert-heic-view #btn-heic-download',
          applyBtn: '#tool-convert-heic-view [onclick*="commitHeicAction(false)"]'
        },
        svgToPng: {
          fullscreenBtn: '#tool-convert-svg-view [onclick*="openFullscreenPreview"]',
          replaceBtn: '#tool-convert-svg-view .replace-dropdown-wrap',
          demoSvgBtn: '#tool-convert-svg-view [onclick*="loadSampleSvgVector"]',
          scale1x: '#tool-convert-svg-view #svg-scale-1',
          scale2x: '#tool-convert-svg-view #svg-scale-2',
          scale3x: '#tool-convert-svg-view #svg-scale-3',
          scale4x: '#tool-convert-svg-view #svg-scale-4',
          customSizeInputs: '#tool-convert-svg-view #svg-custom-w, #tool-convert-svg-view #svg-custom-h, #tool-convert-svg-view #svg-aspect-lock',
          bgFillOptions: '#tool-convert-svg-view #svg-bg-transparent, #tool-convert-svg-view #svg-bg-white, #tool-convert-svg-view #svg-bg-black, #tool-convert-svg-view #svg-bg-custom',
          fmtPng: '#tool-convert-svg-view #svg-fmt-png',
          fmtWebp: '#tool-convert-svg-view #svg-fmt-webp',
          fmtJpg: '#tool-convert-svg-view #svg-fmt-jpeg',
          downloadBtn: '#tool-convert-svg-view #btn-svg-download',
          applyBtn: '#tool-convert-svg-view [onclick*="commitSvgAction(false)"]'
        },
        imageToIco: {
          replaceBtn: '#tool-convert-ico-view .replace-dropdown-wrap',
          size16: '#tool-convert-ico-view #ico-size-16',
          size32: '#tool-convert-ico-view #ico-size-32',
          size48: '#tool-convert-ico-view #ico-size-48',
          size64: '#tool-convert-ico-view #ico-size-64',
          size128: '#tool-convert-ico-view #ico-size-128',
          size256: '#tool-convert-ico-view #ico-size-256',
          bundlePresets: '#tool-convert-ico-view #ico-bundle-standard, #tool-convert-ico-view #ico-bundle-all, #tool-convert-ico-view #ico-bundle-single',
          fitMode: '#tool-convert-ico-view #ico-fit-cover, #tool-convert-ico-view #ico-fit-contain, #tool-convert-ico-view #ico-fit-stretch',
          copyHtmlBtn: '#tool-convert-ico-view [onclick*="copyIcoHtmlCode"]',
          downloadBtn: '#tool-convert-ico-view #btn-ico-download',
          applyBtn: '#tool-convert-ico-view [onclick*="commitIcoAction(false)"]'
        },
        imageToBase64: {
          wrapLinesBtn: '#tool-convert-base64-view #btn-base64-wrap',
          copyTopBtn: '#tool-convert-base64-view .stage-viewport [onclick*="copyBase64Code"]',
          downloadTxtTopBtn: '#tool-convert-base64-view .stage-viewport [onclick*="downloadBase64Snippet"]',
          replaceBtn: '#tool-convert-base64-view .replace-dropdown-wrap',
          typeDataUri: '#tool-convert-base64-view #base64-type-data-uri',
          typeHtmlImg: '#tool-convert-base64-view #base64-type-html-img',
          typeCssBg: '#tool-convert-base64-view #base64-type-css-bg',
          typeRaw: '#tool-convert-base64-view #base64-type-raw',
          typeMarkdown: '#tool-convert-base64-view #base64-type-markdown',
          typeJson: '#tool-convert-base64-view #base64-type-json',
          mimeTypes: '#tool-convert-base64-view #base64-mime-png, #tool-convert-base64-view #base64-mime-jpeg, #tool-convert-base64-view #base64-mime-webp',
          qualitySlider: '#tool-convert-base64-view #base64-quality-slider',
          resolutionScale: '#tool-convert-base64-view #base64-dim-orig, #tool-convert-base64-view #base64-dim-800, #tool-convert-base64-view #base64-dim-400, #tool-convert-base64-view #base64-dim-200',
          copyBtn: '#tool-convert-base64-view #btn-base64-copy-main',
          downloadTxtBtn: '#tool-convert-base64-view aside [onclick*="downloadBase64Snippet"]'
        },
        imageToPdf: {
          replaceBtn: '#tool-convert-pdf-view .replace-dropdown-wrap',
          pageSize: '#tool-convert-pdf-view #pdf-size-a4, #tool-convert-pdf-view #pdf-size-letter, #tool-convert-pdf-view #pdf-size-legal, #tool-convert-pdf-view #pdf-size-auto',
          pageOrientation: '#tool-convert-pdf-view #pdf-orientation-group',
          pageMargins: '#tool-convert-pdf-view #pdf-margin-group',
          imagePlacement: '#tool-convert-pdf-view #pdf-fit-contain, #tool-convert-pdf-view #pdf-fit-cover, #tool-convert-pdf-view #pdf-fit-original',
          pdfQuality: '#tool-convert-pdf-view #pdf-quality-high, #tool-convert-pdf-view #pdf-quality-medium',
          downloadBtn: '#tool-convert-pdf-view #btn-pdf-download',
          previewTabBtn: '#tool-convert-pdf-view [onclick*="previewPdfInNewTab"]'
        },
        batchConvert: {
          compareBtn: '#tool-batch-convert-view [onclick*="toggleBatchConvertCompare"]',
          fullscreenBtn: '#tool-batch-convert-view [onclick*="openFullscreenPreview"]',
          saveSingleBtn: '#tool-batch-convert-view [onclick*="downloadCurrentBatchConvertImage"]',
          clearQueueBtn: '#tool-batch-convert-view [onclick*="clearBatchConvertQueue"]',
          loadSampleBtn: '#tool-batch-convert-view [onclick*="loadSampleBatchConvertImages"]',
          addFilesBtn: '#tool-batch-convert-view [onclick*="batch-conv-files-input"]',
          resetAllBtn: '#tool-batch-convert-view [onclick*="resetAllBatchConvertOperations"]',
          configFormat: '#tool-batch-convert-view [onclick*="openBatchConvertToolDetail(\'format\')"], #tool-batch-convert-view #batch-conv-toggle-format',
          configSvg: '#tool-batch-convert-view [onclick*="openBatchConvertToolDetail(\'svg\')"], #tool-batch-convert-view #batch-conv-toggle-svg',
          configPdf: '#tool-batch-convert-view [onclick*="openBatchConvertToolDetail(\'pdf\')"], #tool-batch-convert-view #batch-conv-toggle-pdf',
          processAllBtn: '#tool-batch-convert-view #btn-batch-conv-process-all'
        },
        mergePdf: {
          clearAllBtn: '#tool-doc-merge-pdf-view [onclick*="resetPdfMerge"]',
          samplePdfsBtn: '#tool-doc-merge-pdf-view [onclick*="loadSamplePdfsForMerge"]',
          addPdfsBtn: '#tool-doc-merge-pdf-view .replace-dropdown-wrap',
          outputNameInput: '#tool-doc-merge-pdf-view #pdf-merge-output-name',
          downloadBtn: '#tool-doc-merge-pdf-view #btn-pdf-merge-download',
          previewTabBtn: '#tool-doc-merge-pdf-view #btn-pdf-merge-preview'
        },
        pdfToImages: {
          replaceBtn: '#tool-doc-pdf-to-images-view .replace-dropdown-wrap',
          fmtPng: '#tool-doc-pdf-to-images-view #pdf-fmt-png',
          fmtJpg: '#tool-doc-pdf-to-images-view #pdf-fmt-jpg',
          fmtWebp: '#tool-doc-pdf-to-images-view #pdf-fmt-webp',
          scale1x: '#tool-doc-pdf-to-images-view #pdf-scale-1',
          scale2x: '#tool-doc-pdf-to-images-view #pdf-scale-2',
          scale3x: '#tool-doc-pdf-to-images-view #pdf-scale-3',
          qualitySlider: '#tool-doc-pdf-to-images-view #pdf-extract-quality-slider',
          pageRangeOptions: '#tool-doc-pdf-to-images-view #pdf-range-all, #tool-doc-pdf-to-images-view #pdf-range-selected, #tool-doc-pdf-to-images-view #pdf-range-custom, #tool-doc-pdf-to-images-view #pdf-custom-range-input',
          downloadZipBtn: '#tool-doc-pdf-to-images-view #btn-pdf-download-zip',
          downloadSingleBtn: '#tool-doc-pdf-to-images-view #btn-pdf-download-single',
          openStudioBtn: '#tool-doc-pdf-to-images-view #btn-pdf-open-studio'
        },
        splitPdf: {
          selectHelpers: '#tool-doc-split-pdf-view [onclick*="selectPdfSplitPages"]',
          clearAllBtn: '#tool-doc-split-pdf-view [onclick*="resetPdfSplit"]',
          replaceBtn: '#tool-doc-split-pdf-view .replace-dropdown-wrap',
          splitMethod: '#tool-doc-split-pdf-view #pdf-split-mode',
          rangesInput: '#tool-doc-split-pdf-view #pdf-split-ranges-input, #tool-doc-split-pdf-view #pdf-split-chunk-size',
          outputPrefixInput: '#tool-doc-split-pdf-view #pdf-split-output-prefix',
          downloadBtn: '#tool-doc-split-pdf-view #btn-pdf-split-execute',
          previewTabBtn: '#tool-doc-split-pdf-view #btn-pdf-split-preview'
        },
        compressPdf: {
          replaceBtn: '#tool-doc-compress-pdf-view .replace-dropdown-wrap',
          presetExtreme: '#tool-doc-compress-pdf-view #preset-card-extreme',
          presetBalanced: '#tool-doc-compress-pdf-view #preset-card-balanced',
          presetHigh: '#tool-doc-compress-pdf-view #preset-card-low',
          presetCustom: '#tool-doc-compress-pdf-view #preset-card-custom',
          customControls: '#tool-doc-compress-pdf-view #pdf-compress-custom-controls',
          outputNameInput: '#tool-doc-compress-pdf-view #pdf-compress-output-name',
          downloadBtn: '#tool-doc-compress-pdf-view #btn-pdf-compress-execute',
          previewTabBtn: '#tool-doc-compress-pdf-view #btn-pdf-compress-preview'
        },
        rotatePdf: {
          replaceBtn: '#tool-doc-rotate-pdf-view .replace-dropdown-wrap',
          rotateLeft90: '#tool-doc-rotate-pdf-view [onclick*="rotateAllPdfPages(-90)"]',
          rotateRight90: '#tool-doc-rotate-pdf-view [onclick*="rotateAllPdfPages(90)"]',
          flip180: '#tool-doc-rotate-pdf-view [onclick*="rotateAllPdfPages(180)"]',
          reset0: '#tool-doc-rotate-pdf-view [onclick*="resetAllPdfPageRotations"]',
          targetFilter: '#tool-doc-rotate-pdf-view #pdf-rotate-filter',
          outputNameInput: '#tool-doc-rotate-pdf-view #pdf-rotate-output-name',
          downloadBtn: '#tool-doc-rotate-pdf-view #btn-pdf-rotate-execute',
          previewTabBtn: '#tool-doc-rotate-pdf-view #btn-pdf-rotate-preview'
        },
        deletePdfPages: {
          replaceBtn: '#tool-doc-delete-pdf-view .replace-dropdown-wrap',
          pagesInput: '#tool-doc-delete-pdf-view #pdf-delete-range-input',
          delFirst: '#tool-doc-delete-pdf-view [onclick*="setPdfDeleteFilter(\'first\')"]',
          delLast: '#tool-doc-delete-pdf-view [onclick*="setPdfDeleteFilter(\'last\')"]',
          delOdd: '#tool-doc-delete-pdf-view [onclick*="setPdfDeleteFilter(\'odd\')"]',
          delEven: '#tool-doc-delete-pdf-view [onclick*="setPdfDeleteFilter(\'even\')"]',
          outputNameInput: '#tool-doc-delete-pdf-view #pdf-delete-output-name',
          downloadBtn: '#tool-doc-delete-pdf-view #btn-pdf-delete-execute',
          previewTabBtn: '#tool-doc-delete-pdf-view #btn-pdf-delete-preview'
        },
        batchPdf: {
          fullscreenBtn: '#tool-batch-pdf-view [onclick*="openFullscreenPreview"]',
          saveSingleBtn: '#tool-batch-pdf-view [onclick*="downloadActiveBatchPdf"]',
          clearQueueBtn: '#tool-batch-pdf-view [onclick*="clearBatchPdfQueue"]',
          loadSampleBtn: '#tool-batch-pdf-view [onclick*="loadSampleBatchPdf"]',
          addPdfsBtn: '#tool-batch-pdf-view [onclick*="batch-pdf-files-input"]',
          resetAllBtn: '#tool-batch-pdf-view [onclick*="resetBatchPdfConfigs"]',
          configCompress: '#tool-batch-pdf-view [onclick*="openBatchPdfToolDetail(\'compress\')"], #tool-batch-pdf-view #batch-pdf-toggle-compress',
          configToImages: '#tool-batch-pdf-view [onclick*="openBatchPdfToolDetail(\'to-images\')"], #tool-batch-pdf-view #batch-pdf-toggle-to-images',
          configWatermark: '#tool-batch-pdf-view [onclick*="openBatchPdfToolDetail(\'watermark\')"], #tool-batch-pdf-view #batch-pdf-toggle-watermark',
          processAllBtn: '#tool-batch-pdf-view #btn-batch-pdf-process'
        }
      };

      const blockEvents = ['click', 'mousedown', 'pointerdown', 'touchstart', 'input', 'keydown'];
      const showSubBlockPopup = () => {
        if (typeof this.showToolDisabledToast === 'function') {
          this.showToolDisabledToast('This feature is temporarily unavailable and will be back soon');
        } else if (window.showToast) {
          window.showToast('⚠️ This feature is temporarily blocked and will be back soon.');
        }
      };

      // First track which elements should be blocked by at least one active subFlag
      const blockedEls = new Set();
      Object.keys(selectorMaps).forEach(toolKey => {
        const toolFlags = subFlags[toolKey] || {};
        const map = selectorMaps[toolKey];
        Object.keys(map).forEach(key => {
          if (toolFlags[key] === false) {
            document.querySelectorAll(map[key]).forEach(el => blockedEls.add(el));
          }
        });
      });

      // Apply or restore across all mapped elements
      Object.keys(selectorMaps).forEach(toolKey => {
        const map = selectorMaps[toolKey];
        Object.keys(map).forEach(key => {
          document.querySelectorAll(map[key]).forEach(el => {
            if (blockedEls.has(el)) {
              el.style.pointerEvents = 'auto';
              el.style.opacity = '0.4';
              el.style.filter = 'grayscale(0.75)';
              el.style.cursor = 'not-allowed';
              el.setAttribute('aria-disabled', 'true');
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                el.readOnly = true;
              }
              if (!el._pixkitSubBlockHandler) {
                el._pixkitSubBlockHandler = function (e) {
                  e.preventDefault();
                  e.stopPropagation();
                  e.stopImmediatePropagation();
                  if (e.type === 'click' || e.type === 'pointerdown' || e.type === 'touchstart') {
                    showSubBlockPopup();
                  }
                  return false;
                };
                blockEvents.forEach(ev => el.addEventListener(ev, el._pixkitSubBlockHandler, true));
              }
            } else if (el.getAttribute('aria-disabled') === 'true') {
              el.style.pointerEvents = '';
              el.style.opacity = '';
              el.style.filter = '';
              el.style.cursor = '';
              el.removeAttribute('aria-disabled');
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                el.readOnly = false;
              }
              if (el._pixkitSubBlockHandler) {
                blockEvents.forEach(ev => el.removeEventListener(ev, el._pixkitSubBlockHandler, true));
                el._pixkitSubBlockHandler = null;
              }
            }
          });
        });
      });
    },

    // Evaluate ecosystem state and render maintenance overlay, broadcast banner, and flag rules
    evaluateState: function () {
      if (!this.state) return;

      // 1. Maintenance Check
      if (this.isMaintenanceActive()) {
        this.renderMaintenanceOverlay();
      } else {
        this.removeMaintenanceOverlay();
      }

      // 2. Broadcast Announcement Check
      if (this.state.broadcast && this.state.broadcast.enabled) {
        this.renderBroadcastBanner(this.state.broadcast);
      } else {
        this.removeBroadcastBanner();
      }

      // 3. Community Feature Flags Check (Leaderboard & Support Modal)
      this.applyCommunityFeatureFlags();

      // 4. Tool Cards Visual State (Paused/Active Badging)
      this.applyToolCardsState();

      // 5. Active Tool Eviction Check (Kick out if tool was closed while in use)
      this.enforceActiveToolAccess();

      // 6. App Version Control & Fleet Policy Enforcement
      this.enforceVersionPolicy();
    },

    semverCompare: function (v1, v2) {
      if (!v1 || !v2) return 0;
      const p1 = String(v1).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
      const p2 = String(v2).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
      const len = Math.max(p1.length, p2.length);
      for (let i = 0; i < len; i++) {
        const a = p1[i] || 0;
        const b = p2[i] || 0;
        if (a > b) return 1;
        if (a < b) return -1;
      }
      return 0;
    },

    enforceVersionPolicy: function () {
      if (!this.state) return;

      let clientVersion = this.appVersion || '1.0.2';
      if (clientVersion === '1.0.1') clientVersion = '1.0.2';
      const isMobile = this.platform === 'mobile';

      // 1. Check Version Registry (Per-Version Controls)
      const registry = this.state.versionRegistry ? (this.state.versionRegistry[this.platform] || []) : [];
      const versionEntry = Array.isArray(registry) ? registry.find(v => v.versionName === clientVersion) : null;

      // Check Per-Version Master Kill-Switch
      if (versionEntry && versionEntry.disabled) {
        this.renderForceUpdateOverlay({
          latestVersion: this.state.versionControl?.mobile?.latestVersion || '1.0.3',
          updateUrl: versionEntry.updatePrompt?.updateUrl || this.state.versionControl?.mobile?.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
          notes: versionEntry.disabledMessage || `Version ${clientVersion} has been retired. Please update to continue creating.`
        }, clientVersion, 'Version Retired');
        return;
      } else {
        this.removeForceUpdateOverlay();
      }

      // Check Per-Version Update Prompt
      if (versionEntry && versionEntry.updatePrompt && versionEntry.updatePrompt.enabled) {
        const prompt = versionEntry.updatePrompt;
        const targetVer = prompt.targetVersion || this.state.versionControl?.mobile?.latestVersion || '1.0.3';
        const allowSkip = prompt.allowSkip !== false && prompt.type !== 'force';

        if (allowSkip) {
          const cooldownKey = 'pixkit_update_cooldown_' + targetVer;
          let isCooling = false;
          try {
            const until = parseInt(localStorage.getItem(cooldownKey) || '0', 10);
            if (Date.now() < until) isCooling = true;
          } catch (_) {}

          if (!isCooling) {
            this.renderMobileUpdateDialog({
              title: prompt.title || `PixKit ${targetVer} is Available`,
              notes: prompt.notes || ['Performance improvements', 'Bug fixes'],
              targetVersion: targetVer,
              updateUrl: prompt.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
              allowSkip: true
            });
            return;
          }
        } else {
          this.renderMobileUpdateDialog({
            title: prompt.title || `PixKit ${targetVer} is Available`,
            notes: prompt.notes || ['Performance improvements', 'Bug fixes'],
            targetVersion: targetVer,
            updateUrl: prompt.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
            allowSkip: false
          });
          return;
        }
      } else {
        this.removeMobileUpdateDialog();
      }

      // Fallback: General Version Policy (Fleet Wide Policy)
      const policy = this.state.versionControl ? this.state.versionControl[this.platform] : null;
      if (!policy) return;

      const minVer = policy.minSupportedVersion || '1.0.0';
      const latestVer = policy.latestVersion || '1.0.0';
      const forceUpdate = !!policy.forceUpdate;

      const isBelowMin = this.semverCompare(clientVersion, minVer) < 0;
      const isBelowLatest = this.semverCompare(clientVersion, latestVer) < 0;

      if ((isBelowMin && forceUpdate) || (isBelowLatest && policy.updatePrompt)) {
        const allowSkip = policy.allowSkip !== false && !forceUpdate;
        const targetVer = latestVer;

        if (allowSkip) {
          const cooldownKey = 'pixkit_update_cooldown_' + targetVer;
          let isCooling = false;
          try {
            const until = parseInt(localStorage.getItem(cooldownKey) || '0', 10);
            if (Date.now() < until) isCooling = true;
          } catch (_) {}

          if (!isCooling) {
            this.renderMobileUpdateDialog({
              title: policy.updateTitle || `PixKit ${targetVer} is Available`,
              notes: Array.isArray(policy.notes) ? policy.notes : (policy.notes ? policy.notes.split('\n') : ['Bug fixes and performance improvements']),
              targetVersion: targetVer,
              updateUrl: policy.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
              allowSkip: true
            });
            return;
          }
        } else {
          this.renderMobileUpdateDialog({
            title: policy.updateTitle || `PixKit ${targetVer} is Available`,
            notes: Array.isArray(policy.notes) ? policy.notes : (policy.notes ? policy.notes.split('\n') : ['Bug fixes and performance improvements']),
            targetVersion: targetVer,
            updateUrl: policy.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
            allowSkip: false
          });
          return;
        }
      } else {
        this.removeMobileUpdateDialog();
        this.removeForceUpdateOverlay();
      }

      // Soft Update Notification for Web/Desktop
      if (!isMobile && isBelowLatest) {
        const dismissedKey = 'pixkit_dismissed_update_' + latestVer;
        try {
          if (!sessionStorage.getItem(dismissedKey)) {
            this.renderSoftUpdateToast(policy, clientVersion);
          }
        } catch (_) {}
      } else if (!isMobile) {
        this.removeSoftUpdateToast();
      }
    },

    renderMobileUpdateDialog: function (config) {
      let modal = document.getElementById('pixkit-mobile-update-modal');
      const targetVer = config.targetVersion || '1.0.3';
      const title = config.title || `PixKit ${targetVer} is Available`;
      const updateUrl = config.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio';
      const notesList = Array.isArray(config.notes) ? config.notes : (typeof config.notes === 'string' ? config.notes.split('\n') : ['Bug fixes and performance improvements']);
      const allowSkip = config.allowSkip !== false;

      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'pixkit-mobile-update-modal';
        modal.style.cssText = `
          position: fixed;
          inset: 0;
          z-index: 999999999;
          background: rgba(10, 11, 8, 0.82);
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
          box-sizing: border-box;
          font-family: -apple-system, BlinkMacSystemFont, "DM Sans", "Segoe UI", Roboto, sans-serif;
          animation: pixkitFadeIn 0.22s ease-out;
        `;
        document.body.appendChild(modal);
      }

      const notesHtml = notesList.map(s => String(s).trim().replace(/^[-•*]\s*/, '')).filter(Boolean).map(n => `
        <li style="display: flex; align-items: flex-start; gap: 8px; margin-bottom: 6px; font-size: 12px; color: #c4c7b8; line-height: 1.45;">
          <span style="color: #d7f36a; font-weight: 800; line-height: 1.2;">✓</span>
          <span>${this.escapeHtml(n)}</span>
        </li>
      `).join('');

      modal.innerHTML = `
        <div style="width: 100%; max-width: 360px; background: linear-gradient(180deg, #181a13 0%, #12130e 100%); border: 1px solid #2a2d21; border-top: 1px solid rgba(215, 243, 106, 0.28); border-radius: 24px; padding: 26px 20px 22px; box-shadow: 0 16px 50px rgba(0, 0, 0, 0.75); box-sizing: border-box; text-align: center; animation: pixkitPopIn 0.25s cubic-bezier(0.16, 1, 0.3, 1) forwards;">
          <div style="width: 48px; height: 48px; border-radius: 16px; background: rgba(215, 243, 106, 0.12); color: #d7f36a; display: inline-flex; align-items: center; justify-content: center; font-size: 24px; margin-bottom: 14px; border: 1px solid rgba(215, 243, 106, 0.28);">
            ✳
          </div>
          
          <div style="display: inline-block; padding: 3px 12px; border-radius: 999px; background: ${allowSkip ? 'rgba(215, 243, 106, 0.12)' : 'rgba(255, 255, 255, 0.08)'}; border: 1px solid ${allowSkip ? 'rgba(215, 243, 106, 0.25)' : 'rgba(255, 255, 255, 0.16)'}; font-size: 10.5px; font-weight: 800; color: ${allowSkip ? '#d7f36a' : '#f2f3ec'}; text-transform: uppercase; letter-spacing: 0.8px; margin-bottom: 10px;">
            ${allowSkip ? 'New Version Available' : 'Update Required'}
          </div>

          <h2 style="font-size: 19px; font-weight: 800; margin: 0 0 6px; color: #ffffff; letter-spacing: -0.4px;">${this.escapeHtml(title)}</h2>
          <p style="font-size: 12.5px; line-height: 1.45; color: #9fa197; margin: 0 0 16px;">
            ${allowSkip ? `A newer build (v${this.escapeHtml(targetVer)}) is ready. Update now for the latest features and fixes.` : `Your current app build requires an update to v${this.escapeHtml(targetVer)} to continue.`}
          </p>

          <div style="background: rgba(0, 0, 0, 0.35); border: 1px solid #282a20; border-radius: 14px; padding: 12px 14px; margin-bottom: 18px; text-align: left;">
            <div style="font-size: 10px; font-weight: 800; text-transform: uppercase; color: #d7f36a; letter-spacing: 0.5px; margin-bottom: 8px;">What's New in v${this.escapeHtml(targetVer)}:</div>
            <ul style="margin: 0; padding: 0; list-style: none;">
              ${notesHtml}
            </ul>
          </div>

          <div style="display: flex; flex-direction: column; gap: 9px;">
            <a href="${this.escapeHtml(updateUrl)}" target="_blank" onclick="PixKitRemote.handleOpenStore('${this.escapeHtml(updateUrl)}')" style="display: block; width: 100%; box-sizing: border-box; text-align: center; background: linear-gradient(180deg, #e4fb7c 0%, #d7f36a 55%, #c0de4d 100%); color: #14160d; font-weight: 800; font-size: 13.5px; padding: 13px 20px; border-radius: 14px; text-decoration: none; border: 1px solid #a8c838; border-top: 1px solid #f2ffd0; box-shadow: 0 4px 18px rgba(215, 243, 106, 0.3); cursor: pointer;">
              Update via Google Play &rarr;
            </a>
            ${allowSkip ? `
              <button type="button" onclick="PixKitRemote.dismissMobileUpdate('${this.escapeHtml(targetVer)}')" style="width: 100%; box-sizing: border-box; background: rgba(255, 255, 255, 0.04); border: 1px solid #282a20; color: #9fa197; font-weight: 700; font-size: 12px; padding: 11px 18px; border-radius: 12px; cursor: pointer; transition: background 0.15s ease;">
                Remind Me Later
              </button>
            ` : ''}
          </div>
        </div>
      `;
      document.body.style.overflow = 'hidden';
    },

    dismissMobileUpdate: function (targetVer) {
      try {
        const cooldownKey = 'pixkit_update_cooldown_' + targetVer;
        localStorage.setItem(cooldownKey, String(Date.now() + 86400000));
      } catch (_) {}
      this.removeMobileUpdateDialog();
      this.removeForceUpdateOverlay();
    },

    removeMobileUpdateDialog: function () {
      const modal = document.getElementById('pixkit-mobile-update-modal');
      if (modal) {
        modal.remove();
        document.body.style.overflow = '';
      }
    },

    handleOpenStore: function (url) {
      try {
        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser) {
          window.Capacitor.Plugins.Browser.open({ url: url });
        }
      } catch (_) {}
    },

    renderVersionCustomBanner: function (text) {
      let banner = document.getElementById('pixkit-version-custom-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'pixkit-version-custom-banner';
        banner.style.cssText = `
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          z-index: 999990;
          background: linear-gradient(90deg, #1b2e10 0%, #15220c 100%);
          border-bottom: 1px solid #36501c;
          color: #d7f36a;
          padding: 8px 16px;
          font-size: 11px;
          font-weight: 700;
          text-align: center;
          font-family: -apple-system, BlinkMacSystemFont, "DM Sans", sans-serif;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
        `;
        document.body.appendChild(banner);
      }
      banner.innerHTML = `<span>⚡</span> <span>${this.escapeHtml(text)}</span>`;
    },

    removeVersionCustomBanner: function () {
      const banner = document.getElementById('pixkit-version-custom-banner');
      if (banner) banner.remove();
    },

    renderForceUpdateOverlay: function (policy, clientVersion, customTitle) {
      const allowSkip = policy.allowSkip === true;
      const notes = Array.isArray(policy.notes) ? policy.notes : (typeof policy.notes === 'string' ? policy.notes.split('\n') : ['Performance enhancements', 'Bug fixes']);
      this.renderMobileUpdateDialog({
        title: customTitle || policy.updateTitle || `PixKit ${policy.latestVersion || '1.0.3'} is Available`,
        notes: notes,
        targetVersion: policy.latestVersion || '1.0.3',
        updateUrl: policy.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio',
        allowSkip: allowSkip
      });
    },

    removeForceUpdateOverlay: function () {
      this.removeMobileUpdateDialog();
      const overlay = document.getElementById('pixkit-force-update-screen') || document.getElementById('pixkit-mobile-force-update-screen');
      if (overlay) {
        overlay.remove();
        document.body.style.overflow = '';
      }
    },

    renderSoftUpdateToast: function (policy, clientVersion) {
      let toast = document.getElementById('pixkit-soft-update-toast');
      const latestVer = policy.latestVersion || '1.2.0';
      const updateUrl = policy.updateUrl || 'https://play.google.com/store/apps/details?id=com.pixkit.studio';

      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'pixkit-soft-update-toast';
        toast.style.cssText = `
          position: fixed;
          bottom: 24px;
          right: 24px;
          z-index: 999998;
          background: #1A1C16;
          color: #F2F3EC;
          border: 1px solid #38BDF8;
          padding: 14px 18px;
          border-radius: 16px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          font-size: 13px;
          font-weight: 700;
          box-shadow: 0 16px 40px rgba(0,0,0,0.65);
          display: flex;
          align-items: center;
          gap: 14px;
          max-width: 420px;
          transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        `;
        document.body.appendChild(toast);
      }

      toast.innerHTML = `
        <span style="font-size: 20px;">🚀</span>
        <div style="flex: 1; line-height: 1.35;">
          <div style="font-weight: 800; color: #FFFFFF;">PixKit v${this.escapeHtml(latestVer)} Available</div>
          <div style="font-size: 11.5px; color: #9FA197;">Update now for improved performance.</div>
        </div>
        <div style="display: flex; gap: 8px; align-items: center;">
          <a href="${this.escapeHtml(updateUrl)}" target="_blank" style="background: #38BDF8; color: #0F172A; padding: 6px 14px; border-radius: 999px; text-decoration: none; font-size: 11.5px; font-weight: 800; white-space: nowrap;">Update</a>
          <button onclick="PixKitRemote.dismissSoftUpdate('${this.escapeHtml(latestVer)}')" style="background:none; border:none; color:#71717A; cursor:pointer; font-size:16px; font-weight:800; padding:2px 6px;">&times;</button>
        </div>
      `;
    },

    dismissSoftUpdate: function (latestVer) {
      if (latestVer) {
        try { sessionStorage.setItem('pixkit_dismissed_update_' + latestVer, 'true'); } catch (_) {}
      }
      this.removeSoftUpdateToast();
    },

    removeSoftUpdateToast: function () {
      const toast = document.getElementById('pixkit-soft-update-toast');
      if (toast) toast.remove();
    },

    renderMaintenanceOverlay: function () {
      let overlay = document.getElementById('pixkit-maintenance-screen');
      const msg = this.state.maintenance?.message || {
        headline: 'PixKit is undergoing scheduled maintenance',
        body: 'Our studio is undergoing a quick cloud & engine upgrade. All your local files remain 100% private and safe on your device.',
        estimatedUptime: 'A few moments'
      };

      if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'pixkit-maintenance-screen';
        overlay.style.cssText = `
          position: fixed;
          inset: 0;
          z-index: 99999999;
          background: rgba(18, 19, 16, 0.98);
          backdrop-filter: blur(20px);
          -webkit-backdrop-filter: blur(20px);
          color: #F2F3EC;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding: 24px;
          text-align: center;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        `;
        document.body.appendChild(overlay);
      }

      overlay.innerHTML = `
        <div style="max-width: 500px; background: #1A1C16; border: 1px solid #292B23; padding: 42px 36px; border-radius: 24px; box-shadow: 0 24px 70px rgba(0,0,0,0.7);">
          <div style="width: 58px; height: 58px; border-radius: 18px; background: rgba(215, 243, 106, 0.12); color: #D7F36A; display: inline-flex; align-items: center; justify-content: center; font-size: 26px; margin-bottom: 22px; border: 1px solid rgba(215, 243, 106, 0.25);">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
            </svg>
          </div>
          <h2 style="font-size: 22px; font-weight: 800; margin: 0 0 12px; color: #FFFFFF; letter-spacing: -0.02em;">${msg.headline}</h2>
          <p style="font-size: 14px; line-height: 1.6; color: #9FA197; margin: 0 0 24px;">${msg.body}</p>
          ${msg.estimatedUptime ? `<div style="display: inline-block; padding: 6px 16px; border-radius: 999px; background: #22241D; border: 1px solid #3D4034; font-size: 12px; font-weight: 700; color: #D7F36A; margin-bottom: 24px;">Estimated return: ${msg.estimatedUptime}</div>` : ''}
          <div>
            <button onclick="PixKitRemote.sync()" style="padding: 11px 24px; border-radius: 12px; background: #D7F36A; color: #121310; font-size: 13.5px; font-weight: 800; border: none; cursor: pointer; transition: transform 0.15s ease;">
              Check Again
            </button>
          </div>
        </div>
      `;
      document.body.style.overflow = 'hidden';
    },

    removeMaintenanceOverlay: function () {
      const overlay = document.getElementById('pixkit-maintenance-screen');
      if (overlay) {
        overlay.remove();
        document.body.style.overflow = '';
      }
    },

    renderBroadcastBanner: function (b) {
      if (!b || !b.enabled) {
        this.removeBroadcastBanner();
        return;
      }

      // Platform targeting check: all, web, mobile
      if (b.targetPlatform && b.targetPlatform !== 'all' && b.targetPlatform !== this.platform) {
        this.removeBroadcastBanner();
        return;
      }

      // Dismissal memory check for this specific broadcast
      const broadcastKey = b.id || ((b.headline || '') + '_' + (b.message ? b.message.slice(0, 15) : ''));
      if (b.dismissible !== false) {
        try {
          if (sessionStorage.getItem('pixkit_dismissed_bc_' + broadcastKey)) {
            this.removeBroadcastBanner();
            return;
          }
        } catch (_) {}
      }

      // Theme styling and defaults
      const themes = {
        announcement: { bg: '#D7F36A', color: '#121310', btnBg: '#121310', btnColor: '#FFFFFF', icon: '✨' },
        info:         { bg: '#38BDF8', color: '#0F172A', btnBg: '#0F172A', btnColor: '#FFFFFF', icon: 'ℹ️' },
        warning:      { bg: '#F59E0B', color: '#18181B', btnBg: '#18181B', btnColor: '#FFFFFF', icon: '🛠️' },
        urgent:       { bg: '#EF4444', color: '#FFFFFF', btnBg: '#FFFFFF', btnColor: '#EF4444', icon: '🚨' },
        purple:       { bg: '#A855F7', color: '#FFFFFF', btnBg: '#FFFFFF', btnColor: '#A855F7', icon: '💜' }
      };

      const theme = themes[b.type] || themes.announcement;
      const displayIcon = b.icon || theme.icon;

      let banner = document.getElementById('pixkit-broadcast-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'pixkit-broadcast-banner';
        document.body.prepend(banner);
      }

      banner.style.cssText = `
        position: sticky;
        top: 0;
        left: 0;
        right: 0;
        z-index: 999999;
        background: ${theme.bg};
        color: ${theme.color};
        padding: 10px 20px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 12px;
        font-size: 13px;
        font-weight: 700;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 4px 18px rgba(0,0,0,0.18);
        transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        flex-wrap: wrap;
      `;

      const safeHeadline = this.escapeHtml(b.headline || '');
      const safeMessage = this.escapeHtml(b.message || '');
      const safeLabel = this.escapeHtml(b.actionLabel || 'Learn More');
      const safeUrl = b.actionUrl ? this.escapeHtml(b.actionUrl) : '';

      banner.innerHTML = `
        <span style="font-size: 15px; line-height: 1;">${displayIcon}</span>
        <span style="line-height: 1.4;">
          ${safeHeadline ? `<strong style="font-weight: 800; margin-right: 4px;">${safeHeadline}:</strong>` : ''}
          <span>${safeMessage}</span>
        </span>
        ${safeUrl ? `
          <a href="${safeUrl}" style="background: ${theme.btnBg}; color: ${theme.btnColor}; padding: 4px 14px; border-radius: 999px; text-decoration: none; font-size: 11.5px; font-weight: 800; white-space: nowrap; box-shadow: 0 2px 8px rgba(0,0,0,0.2); transition: opacity 0.15s ease;" onmouseover="this.style.opacity='0.85'" onmouseout="this.style.opacity='1'">
            ${safeLabel} &rarr;
          </a>
        ` : ''}
        ${b.dismissible !== false ? `
          <button onclick="PixKitRemote.dismissBroadcast('${broadcastKey}')" style="background: none; border: none; cursor: pointer; font-weight: 900; font-size: 18px; margin-left: 6px; line-height: 1; color: inherit; opacity: 0.75; padding: 0 4px;" title="Dismiss">&times;</button>
        ` : ''}
      `;
    },

    dismissBroadcast: function (key) {
      if (key) {
        try { sessionStorage.setItem('pixkit_dismissed_bc_' + key, 'true'); } catch (_) {}
      }
      this.removeBroadcastBanner();
    },

    escapeHtml: function (str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    },

    removeBroadcastBanner: function () {
      const banner = document.getElementById('pixkit-broadcast-banner');
      if (banner) banner.remove();
    },

    _lastImpressionAt: {},
    _lastCompletionAt: {},
    _actionTimestamps: [],
    _rtdbWriteTimestamps: [],
    _rateLimitedUntil: 0,

    _checkActionRateLimit: function () {
      const now = Date.now();
      if (now < this._rateLimitedUntil) {
        return false;
      }
      this._actionTimestamps = this._actionTimestamps.filter(t => now - t < 10000);
      this._actionTimestamps.push(now);
      if (this._actionTimestamps.length > 35) {
        this._rateLimitedUntil = now + 15000;
        this._actionTimestamps = [];
        this.showRateLimitOverlay(15);
        return false;
      }
      return true;
    },

    _canWriteRTDB: function () {
      const now = Date.now();
      if (now < this._rateLimitedUntil) return false;
      this._rtdbWriteTimestamps = this._rtdbWriteTimestamps.filter(t => now - t < 60000);
      if (this._rtdbWriteTimestamps.length >= 20) return false;
      this._rtdbWriteTimestamps.push(now);
      return true;
    },

    showRateLimitOverlay: function (seconds) {
      try {
        if (document.getElementById('pixkit-ratelimit-backdrop')) return;
        const backdrop = document.createElement('div');
        backdrop.id = 'pixkit-ratelimit-backdrop';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(10,12,10,0.82);backdrop-filter:blur(10px);display:flex;align-items:center;justify-content:center;padding:20px;';
        backdrop.innerHTML = `
          <div style="max-width:420px;width:100%;background:#141712;border:1px solid rgba(255,255,255,0.12);border-radius:20px;padding:28px 24px;text-align:center;color:#f4f6f0;box-shadow:0 24px 64px rgba(0,0,0,0.55);font-family:'Sora',system-ui,sans-serif;">
            <div style="width:48px;height:48px;border-radius:14px;background:#d7f36a;color:#11140d;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:22px;margin-bottom:14px;">✳</div>
            <div style="display:inline-block;padding:4px 10px;border-radius:999px;background:rgba(215,243,106,0.14);border:1px solid rgba(215,243,106,0.35);color:#d7f36a;font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;margin-bottom:10px;">PixKit Shield · Rate Limit</div>
            <h2 style="margin:0 0 8px 0;font-family:'Unbounded','Sora',sans-serif;font-size:18px;font-weight:700;letter-spacing:-0.02em;color:#ffffff;">Too many rapid requests</h2>
            <p style="margin:0 0 18px 0;font-size:13px;line-height:1.55;color:#a5aba0;">To keep PixKit fast and protect studio resources from automated bursts, actions are briefly paused.</p>
            <div style="display:inline-flex;align-items:center;gap:8px;padding:8px 16px;border-radius:12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);font-size:13px;font-weight:600;color:#d7f36a;">
              <span>Resuming in</span>
              <span id="pixkit-rl-sec" style="font-family:'Unbounded',sans-serif;font-weight:700;">${seconds}s</span>
            </div>
          </div>
        `;
        document.body.appendChild(backdrop);
        let left = seconds;
        const timer = setInterval(() => {
          left--;
          const el = document.getElementById('pixkit-rl-sec');
          if (el) el.textContent = Math.max(0, left) + 's';
          if (left <= 0) {
            clearInterval(timer);
            if (backdrop.parentNode) backdrop.remove();
          }
        }, 1000);
      } catch (_) {}
    },

    _normalizeAnalyticsToolId: function (toolId) {
      if (!toolId) return '';
      return String(toolId).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    },

    trackToolImpression: function (toolId) {
      if (!this._checkActionRateLimit()) return;
      const safeId = this._normalizeAnalyticsToolId(toolId);
      if (!safeId) return;
      const now = Date.now();
      if (this._lastImpressionAt[safeId] && now - this._lastImpressionAt[safeId] < 1000) return;
      this._lastImpressionAt[safeId] = now;
      this._incrementToolMetric(safeId, 'impressions');
    },

    trackToolCompletion: function (toolId) {
      if (!this._checkActionRateLimit()) return;
      const safeId = this._normalizeAnalyticsToolId(toolId);
      if (!safeId) return;
      const now = Date.now();
      if (this._lastCompletionAt[safeId] && now - this._lastCompletionAt[safeId] < 1500) return;
      this._lastCompletionAt[safeId] = now;
      this._incrementToolMetric(safeId, 'completions');
    },

    _getTimeBuckets: function () {
      const d = new Date();
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const dayKey = `${yyyy}-${mm}-${dd}`;
      const monthKey = `${yyyy}-${mm}`;
      const yearKey = `${yyyy}`;
      // ISO week number (YYYY-Www)
      const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      const dayNum = tmp.getUTCDay() || 7;
      tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
      const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
      const weekNo = Math.ceil((((tmp - yearStart) / 86400000) + 1) / 7);
      const weekKey = `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
      return { dayKey, weekKey, monthKey, yearKey };
    },

    _incrementToolMetric: function (safeToolId, field) {
      try {
        if (!this._canWriteRTDB()) return;
        const platform = this.detectPlatform() || 'web';
        const rtdb = getRTDB();
        if (rtdb && typeof firebase !== 'undefined' && firebase.database && firebase.database.ServerValue) {
          const inc = firebase.database.ServerValue.increment(1);
          const now = Date.now();
          const { dayKey, weekKey, monthKey, yearKey } = this._getTimeBuckets();
          const updates = {};
          updates[`all/${safeToolId}/${field}`] = inc;
          updates[`all/${safeToolId}/lastUpdatedAt`] = now;
          updates[`daily/${dayKey}/${safeToolId}/${field}`] = inc;
          updates[`weekly/${weekKey}/${safeToolId}/${field}`] = inc;
          updates[`monthly/${monthKey}/${safeToolId}/${field}`] = inc;
          updates[`yearly/${yearKey}/${safeToolId}/${field}`] = inc;
          rtdb.ref(`toolAnalytics/${platform}`).update(updates).catch(() => {});
        }
      } catch (_) {}
    }
  };

  window.closePixKitMaintenanceModal = function () {
    const backdrop = document.getElementById('pixkit-maintenance-modal-backdrop');
    if (backdrop) {
      backdrop.style.opacity = '0';
      backdrop.style.transition = 'opacity 0.18s ease';
      const card = document.getElementById('pixkit-maintenance-modal-card');
      if (card) {
        card.style.transform = 'scale(0.92) translateY(10px)';
        card.style.opacity = '0';
        card.style.transition = 'all 0.18s ease';
      }
      setTimeout(() => {
        if (backdrop.parentNode) backdrop.remove();
      }, 190);
    }
  };

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      window.closePixKitMaintenanceModal();
    }
  });

  window.PixKitRemote = PixKitRemote;

  // Auto-initialize when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => PixKitRemote.init());
  } else {
    PixKitRemote.init();
  }
})(window);
