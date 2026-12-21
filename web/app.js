/*
 * app.js — cliente del inventario. JavaScript sin framework.
 *
 * Flujo: el usuario añade elementos (ISBN escaneado, foto, objeto, manual) a una COLA
 * persistida en IndexedDB. Un planificador con concurrencia 2 los identifica contra el
 * Apps Script; cuando están listos pasan a "para revisar"; al pulsar OK se encolan para
 * guardar. Si falla la red, se reintenta con espera creciente y al volver la conexión.
 * El ID (UUID) de cada fila se genera aquí, así un reintento nunca duplica filas.
 */
(() => {
  'use strict';

  const APP_VERSION = '1.3.0';
  const CONCURRENCY = 2;
  const MAX_SIDE = 1280;
  const JPEG_QUALITY = 0.8;
  const THUMB_SIDE = 200;
  const REQUEST_TIMEOUT_MS = 120000;
  const MAX_INTERNAL_RETRIES = 3;
  const SAME_ISBN_COOLDOWN_MS = 5000;

  const LS = {
    config: 'inv.config',
    box: 'inv.box',
    user: 'inv.user',
    theme: 'inv.theme',
    autosave: 'inv.autosave',
    lastSaved: 'inv.lastSaved',
    scanMulti: 'inv.scanMulti',
    count: 'inv.count.',
    ping: 'inv.ping'
  };

  const STATUS_LABEL = {
    pending: 'pendiente',
    processing: 'procesando',
    review: 'listo · revisar',
    queued: 'pendiente de guardar',
    saving: 'guardando',
    saved: 'guardado',
    error: 'error',
    undone: 'deshecho'
  };

  const $ = (sel) => document.querySelector(sel);

  /* ---------------------------------------------------------------- */
  /* Utilidades                                                        */
  /* ---------------------------------------------------------------- */

  const store = {
    get(k, d = null) {
      try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; }
    },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* almacenamiento lleno */ } },
    del(k) { localStorage.removeItem(k); }
  };

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  /** Crea un elemento DOM sin innerHTML (todo el texto va por textContent). */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  let toastTimer;
  function toast(msg, ms = 2500) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch { /* iOS no vibra */ } }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Configuración (QR / enlace)                                       */
  /* ---------------------------------------------------------------- */

  function getConfig() { return store.get(LS.config); }

  /** Lee #u=..&t=.. de la barra de direcciones, lo guarda y lo BORRA de la URL. */
  function takeConfigFromLocation() {
    const hash = location.hash || '';
    if (!/[#&](u|t)=/.test(hash)) return false;
    const cfg = Core.parseConfig(hash);
    history.replaceState(null, '', location.pathname + location.search);
    if (!cfg) { toast('El enlace de configuración no es válido', 4000); return false; }
    store.set(LS.config, cfg);
    return true;
  }

  function applyConfigText(text) {
    const cfg = Core.parseConfig(text);
    if (!cfg) return false;
    store.set(LS.config, cfg);
    authFailed = false;
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* API del Apps Script                                               */
  /* ---------------------------------------------------------------- */

  class ApiError extends Error {
    constructor(code, message, retryable = false) {
      super(message || code);
      this.code = code;
      this.retryable = retryable;
    }
  }

  /**
   * POST con Content-Type text/plain (petición "simple": sin preflight CORS).
   * Apps Script responde 302 a script.googleusercontent.com; fetch sigue la
   * redirección (como GET) y la respuesta final trae Access-Control-Allow-Origin.
   */
  async function api(action, payload = {}) {
    const cfg = getConfig();
    if (!cfg) throw new ApiError('NO_CONFIG', 'Falta la configuración.');
    if (navigator.onLine === false) throw new ApiError('OFFLINE', 'Sin conexión', true);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let res, text;
    try {
      res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...payload, action, token: cfg.token }),
        redirect: 'follow',
        credentials: 'omit',
        cache: 'no-store',
        signal: ctrl.signal
      });
      text = await res.text();
    } catch (e) {
      const timeout = e && e.name === 'AbortError';
      throw new ApiError(timeout ? 'TIMEOUT' : 'NETWORK', timeout ? 'La petición tardó demasiado' : 'Error de red', true);
    } finally {
      clearTimeout(timer);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (!res.ok) throw new ApiError('HTTP_' + res.status, 'El servidor respondió ' + res.status, res.status >= 500 || res.status === 429);
      throw new ApiError('BAD_RESPONSE', 'Respuesta no válida del script. ¿Está publicado con acceso «Cualquier usuario»?');
    }
    if (!data.ok) {
      const err = new ApiError(data.error || 'ERROR', data.message || data.error, data.error === 'BUSY');
      err.data = data;
      throw err;
    }
    return data;
  }

  /* ---------------------------------------------------------------- */
  /* IndexedDB                                                         */
  /* ---------------------------------------------------------------- */

  const DB = (() => {
    let dbp = null;
    let disabled = false;
    function open() {
      if (disabled) return Promise.reject(new Error('IndexedDB no disponible'));
      if (!dbp) {
        dbp = new Promise((resolve, reject) => {
          const r = indexedDB.open('inventario', 1);
          r.onupgradeneeded = () => {
            if (!r.result.objectStoreNames.contains('items')) r.result.createObjectStore('items', { keyPath: 'id' });
          };
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => { disabled = true; reject(r.error); };
        });
      }
      return dbp;
    }
    async function run(mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('items', mode);
        const req = fn(tx.objectStore('items'));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    }
    return {
      put: (item) => run('readwrite', (s) => s.put(item)),
      del: (id) => run('readwrite', (s) => s.delete(id)),
      all: () => run('readonly', (s) => s.getAll())
    };
  })();

  /* ---------------------------------------------------------------- */
  /* Cola                                                              */
  /* ---------------------------------------------------------------- */

  const items = new Map();
  let running = 0;
  let wakeTimer = null;
  let authFailed = false;
  let dbWarned = false;

  async function persist(item) {
    items.set(item.id, item);
    try { await DB.put(item); } catch {
      if (!dbWarned) { dbWarned = true; toast('Este navegador no deja guardar la cola: no cierres la página hasta terminar', 5000); }
    }
    renderQueue();
  }

  async function removeItem(id) {
    items.delete(id);
    try { await DB.del(id); } catch { /* nada */ }
    renderQueue();
  }

  async function loadQueue() {
    let all = [];
    try { all = await DB.all(); } catch { all = []; }
    const today = Core.localDateKey();
    for (const it of all) {
      // Lo que estaba en curso al cerrar la app vuelve a la cola (guardar es idempotente).
      if (it.status === 'processing') it.status = 'pending';
      if (it.status === 'saving') it.status = 'queued';
      it.nextTryAt = 0;
      const old = (it.status === 'saved' || it.status === 'undone') && Core.localDateKey(new Date(it.savedAt || it.createdAt)) !== today;
      if (old) { DB.del(it.id).catch(() => {}); continue; }
      items.set(it.id, it);
    }
    renderQueue();
  }

  function newItem(kind, extra) {
    return {
      id: uuid(),
      kind,
      createdAt: Date.now(),
      box: store.get(LS.box, ''),
      user: store.get(LS.user, ''),
      status: 'pending',
      mode: 'auto',
      attempts: 0,
      nextTryAt: 0,
      error: null,
      result: null,
      draft: null,
      ...extra
    };
  }

  function emptyDraft(tipo) {
    return {
      tipo: tipo || 'libro', isbn13: '', titulo: '', autores: '', editorial: '', anio: '', idioma: '',
      edicion: '', origen: 'manual', fiabilidad: '', estado: '', destino: '', valor_min: '', valor_max: '', notas: ''
    };
  }

  function pump() {
    if (!getConfig() || authFailed) return;
    const now = Date.now();
    const ready = [...items.values()]
      .filter((i) => (i.status === 'pending' || i.status === 'queued') && (!i.nextTryAt || i.nextTryAt <= now))
      // Primero lo que ya se confirmó (guardar), después identificar; por orden de llegada.
      .sort((a, b) => (a.status === 'queued' ? 0 : 1) - (b.status === 'queued' ? 0 : 1) || a.createdAt - b.createdAt);
    while (running < CONCURRENCY && ready.length) run(ready.shift());
    scheduleWake();
  }

  function scheduleWake() {
    clearTimeout(wakeTimer);
    const waits = [...items.values()]
      .filter((i) => (i.status === 'pending' || i.status === 'queued') && i.nextTryAt > Date.now())
      .map((i) => i.nextTryAt);
    if (waits.length) wakeTimer = setTimeout(pump, Math.max(500, Math.min(...waits) - Date.now()));
  }

  async function run(item) {
    running++;
    const isSave = item.status === 'queued';
    item.status = isSave ? 'saving' : 'processing';
    item.error = null;
    await persist(item);
    try {
      if (isSave) await doSave(item);
      else await doIdentify(item);
      item.attempts = 0;
      item.nextTryAt = 0;
      item.waiting = false;
    } catch (err) {
      handleError(item, err, isSave);
    } finally {
      running--;
      await persist(item);
      afterItemRun(item);
      pump();
    }
  }

  function handleError(item, err, isSave) {
    const code = (err && err.code) || 'ERROR';
    const msg = (err && err.message) || 'Error';
    if (code === 'UNAUTHORIZED') {
      authFailed = true;
      item.status = isSave ? 'queued' : 'pending';
      showBanner('El token no es válido (¿se ha rotado?). Escanea el QR de configuración nuevo en Avanzado.');
      return;
    }
    const retryable = err.retryable || (code === 'INTERNAL' && item.attempts < MAX_INTERNAL_RETRIES);
    if (retryable) {
      item.status = isSave ? 'queued' : 'pending';
      item.waiting = true;
      item.nextTryAt = Date.now() + Core.backoffMs(item.attempts);
      item.attempts++;
      item.error = { code, message: code === 'OFFLINE' || code === 'NETWORK' ? 'Sin conexión: se reintentará' : msg };
      return;
    }
    item.waiting = false;
    if (isSave) {
      // No se pudo guardar por un motivo no transitorio: vuelve a revisión con el aviso.
      item.status = 'review';
      item.error = { code, message: msg };
      return;
    }
    // Fallo al identificar (cuota de IA, OCR, ISBN inválido...): nunca se pierde la foto;
    // pasa a revisión para rellenar a mano o reintentar.
    item.status = 'review';
    item.result = { candidates: [], warning: code, message: msg, steps: (err.data && err.data.steps) || [] };
    item.draft = item.draft || { ...emptyDraft(item.kind === 'object' ? 'objeto' : 'libro'), isbn13: item.isbn || '' };
  }

  async function doIdentify(item) {
    let res;
    if (item.kind === 'isbn') {
      res = await api('lookupIsbn', { isbn: item.isbn });
    } else if (item.kind === 'photo') {
      res = await api('identifyPhoto', { imageBase64: item.image.data, mime: item.image.mime, mode: item.mode || 'auto' });
    } else {
      item.status = 'review';
      return;
    }
    item.result = {
      candidates: res.candidates || [],
      warning: res.warning || '',
      message: '',
      duplicates: res.duplicates || null,
      duplicatesByIsbn: res.duplicatesByIsbn || null,
      steps: res.steps || [],
      source: res.source || (item.kind === 'isbn' ? 'isbn' : '')
    };
    item.draft = res.candidates && res.candidates[0] ? { ...emptyDraft(), ...res.candidates[0] } : { ...emptyDraft(), isbn13: item.isbn || '' };
    const dups = duplicatesFor(item);
    if (item.kind === 'isbn' && res.found && !dups.length && store.get(LS.autosave, false)) {
      item.status = 'queued';
      toast('Guardando: ' + (item.draft.titulo || item.isbn));
      return;
    }
    item.status = 'review';
    vibrate(40);
  }

  async function doSave(item) {
    const payload = { id: item.id, candidate: item.draft, box: item.box, user: item.user };
    if (item.image && item.image.data) { payload.imageBase64 = item.image.data; payload.mime = item.image.mime; }
    const res = await api('save', payload);
    item.status = 'saved';
    item.savedAt = Date.now();
    item.rowNumber = res.rowNumber;
    if (item.image) delete item.image.data;   // liberar espacio: ya está en Drive o no hace falta
    if (!item.counted) {
      item.counted = true;
      bumpCount(item.user, +1);
      const stack = store.get(LS.lastSaved, []);
      stack.push({ id: item.id, titulo: item.draft.titulo || item.draft.isbn13, user: item.user });
      store.set(LS.lastSaved, stack.slice(-20));
    }
    vibrate(30);
  }

  function duplicatesFor(item) {
    const r = item.result || {};
    if (r.duplicates && r.duplicates.length) return r.duplicates;
    const isbn = item.draft && item.draft.isbn13;
    if (isbn && r.duplicatesByIsbn && r.duplicatesByIsbn[isbn]) return r.duplicatesByIsbn[isbn];
    return [];
  }

  /* ---------------------------------------------------------------- */
  /* Contador "hoy"                                                    */
  /* ---------------------------------------------------------------- */

  function countKey(user) { return LS.count + Core.localDateKey() + ':' + (user || ''); }

  function bumpCount(user, delta) {
    const k = countKey(user);
    store.set(k, Math.max(0, store.get(k, 0) + delta));
    renderHeader();
  }

  /* ---------------------------------------------------------------- */
  /* Fotos                                                             */
  /* ---------------------------------------------------------------- */

  /** Redimensiona a 1280 px de lado como máximo, JPEG 0,8 (y una miniatura para la lista). */
  async function processPhoto(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const hgt = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = hgt;
      canvas.getContext('2d').drawImage(img, 0, 0, w, hgt);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
      if (!blob) throw new Error('No se pudo procesar la foto');
      const data = await blobToBase64(blob);
      const ts = Math.min(1, THUMB_SIDE / Math.max(w, hgt));
      const tc = document.createElement('canvas');
      tc.width = Math.max(1, Math.round(w * ts)); tc.height = Math.max(1, Math.round(hgt * ts));
      tc.getContext('2d').drawImage(canvas, 0, 0, tc.width, tc.height);
      return { data, mime: 'image/jpeg', thumb: tc.toDataURL('image/jpeg', 0.7) };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function onPhotoChosen(input, kind) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    try {
      const image = await processPhoto(file);
      if (kind === 'object') {
        const item = newItem('object', { image, status: 'review', draft: emptyDraft('objeto'), result: { candidates: [] } });
        await persist(item);
        openReview(item.id);
      } else {
        const item = newItem('photo', { image });
        await persist(item);
        toast('Foto en la cola');
        pump();
      }
    } catch (e) {
      toast('No se pudo leer la foto: ' + e.message, 4000);
    }
  }

  async function addIsbnItem(isbn) {
    const item = newItem('isbn', { isbn });
    await persist(item);
    pump();
    return item;
  }

  /* ---------------------------------------------------------------- */
  /* Escáner (BarcodeDetector o zxing-wasm)                            */
  /* ---------------------------------------------------------------- */

  let zxingPromise = null;
  function loadZxing() {
    if (!zxingPromise) {
      zxingPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'vendor/zxing-wasm/zxing-reader.iife.js';
        s.onload = () => {
          const wasmUrl = new URL('vendor/zxing-wasm/zxing_reader.wasm', document.baseURI).href;
          window.ZXingWASM.prepareZXingModule({
            overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) }
          });
          resolve(window.ZXingWASM);
        };
        s.onerror = () => { zxingPromise = null; reject(new Error('No se pudo cargar el lector de códigos')); };
        document.head.appendChild(s);
      });
    }
    return zxingPromise;
  }

  async function makeDetector(mode) {
    const nativeFormats = mode === 'qr' ? ['qr_code'] : ['ean_13'];
    if ('BarcodeDetector' in window) {
      try {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        if (nativeFormats.every((f) => supported.includes(f))) {
          const d = new window.BarcodeDetector({ formats: nativeFormats });
          return async (video) => (await d.detect(video)).map((r) => r.rawValue);
        }
      } catch { /* usar zxing */ }
    }
    const ZX = await loadZxing();
    const opts = { formats: mode === 'qr' ? ['QRCode'] : ['EAN13', 'ISBN'], tryHarder: true, maxNumberOfSymbols: 1 };
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return async (video) => {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) return [];
      const scale = Math.min(1, 960 / Math.max(vw, vh));
      canvas.width = Math.round(vw * scale); canvas.height = Math.round(vh * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const results = await ZX.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), opts);
      return results.filter((r) => r.isValid !== false).map((r) => r.text);
    };
  }

  const scanner = {
    stream: null, active: false, mode: 'isbn', detect: null, multi: false, pendingId: null,
    last: '', lastCount: 0, accepted: new Map(), torchOn: false, notIsbnShown: 0,
    multiCount: 0, multiCards: new Map(), flashTimer: null
  };

  function scanHint() {
    if (scanner.mode === 'qr') return 'Apunta al QR de configuración';
    return scanner.multi
      ? 'Modo varios: escanea libros seguidos; cada uno queda en la cola para revisar.'
      : 'Apunta al código de barras.';
  }

  function renderScanMode() {
    const btn = $('#btn-scan-mode');
    btn.hidden = scanner.mode !== 'isbn';
    btn.textContent = scanner.multi ? 'Modo: varios' : 'Modo: uno';
    btn.setAttribute('aria-pressed', scanner.multi ? 'true' : 'false');
  }

  async function openScanner(mode) {
    scanner.mode = mode;
    scanner.multi = mode === 'isbn' && !!store.get(LS.scanMulti, false);
    scanner.accepted.clear();
    scanner.pendingId = null;
    scanner.multiCount = 0;
    scanner.multiCards.clear();
    $('#scanner-last').replaceChildren();
    $('#btn-scanner-type').hidden = mode !== 'isbn';
    renderScanMode();
    $('#dlg-scanner').showModal();
    await startCamera();
  }

  /** Enciende la cámara y el bucle de lectura (también al pulsar «Escanear otro»). */
  async function startCamera() {
    scanner.last = ''; scanner.lastCount = 0; scanner.torchOn = false; scanner.pendingId = null;
    $('#scanner-still').hidden = true;
    $('.scanner').classList.remove('detected');
    $('#btn-scan-again').hidden = true;
    $('#btn-torch').hidden = true;
    setHint(scanHint());
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Este navegador no permite usar la cámara aquí');
      scanner.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      if (!$('#dlg-scanner').open) { stopCamera(); return; }
      const video = $('#scanner-video');
      video.srcObject = scanner.stream;
      await video.play().catch(() => {});
      const track = scanner.stream.getVideoTracks()[0];
      const caps = (track && track.getCapabilities && track.getCapabilities()) || {};
      if (caps.torch) $('#btn-torch').hidden = false;
      if (caps.focusMode && caps.focusMode.includes('continuous')) {
        track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      }
      scanner.detect = scanner.detect && scanner.detectMode === scanner.mode ? scanner.detect : await makeDetector(scanner.mode);
      scanner.detectMode = scanner.mode;
      scanner.active = true;
      scanLoop();
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      setHint(denied ? 'Sin permiso para usar la cámara. Actívalo en los ajustes del navegador.' : 'No se pudo abrir la cámara: ' + e.message);
    }
  }

  function stopCamera() {
    scanner.active = false;
    if (scanner.stream) scanner.stream.getTracks().forEach((t) => t.stop());
    scanner.stream = null;
    $('#scanner-video').srcObject = null;
  }

  function closeScanner() {
    stopCamera();
    scanner.pendingId = null;
    $('#scanner-still').hidden = true;
    $('.scanner').classList.remove('detected');
    const dlg = $('#dlg-scanner');
    if (dlg.open) dlg.close();
  }

  /** Congela la imagen: copia el fotograma actual a una imagen fija y apaga la cámara. */
  function freezeFrame() {
    const video = $('#scanner-video');
    const still = $('#scanner-still');
    try {
      if (video.videoWidth) {
        const c = document.createElement('canvas');
        c.width = video.videoWidth; c.height = video.videoHeight;
        c.getContext('2d').drawImage(video, 0, 0);
        still.src = c.toDataURL('image/jpeg', 0.7);
        still.hidden = false;
      }
    } catch { /* sin imagen fija: no pasa nada */ }
    stopCamera();
  }

  function toggleScanMode() {
    scanner.multi = !scanner.multi;
    store.set(LS.scanMulti, scanner.multi);
    renderScanMode();
    if (scanner.active) setHint(scanHint());
  }

  function setHint(text, ok) {
    const el = $('#scanner-hint');
    el.textContent = text;
    el.classList.toggle('ok', !!ok);
  }

  async function scanLoop() {
    if (!scanner.active) return;
    const video = $('#scanner-video');
    if (video.readyState >= 2) {
      try {
        const texts = await scanner.detect(video);
        for (const t of texts) handleScan(t);
      } catch { /* fotograma ilegible */ }
    }
    if (scanner.active) setTimeout(scanLoop, 120);
  }

  function handleScan(text) {
    if (!scanner.active) return;
    if (scanner.mode === 'qr') {
      if (applyConfigText(text)) {
        vibrate(80);
        closeScanner();
        toast('Configuración guardada');
        start();
      } else {
        setHint('Ese QR no es el de configuración del inventario.');
      }
      return;
    }
    const isbn = Core.isbnFromBarcode(text);
    if (!isbn) {
      if (Date.now() - scanner.notIsbnShown > 3000) {
        scanner.notIsbnShown = Date.now();
        setHint('Ese código no es un ISBN (debe empezar por 978 o 979).');
      }
      return;
    }
    // Dos lecturas iguales seguidas para aceptar (evita lecturas falsas).
    if (isbn === scanner.last) scanner.lastCount++;
    else { scanner.last = isbn; scanner.lastCount = 1; }
    if (scanner.lastCount < 2) return;
    const prev = scanner.accepted.get(isbn);
    if (prev && Date.now() - prev < SAME_ISBN_COOLDOWN_MS) return;
    scanner.accepted.set(isbn, Date.now());
    scanner.last = ''; scanner.lastCount = 0;
    vibrate(80);

    if (!scanner.multi) {
      // Modo uno: se congela la imagen, se busca el libro y se abre la revisión.
      freezeFrame();
      $('.scanner').classList.add('detected');   // en verde: leído correctamente, no se ha colgado
      setHint('✓ ISBN ' + isbn + ' leído. Buscando datos…');
      $('#btn-scan-again').hidden = false;
      addIsbnItem(isbn).then((item) => { scanner.pendingId = item.id; afterItemRun(item); });
      return;
    }
    // Modo varios: destello verde, contador y una tarjeta por libro que se completa con el título.
    scanner.multiCount++;
    setHint('✓ Añadido · ' + scanner.multiCount + ' en esta tanda', true);
    const sc = $('.scanner');
    sc.classList.remove('flash');
    void sc.offsetWidth;   // reinicia la animación aunque se escaneen dos seguidos
    sc.classList.add('flash');
    clearTimeout(scanner.flashTimer);
    scanner.flashTimer = setTimeout(() => sc.classList.remove('flash'), 900);

    const title = h('strong', { class: 'sl-title' }, 'ISBN ' + isbn);
    const status = h('span', { class: 'sl-status' }, 'Buscando datos…');
    const card = h('li', null, h('span', { class: 'sl-check', 'aria-hidden': 'true' }, '✓'),
      h('span', { class: 'sl-body' }, title, status));
    const list = $('#scanner-last');
    list.prepend(card);
    while (list.children.length > 3) list.lastChild.remove();
    addIsbnItem(isbn).then((item) => {
      scanner.multiCards.set(item.id, { card, title, status });
      updateMultiCard(item);
    });
  }

  /** Completa la tarjeta del modo varios con el título y el estado del elemento. */
  function updateMultiCard(item) {
    const c = scanner.multiCards.get(item.id);
    if (!c) return;
    if (item.draft && item.draft.titulo) c.title.textContent = item.draft.titulo;
    let text = null;
    if (item.status === 'review') text = 'En la cola para revisar';
    else if (item.status === 'queued' || item.status === 'saving') text = 'Guardando…';
    else if (item.status === 'saved') text = 'Guardado';
    else if (item.waiting) text = 'Sin conexión: queda en la cola';
    if (text) c.status.textContent = text;
    if (item.status === 'review' || item.status === 'saved') scanner.multiCards.delete(item.id);
  }

  /**
   * Si el escáner (modo uno) está esperando a este elemento, actúa en cuanto termina:
   * abre la revisión, confirma el guardado automático o avisa de que queda en la cola.
   */
  function afterItemRun(item) {
    if (scanner.multiCards.size) updateMultiCard(item);
    if (!scanner.pendingId || scanner.pendingId !== item.id || !$('#dlg-scanner').open) return;
    if (item.status === 'review') {
      closeScanner();
      openReview(item.id);
    } else if (item.status === 'queued' || item.status === 'saving' || item.status === 'saved') {
      setHint('Guardado automáticamente: ' + ((item.draft && item.draft.titulo) || item.isbn));
      scanner.pendingId = null;
    } else if (item.waiting) {
      setHint('Sin conexión: el ISBN queda en la cola y podrás revisarlo luego.');
      scanner.pendingId = null;
    }
  }

  async function toggleTorch() {
    const track = scanner.stream && scanner.stream.getVideoTracks()[0];
    if (!track) return;
    scanner.torchOn = !scanner.torchOn;
    try { await track.applyConstraints({ advanced: [{ torch: scanner.torchOn }] }); } catch { toast('No se pudo encender la linterna'); }
  }

  /* ---------------------------------------------------------------- */
  /* Revisión                                                          */
  /* ---------------------------------------------------------------- */

  let reviewId = null;
  let editCtx = null;   // { id, rowNumber } mientras se edita una fila ya guardada

  const WARNINGS = {
    NOT_FOUND: 'No se ha encontrado este ISBN en Google Books ni en Open Library. Rellena los datos a mano.',
    LOW_CONFIDENCE: 'El OCR no está seguro. Elige un candidato, corrígelo o pulsa «Reintentar con IA».',
    NO_MATCH: 'No se ha reconocido. Rellena los datos a mano o pulsa «Reintentar con IA».',
    INVALID_ISBN: 'El ISBN no es válido. Revísalo o rellena los datos a mano.',
    RATE_LIMIT: 'Se ha agotado la cuota gratuita de la IA por ahora. Elige un candidato o rellena a mano; la foto se conserva.'
  };

  /** 'review': elemento de la cola sin guardar · 'edit': fila ya guardada en la hoja. */
  function setReviewMode(mode) {
    const edit = mode === 'edit';
    $('#btn-review-ok').textContent = edit ? 'Guardar cambios' : 'OK';
    $('#btn-review-later').textContent = edit ? 'Cancelar' : 'Luego';
    $('#btn-review-discard').hidden = edit;
    $('#review-photo-link').hidden = true;
    if (edit) {
      $('#btn-review-ai').hidden = true;
      $('#review-candidates').hidden = true;
      $('#review-warning').hidden = true;
      $('#review-duplicate').hidden = true;
    }
  }

  function openReview(id) {
    const item = items.get(id);
    if (!item || item.status !== 'review') return;
    if ($('#dlg-review').open) $('#dlg-review').close();
    editCtx = null;
    setReviewMode('review');
    reviewId = id;
    const r = item.result || { candidates: [] };
    const d = { ...emptyDraft(item.kind === 'object' ? 'objeto' : 'libro'), ...(item.draft || {}) };
    if (!d.isbn13 && item.isbn) d.isbn13 = item.isbn;

    $('#review-title').textContent = item.kind === 'object' ? 'Objeto' : item.kind === 'manual' ? 'Entrada manual' : 'Revisar';
    $('#review-origin').textContent = d.origen ? 'origen: ' + d.origen : '';

    const photo = $('#review-photo');
    const src = item.image && item.image.data ? 'data:' + item.image.mime + ';base64,' + item.image.data : item.image && item.image.thumb;
    photo.hidden = !src;
    if (src) photo.src = src; else photo.removeAttribute('src');

    const warn = $('#review-warning');
    let warnText = '';
    if (item.error && item.status === 'review') warnText = 'No se pudo guardar: ' + item.error.message;
    else if (r.warning) warnText = r.message || WARNINGS[r.warning] || ('Aviso: ' + r.warning);
    warn.textContent = warnText;
    warn.hidden = !warnText;

    renderDuplicate(item);
    renderCandidates(item, r.candidates || []);
    fillForm(d, item.box);
    $('#btn-review-ai').hidden = !(item.image && item.image.data) || item.kind === 'object';
    $('#review-error').textContent = '';
    $('#dlg-review').showModal();
  }

  function renderDuplicate(item) {
    const dups = duplicatesFor(item);
    const el = $('#review-duplicate');
    if (!dups.length) { el.hidden = true; el.textContent = ''; return; }
    const where = dups.map((x) => 'caja ' + (x.caja || '?') + ' (fila ' + x.fila + ')').join(', ');
    el.textContent = '⚠ Este ISBN ya está en la hoja: ' + where + '.';
    el.hidden = false;
  }

  function renderCandidates(item, candidates) {
    const box = $('#review-candidates');
    const list = $('#review-candidates-list');
    list.replaceChildren();
    if (candidates.length < 2) { box.hidden = true; return; }
    candidates.forEach((c, i) => {
      const pct = c.fiabilidad === '' || c.fiabilidad === undefined ? '' : Math.round(Number(c.fiabilidad) * 100) + ' %';
      const input = h('input', { type: 'radio', name: 'candidate', value: String(i), checked: i === 0 });
      input.addEventListener('change', () => {
        const keep = readForm();
        const next = { ...emptyDraft(), ...c, caja: keep.caja };
        fillForm(next, keep.caja);
        item.draft = { ...emptyDraft(), ...c };
        renderDuplicate(item);
      });
      list.append(h('label', { class: 'candidate' }, input,
        h('span', { class: 'c-title' }, c.titulo || '(sin título)'),
        h('span', { class: 'c-sub' }, [c.autores, c.editorial, c.anio].filter(Boolean).join(' · ')),
        pct ? h('span', { class: 'c-score' }, pct) : null));
    });
    box.hidden = false;
  }

  function fillForm(d, box) {
    const f = $('#review-form');
    f.elements.tipo.value = d.tipo || 'libro';
    for (const k of ['titulo', 'autores', 'editorial', 'anio', 'idioma', 'edicion', 'isbn13', 'estado', 'destino', 'valor_min', 'valor_max', 'notas']) {
      if (f.elements[k]) f.elements[k].value = d[k] === undefined || d[k] === null ? '' : String(d[k]);
    }
    f.elements.caja.value = box || '';
    updateTipoVisibility();
  }

  function readForm() {
    const f = $('#review-form');
    const v = (k) => (f.elements[k] ? f.elements[k].value.trim() : '');
    return {
      tipo: f.elements.tipo.value || 'libro',
      titulo: v('titulo'), autores: v('autores'), editorial: v('editorial'), anio: v('anio'),
      idioma: v('idioma'), edicion: v('edicion'), isbn13: v('isbn13'), estado: v('estado'),
      destino: v('destino'), valor_min: v('valor_min'), valor_max: v('valor_max'), notas: v('notas'),
      caja: v('caja')
    };
  }

  function updateTipoVisibility() {
    const objeto = $('#review-form').elements.tipo.value === 'objeto';
    document.querySelector('.book-only').hidden = objeto;
    $('#f-titulo-label').textContent = objeto ? 'Nombre del objeto' : 'Título';
  }

  /** Elemento en revisión, solo si el diálogo está abierto y el elemento sigue pendiente de revisar. */
  function currentReviewItem() {
    if (!$('#dlg-review').open) return null;
    const item = items.get(reviewId);
    return item && item.status === 'review' ? item : null;
  }

  /** Abre una fila ya guardada (de «Últimas entradas» o de la cola) para revisarla y corregirla. */
  async function openEdit(id) {
    if (navigator.onLine === false) { toast('Sin conexión: para editar una fila guardada hace falta red'); return; }
    toast('Abriendo…', 1500);
    let res;
    try {
      res = await api('get', { id });
    } catch (e) {
      toast(e.code === 'UNKNOWN_ACTION'
        ? 'El script no está actualizado: publica una versión nueva (ver README)'
        : 'No se pudo abrir: ' + e.message, 5000);
      return;
    }
    const r = res.row;
    if ($('#dlg-review').open) $('#dlg-review').close();
    editCtx = { id: r.id, rowNumber: res.rowNumber };
    reviewId = null;
    setReviewMode('edit');
    $('#review-title').textContent = 'Editar · fila ' + res.rowNumber;
    $('#review-origin').textContent = r.origen ? 'origen: ' + r.origen : '';
    const local = items.get(r.id);
    const thumb = local && local.image && local.image.thumb;
    const photo = $('#review-photo');
    photo.hidden = !thumb;
    if (thumb) photo.src = thumb; else photo.removeAttribute('src');
    const link = $('#review-photo-link');
    if (/^https:\/\/drive\.google\.com\//.test(r.foto_url || '')) { link.href = r.foto_url; link.hidden = false; }
    fillForm({ ...emptyDraft(), ...r, isbn13: r.isbn13 || '' }, r.caja);
    $('#review-error').textContent = '';
    $('#dlg-review').showModal();
  }

  async function saveEdit() {
    const f = readForm();
    const err = $('#review-error');
    if (f.tipo === 'objeto' && !f.titulo) { err.textContent = 'Pon un nombre al objeto.'; return; }
    if (f.tipo === 'libro' && !f.titulo && !f.isbn13) { err.textContent = 'Hace falta al menos el título o el ISBN.'; return; }
    if (f.isbn13 && !Core.normalizeIsbn(f.isbn13)) { err.textContent = 'El ISBN no es válido (revisa las cifras).'; return; }
    if (!f.caja) { err.textContent = 'Falta la caja.'; return; }
    const { caja, ...fields } = f;
    const okBtn = $('#btn-review-ok');
    okBtn.disabled = true;
    err.textContent = '';
    try {
      const id = editCtx.id;
      const res = await api('update', { id, box: caja, candidate: { ...fields, isbn13: f.isbn13 ? Core.normalizeIsbn(f.isbn13) : '' } });
      const local = items.get(id);
      if (local) {
        local.draft = { ...(local.draft || emptyDraft()), ...res.row };
        local.box = res.row.caja;
        await persist(local);
      }
      $('#dlg-review').close();
      toast('Cambios guardados');
      if ($('#dlg-advanced').open) loadRecent();
    } catch (e) {
      err.textContent = e.retryable ? 'Sin conexión o la hoja está ocupada: inténtalo de nuevo.' : 'No se pudo guardar: ' + e.message;
    } finally {
      okBtn.disabled = false;
    }
  }

  async function confirmReview(ev) {
    ev.preventDefault();
    if (editCtx && $('#dlg-review').open) return saveEdit();
    const item = currentReviewItem();
    if (!item) return;
    const f = readForm();
    const err = $('#review-error');
    if (f.tipo === 'objeto' && !f.titulo) { err.textContent = 'Pon un nombre al objeto.'; return; }
    if (f.tipo === 'libro' && !f.titulo && !f.isbn13) { err.textContent = 'Hace falta al menos el título o el ISBN.'; return; }
    if (f.isbn13 && !Core.normalizeIsbn(f.isbn13)) { err.textContent = 'El ISBN no es válido (revisa las cifras).'; return; }
    if (!f.caja) { err.textContent = 'Falta la caja.'; return; }
    if (!item.user) item.user = store.get(LS.user, '');
    if (!item.user) { err.textContent = 'Falta tu nombre: ponlo en «Caja y nombre».'; return; }
    const base = item.draft || emptyDraft();
    const { caja, ...fields } = f;
    item.draft = { ...base, ...fields, isbn13: f.isbn13 ? Core.normalizeIsbn(f.isbn13) : '' };
    if (!item.draft.origen) item.draft.origen = 'manual';
    item.box = caja.toUpperCase();
    item.status = 'queued';
    item.error = null;
    item.attempts = 0;
    item.nextTryAt = 0;
    $('#dlg-review').close();
    await persist(item);
    pump();
  }

  async function retryWithAI() {
    const item = currentReviewItem();
    if (!item || !item.image || !item.image.data) return;
    item.mode = 'gemini';
    item.status = 'pending';
    item.result = null;
    item.error = null;
    item.attempts = 0;
    item.nextTryAt = 0;
    $('#dlg-review').close();
    await persist(item);
    toast('Reintentando con IA…');
    pump();
  }

  async function discardReview() {
    const item = currentReviewItem();
    if (!item) return;
    if (!confirm('¿Descartar este elemento? No se guardará.')) return;
    $('#dlg-review').close();
    await removeItem(item.id);
  }

  /* ---------------------------------------------------------------- */
  /* Renderizado                                                       */
  /* ---------------------------------------------------------------- */

  function renderHeader() {
    $('#box-value').textContent = store.get(LS.box, '') || '—';
    $('#user-value').textContent = store.get(LS.user, '') || 'sin nombre';
    $('#today-count').textContent = String(store.get(countKey(store.get(LS.user, '')), 0));
    const net = $('#net-status');
    net.textContent = navigator.onLine === false ? '· sin conexión' : '';
  }

  function itemLabel(it) {
    const d = it.draft || {};
    if (d.titulo) return d.titulo;
    if (it.kind === 'isbn') return 'ISBN ' + it.isbn;
    if (it.kind === 'object') return 'Objeto';
    if (it.kind === 'manual') return 'Entrada manual';
    return 'Foto';
  }

  function renderQueue() {
    const list = $('#queue-list');
    const all = [...items.values()].sort((a, b) => b.createdAt - a.createdAt);
    list.replaceChildren();
    const counts = {};
    for (const it of all) {
      counts[it.status] = (counts[it.status] || 0) + 1;
      const thumb = it.image && it.image.thumb
        ? h('img', { class: 'thumb', src: it.image.thumb, alt: '' })
        : h('span', { class: 'thumb icon', 'aria-hidden': 'true' }, it.kind === 'isbn' ? '|||' : '✎');
      let state = STATUS_LABEL[it.status] || it.status;
      if (it.waiting && it.error) state = it.error.message;
      const sub = ['caja ' + (it.box || '?'), it.status === 'error' && it.error ? it.error.message : null].filter(Boolean).join(' · ');
      const btn = h('button', { type: 'button', class: 'q-item status-' + it.status + (it.waiting ? ' waiting' : ''), 'data-id': it.id },
        thumb,
        h('span', { class: 'q-text' }, h('span', { class: 'q-title' }, itemLabel(it)), h('span', { class: 'q-sub' }, sub)),
        h('span', { class: 'chip' }, state));
      btn.addEventListener('click', () => onQueueItemTap(it.id));
      list.append(h('li', null, btn));
    }
    $('#queue-empty').hidden = all.length > 0;
    const parts = [];
    const proc = (counts.processing || 0) + (counts.saving || 0);
    if (proc) parts.push(proc + ' en curso');
    if (counts.pending || counts.queued) parts.push(((counts.pending || 0) + (counts.queued || 0)) + ' pendientes');
    if (counts.review) parts.push(counts.review + ' para revisar');
    if (counts.error) parts.push(counts.error + ' con error');
    $('#queue-summary').textContent = parts.length ? '· ' + parts.join(' · ') : '';
  }

  function onQueueItemTap(id) {
    const it = items.get(id);
    if (!it) return;
    if (it.status === 'review') return openReview(id);
    if (it.status === 'error') {
      it.status = it.draft && it.result ? 'queued' : 'pending';
      it.nextTryAt = 0; it.attempts = 0;
      persist(it).then(pump);
      return;
    }
    if ((it.status === 'pending' || it.status === 'queued') && it.waiting) {
      it.nextTryAt = 0;
      persist(it).then(pump);
      toast('Reintentando…');
      return;
    }
    if (it.status === 'saved') openEdit(it.id);
  }

  function showBanner(text) {
    const b = $('#banner');
    b.textContent = text;
    b.hidden = !text;
  }

  /* ---------------------------------------------------------------- */
  /* Caja / nombre, ISBN a mano, avanzado                              */
  /* ---------------------------------------------------------------- */

  function openSettings(force) {
    const f = $('#settings-form');
    f.elements.box.value = store.get(LS.box, '');
    f.elements.user.value = store.get(LS.user, '');
    $('#settings-error').textContent = '';
    $('#btn-settings-cancel').hidden = !!force;
    $('#dlg-settings').showModal();
    (f.elements.box.value ? f.elements.user.value ? f.elements.box : f.elements.user : f.elements.box).focus();
  }

  function saveSettings(ev) {
    ev.preventDefault();
    const f = $('#settings-form');
    const box = f.elements.box.value.trim().toUpperCase();
    const user = f.elements.user.value.trim();
    if (!box || !user) { $('#settings-error').textContent = 'Rellena la caja y tu nombre.'; return; }
    store.set(LS.box, box);
    store.set(LS.user, user);
    $('#dlg-settings').close();
    renderHeader();
    toast('Caja activa: ' + box);
  }

  function ensureBoxAndUser() {
    if (store.get(LS.box, '') && store.get(LS.user, '')) return true;
    openSettings(false);
    return false;
  }

  function openIsbnDialog() {
    $('#i-isbn').value = '';
    $('#isbn-error').textContent = '';
    $('#dlg-isbn').showModal();
    $('#i-isbn').focus();
  }

  function submitIsbn(ev) {
    ev.preventDefault();
    const isbn = Core.normalizeIsbn($('#i-isbn').value);
    if (!isbn) { $('#isbn-error').textContent = 'No es un ISBN válido. Revisa las cifras (la última es de control).'; return; }
    $('#dlg-isbn').close();
    addIsbnItem(isbn);
    toast('ISBN en la cola');
  }

  async function openAdvanced() {
    renderAdvancedInfo();
    $('#adv-theme').value = store.get(LS.theme, '');
    $('#adv-autosave').checked = !!store.get(LS.autosave, false);
    $('#dlg-advanced').showModal();
    loadRecent();
  }

  function renderAdvancedInfo() {
    const ping = store.get(LS.ping, null);
    const link = $('#adv-sheet-link');
    if (ping && ping.sheetUrl && /^https:\/\/docs\.google\.com\//.test(ping.sheetUrl)) { link.href = ping.sheetUrl; link.hidden = false; }
    else link.hidden = true;
    const lines = ['App ' + APP_VERSION];
    if (ping) {
      lines.push('Script ' + ping.version);
      lines.push('Cascada de foto: ' + (ping.cascade || []).join(' → '));
      lines.push('Modelo IA: ' + ping.geminiModel + (ping.geminiConfigured ? '' : ' (sin clave)'));
      lines.push('Fotos en Drive: ' + (ping.savePhotos ? 'sí' : 'no'));
    } else {
      lines.push('Sin contacto con el script todavía.');
    }
    $('#adv-info').textContent = lines.join(' · ');
  }

  async function loadRecent() {
    const ul = $('#adv-recent');
    ul.replaceChildren(h('li', { class: 'muted' }, 'Cargando…'));
    try {
      const res = await api('recent', { n: 10 });
      ul.replaceChildren();
      if (!res.rows.length) ul.append(h('li', { class: 'muted' }, 'La hoja está vacía.'));
      for (const r of res.rows) {
        const undo = h('button', { type: 'button', class: 'small danger' }, 'Deshacer');
        undo.addEventListener('click', () => undoRow(r.id, r.titulo || r.isbn13, r.anadido_por));
        const open = h('button', { type: 'button', class: 'r-open', 'aria-label': 'Revisar o editar' },
          h('span', { class: 'r-text' }, h('strong', null, r.titulo || r.isbn13 || '(sin título)'), h('br'),
            'caja ' + r.caja + ' · ' + r.anadido_por + (r.tipo === 'objeto' ? ' · objeto' : '') + ' · tocar para editar'));
        open.addEventListener('click', () => openEdit(r.id));
        ul.append(h('li', null, open, undo));
      }
    } catch (e) {
      ul.replaceChildren(h('li', { class: 'muted' }, 'No se pudieron cargar: ' + e.message));
    }
  }

  async function undoRow(id, label, rowUser) {
    if (!confirm('¿Borrar de la hoja «' + (label || id) + '»?')) return;
    try {
      await api('undo', { id });
      const stack = store.get(LS.lastSaved, []).filter((x) => x.id !== id);
      store.set(LS.lastSaved, stack);
      const it = items.get(id);
      if (it) { it.status = 'undone'; await persist(it); }
      if (it && it.counted) bumpCount(it.user, -1);
      else if (rowUser && rowUser === store.get(LS.user, '')) bumpCount(rowUser, -1);
      toast('Deshecho');
      loadRecent();
    } catch (e) {
      toast('No se pudo deshacer: ' + e.message, 4000);
    }
  }

  function undoLast() {
    const stack = store.get(LS.lastSaved, []);
    const last = stack[stack.length - 1];
    if (!last) { toast('No hay nada guardado desde este móvil'); return; }
    undoRow(last.id, last.titulo, last.user);
  }

  function applyTheme() {
    const t = store.get(LS.theme, '');
    if (t) document.documentElement.dataset.theme = t;
    else delete document.documentElement.dataset.theme;
  }

  /* ---------------------------------------------------------------- */
  /* Arranque                                                          */
  /* ---------------------------------------------------------------- */

  async function ping() {
    try {
      const res = await api('ping');
      store.set(LS.ping, {
        version: res.version, sheetUrl: res.sheetUrl, cascade: res.cascade,
        geminiModel: res.geminiModel, geminiConfigured: res.geminiConfigured, savePhotos: res.savePhotos
      });
      authFailed = false;
      showBanner('');
    } catch (e) {
      if (e.code === 'UNAUTHORIZED') {
        authFailed = true;
        showBanner('El token no es válido (¿se ha rotado?). Escanea el QR de configuración nuevo en Avanzado.');
      } else if (e.code === 'BAD_RESPONSE') {
        showBanner(e.message);
      }
    }
  }

  function showScreen(name) {
    $('#screen-setup').hidden = name !== 'setup';
    $('#screen-main').hidden = name !== 'main';
  }

  let started = false;
  async function start() {
    if (!getConfig()) { showScreen('setup'); return; }
    showScreen('main');
    renderHeader();
    if (!started) {
      started = true;
      await loadQueue();
    }
    if (!store.get(LS.box, '') || !store.get(LS.user, '')) openSettings(true);
    ping().then(pump);
    pump();
  }

  /**
   * Service worker. Cuando se publica una versión nueva, el nuevo SW se activa solo
   * (skipWaiting) y toma el control: entonces se recarga la página para usar ya los
   * archivos nuevos. Si hay algo abierto (revisión, escáner…), no se interrumpe: se
   * muestra un aviso con un botón para actualizar.
   */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;   // primera instalación: nada que recargar
      const busy = [...document.querySelectorAll('dialog')].some((d) => d.open);
      if (!busy) { reloading = true; location.reload(); return; }
      showUpdateBanner();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      // Al volver a la app (p. ej. desde otra app del móvil), comprobar si hay versión nueva.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    }).catch(() => { /* sin SW la app funciona igual con red */ });
  }

  function showUpdateBanner() {
    const bar = $('#update-bar');
    if (!bar.hidden) return;
    bar.hidden = false;
    $('#btn-update-now').onclick = () => { $('#btn-update-now').disabled = true; location.reload(); };
    $('#btn-update-later').onclick = () => { bar.hidden = true; };
  }

  function bind() {
    $('#btn-setup-scan').addEventListener('click', () => openScanner('qr'));
    $('#btn-setup-paste').addEventListener('click', () => {
      if (applyConfigText($('#setup-link').value)) { $('#setup-link').value = ''; toast('Configuración guardada'); start(); }
      else $('#setup-msg').textContent = 'Ese enlace no es válido. Debe contener #u=…&t=…';
    });

    $('#btn-box').addEventListener('click', () => openSettings(false));
    $('#btn-scan').addEventListener('click', () => { if (ensureBoxAndUser()) openScanner('isbn'); });
    $('#btn-photo').addEventListener('click', () => { if (ensureBoxAndUser()) $('#file-photo').click(); });
    $('#btn-object').addEventListener('click', () => { if (ensureBoxAndUser()) $('#file-object').click(); });
    $('#btn-isbn-manual').addEventListener('click', () => { if (ensureBoxAndUser()) openIsbnDialog(); });
    $('#btn-manual').addEventListener('click', async () => {
      if (!ensureBoxAndUser()) return;
      const item = newItem('manual', { status: 'review', draft: emptyDraft('libro'), result: { candidates: [] } });
      await persist(item);
      openReview(item.id);
    });
    $('#file-photo').addEventListener('change', (e) => onPhotoChosen(e.target, 'photo'));
    $('#file-object').addEventListener('change', (e) => onPhotoChosen(e.target, 'object'));

    $('#btn-scanner-close').addEventListener('click', closeScanner);
    $('#dlg-scanner').addEventListener('close', closeScanner);
    $('#btn-torch').addEventListener('click', toggleTorch);
    $('#btn-scanner-type').addEventListener('click', () => { closeScanner(); openIsbnDialog(); });
    $('#btn-scan-mode').addEventListener('click', toggleScanMode);
    $('#btn-scan-again').addEventListener('click', startCamera);

    $('#review-form').addEventListener('submit', confirmReview);
    $('#review-form').addEventListener('change', (e) => { if (e.target.name === 'tipo') updateTipoVisibility(); });
    $('#btn-review-ai').addEventListener('click', retryWithAI);
    $('#btn-review-discard').addEventListener('click', discardReview);
    $('#btn-review-later').addEventListener('click', () => $('#dlg-review').close());
    $('#dlg-review').addEventListener('close', () => { editCtx = null; });

    $('#settings-form').addEventListener('submit', saveSettings);
    $('#btn-settings-cancel').addEventListener('click', () => $('#dlg-settings').close());
    $('#dlg-settings').addEventListener('cancel', (e) => { if ($('#btn-settings-cancel').hidden) e.preventDefault(); });

    $('#isbn-form').addEventListener('submit', submitIsbn);
    $('#btn-isbn-cancel').addEventListener('click', () => $('#dlg-isbn').close());

    $('#btn-advanced').addEventListener('click', openAdvanced);
    $('#btn-adv-close').addEventListener('click', () => $('#dlg-advanced').close());
    $('#adv-refresh').addEventListener('click', loadRecent);
    $('#adv-undo-last').addEventListener('click', undoLast);
    $('#adv-change').addEventListener('click', () => { $('#dlg-advanced').close(); openSettings(false); });
    $('#adv-theme').addEventListener('change', (e) => { store.set(LS.theme, e.target.value); applyTheme(); });
    $('#adv-autosave').addEventListener('change', (e) => store.set(LS.autosave, e.target.checked));
    $('#adv-retry').addEventListener('click', () => {
      for (const it of items.values()) {
        if (it.status === 'error') it.status = it.draft && it.result ? 'queued' : 'pending';
        if (it.status === 'pending' || it.status === 'queued') { it.nextTryAt = 0; it.attempts = 0; }
      }
      authFailed = false;
      renderQueue();
      ping().then(pump);
      toast('Reintentando');
    });
    $('#adv-clear').addEventListener('click', async () => {
      for (const it of [...items.values()]) if (it.status === 'saved' || it.status === 'undone') await removeItem(it.id);
      toast('Lista limpia');
    });
    $('#adv-reconfigure').addEventListener('click', () => { $('#dlg-advanced').close(); openScanner('qr'); });
    $('#adv-forget').addEventListener('click', () => {
      if (!confirm('¿Borrar la configuración (enlace y token) de este móvil? La cola no se borra.')) return;
      store.del(LS.config);
      store.del(LS.ping);
      $('#dlg-advanced').close();
      showScreen('setup');
    });

    window.addEventListener('online', () => {
      renderHeader();
      for (const it of items.values()) if (it.waiting) it.nextTryAt = 0;
      pump();
    });
    window.addEventListener('offline', renderHeader);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { renderHeader(); pump(); }
      else if (scanner.active) closeScanner();
    });
  }

  function init() {
    applyTheme();
    takeConfigFromLocation();
    bind();
    registerServiceWorker();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    start();
  }

  init();
})();
