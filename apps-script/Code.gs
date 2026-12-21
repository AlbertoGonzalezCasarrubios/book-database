/**
 * Code.gs — backend del inventario (aplicación web de Apps Script).
 *
 * Es el ÚNICO componente que escribe en la hoja y que llama a APIs externas.
 * El esquema y la normalización están en Normalize.gs (mismo proyecto).
 *
 * Publicación: Implementar → Aplicación web → Ejecutar como: yo · Acceso: cualquier usuario.
 * Configuración: Script Properties (ver README.md). Ningún secreto vive en el código.
 *
 * Seguridad: cada petición lleva el TOKEN en el cuerpo. Si no coincide se responde
 * {ok:false, error:"UNAUTHORIZED"} sin más detalles. Nunca se registra el cuerpo de
 * la petición (contiene el token y la imagen).
 */

var VERSION = '1.1.0';

var DEFAULTS = {
  SHEET_NAME: 'Inventario',
  GEMINI_MODEL: 'gemini-3.5-flash-lite', // comprobado en aistudio.google.com/docs/models (dic. 2026); cámbialo en Script Properties
  CASCADE: 'ocr,gemini',
  OCR_MIN_SCORE: '0.6',
  OCR_LANGUAGE: 'es',
  SAVE_PHOTOS: 'true',
  PHOTOS_FOLDER_NAME: 'Inventario - fotos'
};

var CACHE_TTL_FOUND = 21600;   // 6 h (máximo de CacheService)
var CACHE_TTL_MISS = 3600;     // 1 h para "no encontrado"
var UNDO_WINDOW = 20;          // solo se pueden deshacer las últimas 20 filas
var LOCK_WAIT_MS = 20000;
var MAX_IMAGE_BASE64 = 8 * 1024 * 1024; // ~6 MB de imagen; el cliente envía ~0,3 MB

/* ================================================================== */
/* Entrada HTTP                                                        */
/* ================================================================== */

function doGet() {
  return json_({ ok: false, error: 'USE_POST', message: 'Este servicio solo acepta POST.' });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'BAD_REQUEST', message: 'El cuerpo no es JSON válido.' });
  }
  var props = PropertiesService.getScriptProperties();
  var expected = props.getProperty('TOKEN');
  if (!expected || expected.length < 32 || !safeEqual(req.token, expected)) {
    return json_({ ok: false, error: 'UNAUTHORIZED' });
  }
  delete req.token;

  var handlers = {
    ping: actionPing_,
    lookupIsbn: actionLookupIsbn_,
    identifyPhoto: actionIdentifyPhoto_,
    save: actionSave_,
    recent: actionRecent_,
    undo: actionUndo_,
    get: actionGet_,
    update: actionUpdate_
  };
  var handler = handlers[req.action];
  if (!handler) return json_({ ok: false, error: 'UNKNOWN_ACTION', message: 'Acción desconocida.' });

  try {
    var result = handler(req, props);
    if (result && result.ok === false) return json_(result);
    result = result || {};
    result.ok = true;
    return json_(result);
  } catch (err) {
    if (err && err.code) return json_({ ok: false, error: err.code, message: err.message });
    // Solo el mensaje, nunca la petición (lleva token e imagen).
    console.error('Error en ' + req.action + ': ' + (err && err.message));
    return json_({ ok: false, error: 'INTERNAL', message: 'Error interno: ' + (err && err.message) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function fail_(code, message) {
  var e = new Error(message);
  e.code = code;
  return e;
}

function prop_(props, key) {
  var v = props.getProperty(key);
  return v === null || v === '' ? DEFAULTS[key] : v;
}

/* ================================================================== */
/* Acciones                                                            */
/* ================================================================== */

function actionPing_(req, props) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return {
    version: VERSION,
    sheetUrl: props.getProperty('SHEET_URL') || ss.getUrl(),
    cascade: parseCascade(prop_(props, 'CASCADE')),
    geminiModel: prop_(props, 'GEMINI_MODEL'),
    geminiConfigured: !!props.getProperty('GEMINI_API_KEY'),
    savePhotos: prop_(props, 'SAVE_PHOTOS') === 'true'
  };
}

function actionLookupIsbn_(req, props) {
  var isbn = normalizeIsbn(req.isbn);
  if (!isbn) return { ok: false, error: 'INVALID_ISBN', message: 'El ISBN no es válido (dígito de control incorrecto).' };
  var found = lookupIsbnCandidate_(isbn, 'isbn', props);
  var candidate = found || normalizeCandidate({ tipo: 'libro', isbn13: isbn, origen: 'manual' });
  return {
    candidates: [candidate],
    found: !!found,
    warning: found ? '' : 'NOT_FOUND',
    duplicates: findDuplicates_(isbn)
  };
}

/**
 * Cascada de identificación por foto. `mode`: 'auto' (sigue CASCADE), 'gemini' u 'ocr'.
 * Devuelve candidatos + `steps` (qué nivel dio resultado, útil para la prueba de 30 libros).
 */
function actionIdentifyPhoto_(req, props) {
  var blob = imageBlob_(req.imageBase64, req.mime);
  var order = req.mode === 'gemini' ? ['gemini'] : req.mode === 'ocr' ? ['ocr'] : parseCascade(prop_(props, 'CASCADE'));
  var minScore = Number(prop_(props, 'OCR_MIN_SCORE')) || 0.6;
  var steps = [];
  var weak = [];     // candidatos de OCR por debajo del umbral, por si nada mejor
  var lastError = null;

  for (var i = 0; i < order.length; i++) {
    var step = order[i];
    try {
      if (step === 'ocr') {
        var r = identifyByOcr_(blob, props, minScore);
        steps.push({ step: 'ocr', result: r.reliable ? 'ok' : (r.candidates.length ? 'weak' : 'no_match'), viaIsbn: !!r.viaIsbn });
        if (r.reliable) return photoResult_(r.candidates, 'ocr', steps, '');
        weak = weak.concat(r.candidates);
      } else if (step === 'gemini') {
        var g = identifyByGemini_(blob, req.mime, props);
        steps.push({ step: 'gemini', result: g.length ? 'ok' : 'no_match' });
        if (g.length) return photoResult_(g, 'gemini', steps, '');
      }
    } catch (err) {
      if (!err.code) throw err;
      steps.push({ step: step, result: 'error', error: err.code });
      lastError = err;
    }
  }

  if (weak.length) {
    return photoResult_(weak.slice(0, 3), 'ocr', steps, lastError ? lastError.code : 'LOW_CONFIDENCE');
  }
  if (lastError) {
    return { ok: false, error: lastError.code, message: lastError.message, steps: steps };
  }
  return { candidates: [], source: '', steps: steps, warning: 'NO_MATCH' };
}

function photoResult_(candidates, source, steps, warning) {
  var dup = {};
  candidates.forEach(function (c) { if (c.isbn13 && !dup[c.isbn13]) dup[c.isbn13] = findDuplicates_(c.isbn13); });
  return { candidates: candidates, source: source, steps: steps, warning: warning || '', duplicatesByIsbn: dup };
}

/**
 * Guarda una fila. Idempotente: el ID (UUID) lo genera el cliente; si ya existe,
 * devuelve la fila existente sin crear otra (reintentos tras perder la respuesta).
 */
function actionSave_(req, props) {
  var id = String(req.id || '').toLowerCase();
  if (!isUuid(id)) return { ok: false, error: 'BAD_REQUEST', message: 'Falta un ID (UUID) válido.' };
  var box = normalizeBox(req.box);
  var user = normalizeUser(req.user);
  if (!box) return { ok: false, error: 'BAD_REQUEST', message: 'Falta la caja.' };
  if (!user) return { ok: false, error: 'BAD_REQUEST', message: 'Falta el nombre de quien añade.' };

  var candidate = normalizeCandidate(req.candidate);   // no nos fiamos del cliente
  if (!candidate.titulo && !candidate.isbn13) {
    return { ok: false, error: 'BAD_REQUEST', message: 'Hace falta al menos un título o un ISBN.' };
  }

  var sheet = getSheet_();
  var existing = findRowById_(sheet, id);
  if (existing) return { id: id, rowNumber: existing.rowNumber, row: existing.row, alreadySaved: true };

  // La foto se sube FUERA del bloqueo (es lenta y no toca la hoja).
  var fotoUrl = '';
  if (req.imageBase64 && prop_(props, 'SAVE_PHOTOS') === 'true') {
    fotoUrl = savePhoto_(req.imageBase64, req.mime, id, box, props);
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return { ok: false, error: 'BUSY', message: 'La hoja está ocupada; se reintentará.' };
  try {
    existing = findRowById_(sheet, id);
    if (existing) return { id: id, rowNumber: existing.rowNumber, row: existing.row, alreadySaved: true };
    var row = candidateToRow(candidate, { id: id, fecha: new Date(), user: user, box: box, fotoUrl: fotoUrl });
    var rowNumber = lastDataRow_(sheet) + 1;
    if (rowNumber > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 100);
    sheet.getRange(rowNumber, 1, 1, COLUMNS.length).setValues([row]);
    SpreadsheetApp.flush();
    return { id: id, rowNumber: rowNumber, row: publicRow_(rowToObject(row)) };
  } finally {
    lock.releaseLock();
  }
}

/** Fila completa por ID, para revisarla o editarla desde la app. */
function actionGet_(req) {
  var id = String(req.id || '').toLowerCase();
  if (!isUuid(id)) return { ok: false, error: 'BAD_REQUEST', message: 'ID no válido.' };
  var sheet = getSheet_();
  var found = findRowById_(sheet, id);
  if (!found) return { ok: false, error: 'NOT_FOUND', message: 'Esa fila ya no está en la hoja.' };
  return { rowNumber: found.rowNumber, row: fullRow_(found.raw) };
}

/**
 * Corrige una fila ya guardada. Se sustituyen los campos editables (normalizados
 * otra vez en el servidor) y la caja; se conservan ID, fecha, quién la añadió,
 * foto, origen y fiabilidad.
 */
function actionUpdate_(req) {
  var id = String(req.id || '').toLowerCase();
  if (!isUuid(id)) return { ok: false, error: 'BAD_REQUEST', message: 'ID no válido.' };
  var c = normalizeCandidate(req.candidate);
  if (!c.titulo && !c.isbn13) return { ok: false, error: 'BAD_REQUEST', message: 'Hace falta al menos un título o un ISBN.' };
  var sheet = getSheet_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return { ok: false, error: 'BUSY', message: 'La hoja está ocupada; inténtalo de nuevo.' };
  try {
    var found = findRowById_(sheet, id);
    if (!found) return { ok: false, error: 'NOT_FOUND', message: 'Esa fila ya no está en la hoja.' };
    var old = rowToObject(found.raw);
    c.origen = old.origen;
    c.fiabilidad = old.fiabilidad;
    var box = normalizeBox(req.box) || old.caja;
    var row = candidateToRow(c, { id: old.id, fecha: old.fecha_hora, user: old.anadido_por, box: box, fotoUrl: old.foto_url });
    sheet.getRange(found.rowNumber, 1, 1, COLUMNS.length).setValues([row]);
    SpreadsheetApp.flush();
    return { id: id, rowNumber: found.rowNumber, row: fullRow_(row) };
  } finally {
    lock.releaseLock();
  }
}

/** Todos los campos de una fila, listos para JSON (fechas en ISO, ISBN como texto). */
function fullRow_(raw) {
  var o = rowToObject(raw);
  o.fecha_hora = o.fecha_hora instanceof Date ? o.fecha_hora.toISOString() : String(o.fecha_hora || '');
  o.isbn13 = String(o.isbn13 || '');
  return o;
}

function actionRecent_(req) {
  var n = Math.max(1, Math.min(50, Number(req.n) || 10));
  var sheet = getSheet_();
  var last = lastDataRow_(sheet);
  if (last < 2) return { rows: [] };
  var first = Math.max(2, last - n + 1);
  var values = sheet.getRange(first, 1, last - first + 1, COLUMNS.length).getValues();
  var rows = values.map(function (r, i) {
    var o = publicRow_(rowToObject(r));
    o.rowNumber = first + i;
    return o;
  }).reverse();
  return { rows: rows };
}

function actionUndo_(req) {
  var id = String(req.id || '').toLowerCase();
  if (!isUuid(id)) return { ok: false, error: 'BAD_REQUEST', message: 'ID no válido.' };
  var sheet = getSheet_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return { ok: false, error: 'BUSY', message: 'La hoja está ocupada; inténtalo de nuevo.' };
  var fotoUrl = '';
  try {
    var last = lastDataRow_(sheet);
    var first = Math.max(2, last - UNDO_WINDOW + 1);
    if (last < 2) return { ok: false, error: 'NOT_FOUND', message: 'No hay filas.' };
    var ids = sheet.getRange(first, 1, last - first + 1, 1).getValues();
    var rowNumber = 0;
    for (var i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]).toLowerCase() === id) { rowNumber = first + i; break; }
    }
    if (!rowNumber) return { ok: false, error: 'NOT_FOUND', message: 'Esa fila no está entre las últimas ' + UNDO_WINDOW + '.' };
    fotoUrl = String(sheet.getRange(rowNumber, columnIndex('foto_url') + 1).getValue() || '');
    sheet.deleteRow(rowNumber);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  trashPhoto_(fotoUrl);
  return { id: id, deleted: true };
}

/** Mueve a la papelera de Drive la foto de una fila (si la hay). Devuelve true si lo consiguió. */
function trashPhoto_(fotoUrl) {
  var fileId = (String(fotoUrl || '').match(/\/d\/([A-Za-z0-9_-]+)/) || [])[1];
  if (!fileId) return false;
  try {
    Drive.Files.update({ trashed: true }, fileId);
    return true;
  } catch (err) {
    console.warn('No se pudo mover la foto a la papelera: ' + err.message);
    return false;
  }
}

function publicRow_(o) {
  return {
    id: o.id, fecha_hora: o.fecha_hora instanceof Date ? o.fecha_hora.toISOString() : String(o.fecha_hora || ''),
    anadido_por: o.anadido_por, caja: o.caja, tipo: o.tipo, isbn13: String(o.isbn13 || ''),
    titulo: o.titulo, autores: o.autores, origen: o.origen
  };
}

/* ================================================================== */
/* Hoja                                                                */
/* ================================================================== */

/** Devuelve la hoja del inventario; la crea con cabeceras, formatos y validaciones si no existe. */
function getSheet_() {
  var props = PropertiesService.getScriptProperties();
  var name = prop_(props, 'SHEET_NAME');
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (sheet) {
    var current = sheet.getRange(1, 1, 1, COLUMNS.length).getValues()[0];
    var expected = headers();
    for (var i = 0; i < expected.length; i++) {
      if (String(current[i]).trim() !== expected[i]) {
        throw fail_('SCHEMA_MISMATCH', 'La cabecera de la columna ' + (i + 1) + ' debería ser "' + expected[i] + '" y es "' + current[i] + '".');
      }
    }
    return sheet;
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(LOCK_WAIT_MS);
  try {
    sheet = ss.getSheetByName(name);
    if (sheet) return sheet;
    sheet = ss.insertSheet(name);
    setupSheet_(sheet);
    return sheet;
  } finally {
    lock.releaseLock();
  }
}

function setupSheet_(sheet) {
  var n = COLUMNS.length;
  sheet.getRange(1, 1, 1, n).setValues([headers()]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  var rows = sheet.getMaxRows() - 1;
  function col(key) { return sheet.getRange(2, columnIndex(key) + 1, rows, 1); }
  // Texto plano para que Sheets no convierta "9788420412146" en 9,79E+12 ni "014" en 14.
  ['id', 'caja', 'isbn13'].forEach(function (k) { col(k).setNumberFormat('@'); });
  col('fecha_hora').setNumberFormat('yyyy-mm-dd hh:mm');
  col('fiabilidad').setNumberFormat('0.00');
  col('valor_min').setNumberFormat('0.00');
  col('valor_max').setNumberFormat('0.00');
  ['tipo', 'origen', 'estado', 'destino'].forEach(function (k) {
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(ENUMS[k], true).setAllowInvalid(false).build();
    col(k).setDataValidation(rule);
  });
}

/**
 * Última fila con ID en la columna A. Usa la columna de ID (no getLastRow) para que
 * columnas extra con fórmulas (p. ej. enlaces HYPERLINK) no alteren dónde se escribe.
 */
function lastDataRow_(sheet) {
  if (sheet.getRange(2, 1).isBlank()) return 1;
  return sheet.getRange(1, 1).getNextDataCell(SpreadsheetApp.Direction.DOWN).getRow();
}

function findRowById_(sheet, id) {
  var last = lastDataRow_(sheet);
  if (last < 2) return null;
  var cell = sheet.getRange(2, 1, last - 1, 1).createTextFinder(id).matchEntireCell(true).findNext();
  if (!cell) return null;
  var rowNumber = cell.getRow();
  var row = sheet.getRange(rowNumber, 1, 1, COLUMNS.length).getValues()[0];
  return { rowNumber: rowNumber, row: publicRow_(rowToObject(row)), raw: row };
}

/** Filas que ya tienen ese ISBN: [{id, caja, fila, titulo}] (máx. 5). */
function findDuplicates_(isbn) {
  if (!isbn) return [];
  var sheet = getSheet_();
  var last = lastDataRow_(sheet);
  if (last < 2) return [];
  var col = columnIndex('isbn13') + 1;
  var cells = sheet.getRange(2, col, last - 1, 1).createTextFinder(isbn).matchEntireCell(true).findAll();
  return cells.slice(0, 5).map(function (c) {
    var r = c.getRow();
    var row = sheet.getRange(r, 1, 1, COLUMNS.length).getValues()[0];
    var o = rowToObject(row);
    return { id: o.id, caja: o.caja, fila: r, titulo: o.titulo };
  });
}

/* ================================================================== */
/* Nivel 1: ISBN → Google Books / Open Library                         */
/* ================================================================== */

/** Candidato normalizado para un ISBN-13 válido, o null si ninguna fuente lo conoce. Cacheado. */
function lookupIsbnCandidate_(isbn, origen, props) {
  var cache = CacheService.getScriptCache();
  var key = 'isbn:' + isbn;
  var hit = cache.get(key);
  var base;
  if (hit) {
    base = JSON.parse(hit);
  } else {
    var gb = null;
    try {
      var items = googleBooksSearch_('isbn:' + isbn, 3, props);
      for (var i = 0; i < items.length && !gb; i++) {
        var c = fromGoogleBooksVolume(items[i], 'isbn');
        if (!c.isbn13 || c.isbn13 === isbn) gb = c;
      }
      if (gb) gb.isbn13 = isbn;
    } catch (err) {
      console.warn('Google Books no disponible: ' + err.message);
    }
    var needsMore = !gb || !gb.titulo || !gb.autores || !gb.editorial || !gb.anio;
    var ol = needsMore ? openLibraryByIsbn_(isbn) : null;
    base = gb ? mergeCandidates(gb, ol) : ol;
    cache.put(key, JSON.stringify(base), base ? CACHE_TTL_FOUND : CACHE_TTL_MISS);
  }
  if (!base || !base.titulo) return null;
  var out = mergeCandidates(base, {});
  out.origen = origen;
  out.fiabilidad = 1;
  return out;
}

/** Busca en Google Books. Usa la clave GOOGLE_BOOKS_API_KEY (en cabecera) si existe. Cacheado. */
function googleBooksSearch_(q, max, props) {
  var cache = CacheService.getScriptCache();
  var key = 'gb:' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, q + '|' + max));
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var url = 'https://www.googleapis.com/books/v1/volumes?q=' + encodeURIComponent(q) +
    '&maxResults=' + max + '&printType=books' +
    '&fields=items(id,volumeInfo(title,subtitle,authors,publisher,publishedDate,language,industryIdentifiers))';
  var headers = {};
  var apiKey = props.getProperty('GOOGLE_BOOKS_API_KEY');
  if (apiKey) headers['x-goog-api-key'] = apiKey;
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: headers });
  var code = res.getResponseCode();
  if (code === 429) throw fail_('BOOKS_RATE_LIMIT', 'Google Books ha limitado las consultas (429).');
  if (code !== 200) throw fail_('BOOKS_ERROR', 'Google Books respondió ' + code + '.');
  var items = (JSON.parse(res.getContentText()).items) || [];
  cache.put(key, JSON.stringify(items), CACHE_TTL_FOUND);
  return items;
}

function openLibraryByIsbn_(isbn) {
  try {
    var url = 'https://openlibrary.org/api/books?bibkeys=ISBN:' + isbn + '&jscmd=data&format=json';
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) return null;
    var data = JSON.parse(res.getContentText())['ISBN:' + isbn];
    return data ? fromOpenLibraryData(data, isbn, 'isbn') : null;
  } catch (err) {
    console.warn('Open Library no disponible: ' + err.message);
    return null;
  }
}

/* ================================================================== */
/* Nivel 2: OCR (conversión de Drive a Google Doc, Drive API v3)       */
/* ================================================================== */

function identifyByOcr_(blob, props, minScore) {
  var text = ocrImage_(blob, prop_(props, 'OCR_LANGUAGE'));
  if (!text || text.replace(/\s/g, '').length < 3) return { candidates: [], reliable: false };

  // ¿Hay un ISBN legible (p. ej. foto de la página de créditos)? Es lo más fiable.
  var isbns = findIsbnsInText(text);
  for (var i = 0; i < isbns.length; i++) {
    var c = lookupIsbnCandidate_(isbns[i], 'ocr', props);
    if (c) { c.fiabilidad = 0.95; return { candidates: [c], reliable: true, viaIsbn: true }; }
  }

  var queries = buildOcrQueries(text);
  var all = [];
  queries.forEach(function (q) {
    try {
      googleBooksSearch_(q, 8, props).forEach(function (item) { all.push(fromGoogleBooksVolume(item, 'ocr')); });
    } catch (err) {
      if (err.code !== 'BOOKS_RATE_LIMIT') throw err;
    }
  });
  var ranked = rankCandidates(all, text, 3);
  return { candidates: ranked, reliable: ranked.length > 0 && ranked[0].fiabilidad >= minScore };
}

/**
 * OCR con la conversión de Drive: se sube la imagen pidiendo mimeType de Google Doc
 * (servicio avanzado Drive v3, con ocrLanguage), se exporta como texto y se borra.
 */
function ocrImage_(blob, language) {
  var meta = { name: 'ocr-tmp-' + Utilities.getUuid(), mimeType: MimeType.GOOGLE_DOCS };
  var file;
  try {
    file = Drive.Files.create(meta, blob, { ocrLanguage: language || 'es', fields: 'id' });
  } catch (err) {
    throw fail_('OCR_ERROR', 'Falló el OCR de Drive: ' + err.message);
  }
  try {
    var res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + file.id + '/export?mimeType=text/plain', {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) throw fail_('OCR_ERROR', 'No se pudo leer el texto del OCR (' + res.getResponseCode() + ').');
    return res.getContentText('UTF-8').replace(/^\uFEFF/, '');
  } finally {
    try { Drive.Files.remove(file.id); } catch (err) { console.warn('No se pudo borrar el archivo temporal de OCR: ' + err.message); }
  }
}

/* ================================================================== */
/* Nivel 3: Gemini con salida estructurada                             */
/* ================================================================== */

var GEMINI_PROMPT = [
  'Eres un catalogador. Mira la foto (portadilla, cubierta o página de créditos de un libro, o un objeto).',
  'Devuelve SOLO lo que se LEE en la imagen. Reglas:',
  '- Si un dato no se ve con claridad, usa null. No completes con lo que "sabes" del libro.',
  '- NO inventes ISBN ni año: solo si están impresos y legibles en la foto.',
  '- autores: nombres tal como aparecen, en orden natural ("Gabriel García Márquez"); lista vacía si no hay.',
  '- idioma: código ISO 639-1 del texto del libro (es, en, fr, ca...), o null.',
  '- edicion: texto de edición si aparece ("2.ª edición", "Primera edición, 1975"), o null.',
  '- tipo: "objeto" si no es un libro; entonces pon en titulo un nombre breve y descriptivo del objeto.',
  '- legibilidad: de 0 a 1, cuánto se lee la imagen (0 ilegible, 1 perfectamente legible).',
  '- notas: solo observaciones visibles relevantes (dedicatoria, firma, daños), o null.'
].join('\n');

var GEMINI_JSON_SCHEMA = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['libro', 'objeto'] },
    titulo: { type: ['string', 'null'] },
    autores: { type: 'array', items: { type: 'string' } },
    editorial: { type: ['string', 'null'] },
    anio: { type: ['integer', 'null'] },
    idioma: { type: ['string', 'null'] },
    edicion: { type: ['string', 'null'] },
    isbn: { type: ['string', 'null'] },
    legibilidad: { type: 'number', minimum: 0, maximum: 1 },
    notas: { type: ['string', 'null'] }
  },
  required: ['tipo', 'titulo', 'autores', 'editorial', 'anio', 'idioma', 'edicion', 'isbn', 'legibilidad', 'notas']
};

/** Mismo esquema en el formato OpenAPI (responseSchema), por si el modelo no acepta responseJsonSchema. */
function geminiOpenApiSchema_() {
  function s(t) { return { type: t, nullable: true }; }
  return {
    type: 'OBJECT',
    properties: {
      tipo: { type: 'STRING', enum: ['libro', 'objeto'] },
      titulo: s('STRING'), autores: { type: 'ARRAY', items: { type: 'STRING' } },
      editorial: s('STRING'), anio: s('INTEGER'), idioma: s('STRING'), edicion: s('STRING'),
      isbn: s('STRING'), legibilidad: { type: 'NUMBER' }, notas: s('STRING')
    },
    required: GEMINI_JSON_SCHEMA.required
  };
}

function identifyByGemini_(blob, mime, props) {
  var apiKey = props.getProperty('GEMINI_API_KEY');
  if (!apiKey) throw fail_('GEMINI_NOT_CONFIGURED', 'Falta GEMINI_API_KEY en las propiedades del script.');
  var model = prop_(props, 'GEMINI_MODEL');
  var r = callGemini_(model, apiKey, Utilities.base64Encode(blob.getBytes()), mime || 'image/jpeg', true);
  var c = fromGeminiResult(r);
  if (!c.titulo && !c.isbn13) return [];

  // ISBN leído por Gemini: ya validado (dígito de control) en fromGeminiResult; contrastarlo.
  if (c.isbn13) {
    var db = lookupIsbnCandidate_(c.isbn13, 'gemini', props);
    if (db) {
      var sameBook = !c.titulo || scoreCandidateAgainstText(db, c.titulo + ' ' + c.autores) >= 0.5;
      if (sameBook) {
        var merged = mergeCandidates(c, db);   // lo leído en ESTA edición manda; la base rellena huecos
        merged.fiabilidad = Math.max(c.fiabilidad || 0, 0.9);
        return [merged];
      }
      // El ISBN no casa con lo leído: no lo damos por bueno.
      c.isbn13 = '';
      c.notas = (c.notas ? c.notas + '\n' : '') + 'ISBN leído no coincide con el título; revísalo.';
    }
  }
  return [c];
}

function callGemini_(model, apiKey, base64, mime, useJsonSchema) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  var generationConfig = { responseMimeType: 'application/json', temperature: 0 };
  if (useJsonSchema) generationConfig.responseJsonSchema = GEMINI_JSON_SCHEMA;
  else generationConfig.responseSchema = geminiOpenApiSchema_();
  var body = {
    contents: [{ role: 'user', parts: [{ text: GEMINI_PROMPT }, { inlineData: { mimeType: mime, data: base64 } }] }],
    generationConfig: generationConfig
  };
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },   // la clave va en cabecera, nunca en la URL
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code === 429) {
    throw fail_('RATE_LIMIT', 'Se ha agotado la cuota gratuita de Gemini por ahora. Rellena los datos a mano o inténtalo más tarde; la foto se conserva.');
  }
  if (code === 400 && useJsonSchema && /responseJsonSchema|response_json_schema/i.test(text)) {
    return callGemini_(model, apiKey, base64, mime, false);
  }
  if (code === 404) throw fail_('GEMINI_MODEL', 'El modelo "' + model + '" no existe o fue retirado. Cambia GEMINI_MODEL en las propiedades del script.');
  if (code === 401 || code === 403) throw fail_('GEMINI_AUTH', 'La clave de Gemini no es válida o no tiene permiso (' + code + ').');
  if (code >= 500) throw fail_('GEMINI_UNAVAILABLE', 'Gemini no está disponible ahora (' + code + '). Inténtalo más tarde.');
  if (code !== 200) throw fail_('GEMINI_ERROR', 'Gemini respondió ' + code + '.');

  var data = JSON.parse(text);
  var cand = (data.candidates || [])[0];
  var part = cand && cand.content && (cand.content.parts || []).filter(function (p) { return typeof p.text === 'string' && !p.thought; })[0];
  if (!part) throw fail_('GEMINI_EMPTY', 'Gemini no devolvió datos' + (cand && cand.finishReason ? ' (' + cand.finishReason + ')' : '') + '.');
  try {
    return JSON.parse(part.text);
  } catch (err) {
    throw fail_('GEMINI_EMPTY', 'La respuesta de Gemini no era JSON válido.');
  }
}

/* ================================================================== */
/* Fotos en Drive                                                      */
/* ================================================================== */

function imageBlob_(base64, mime) {
  if (!base64 || typeof base64 !== 'string') throw fail_('BAD_REQUEST', 'Falta la imagen.');
  if (base64.length > MAX_IMAGE_BASE64) throw fail_('IMAGE_TOO_LARGE', 'La imagen es demasiado grande.');
  mime = /^image\/(jpeg|png|webp)$/.test(mime || '') ? mime : 'image/jpeg';
  try {
    return Utilities.newBlob(Utilities.base64Decode(base64), mime, 'foto.' + mime.split('/')[1]);
  } catch (err) {
    throw fail_('BAD_REQUEST', 'La imagen no es base64 válido.');
  }
}

/** Sube la foto a la carpeta de fotos (creada por el propio script) y devuelve su URL. */
function savePhoto_(base64, mime, id, box, props) {
  try {
    var blob = imageBlob_(base64, mime);
    var folderId = photosFolderId_(props);
    var file = Drive.Files.create({ name: box + '_' + id + '.jpg', parents: [folderId], mimeType: blob.getContentType() }, blob, { fields: 'id' });
    return 'https://drive.google.com/file/d/' + file.id + '/view';
  } catch (err) {
    console.warn('No se pudo guardar la foto: ' + err.message);
    return '';   // la fila se guarda igualmente
  }
}

function photosFolderId_(props) {
  var id = props.getProperty('PHOTOS_FOLDER_ID');
  if (id) return id;
  var lock = LockService.getScriptLock();
  lock.waitLock(LOCK_WAIT_MS);
  try {
    id = props.getProperty('PHOTOS_FOLDER_ID');
    if (id) return id;
    var folder = Drive.Files.create({ name: DEFAULTS.PHOTOS_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' });
    props.setProperty('PHOTOS_FOLDER_ID', folder.id);
    return folder.id;
  } finally {
    lock.releaseLock();
  }
}

/* ================================================================== */
/* Menú de la hoja: limpiar el inventario tras una prueba              */
/* ================================================================== */

var CLEAN_SILENT_BELOW = 10;  // menos de 10 filas: se borra sin preguntar
var CLEAN_STRONG_ABOVE = 50;  // más de 50 filas: hay que escribir BORRAR

/** Añade el menú «Inventario» al abrir la hoja (activador simple). */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Inventario')
    .addItem('Limpiar inventario (pruebas)…', 'limpiarInventario')
    .addToUi();
}

/**
 * Vacía todas las filas de datos (conserva cabeceras, formatos, desplegables y
 * columnas extra de la derecha) y manda sus fotos a la papelera de Drive.
 *   - menos de 10 filas: sin preguntar;
 *   - de 10 a 50: pide confirmación;
 *   - más de 50: hay que escribir BORRAR.
 * Ejecútala desde el menú Inventario de la hoja (desde el editor no puede preguntar).
 */
function limpiarInventario() {
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (err) { ui = null; }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = getSheet_();
  var n = lastDataRow_(sheet) - 1;

  if (n <= 0) { notify_(ui, ss, 'La hoja ya está vacía.'); return; }

  // Preguntar ANTES de bloquear la hoja, para no frenar a quien esté guardando.
  if (n >= CLEAN_SILENT_BELOW) {
    if (!ui) throw new Error('Hay ' + n + ' filas: ejecútalo desde el menú Inventario de la hoja para poder confirmar.');
    if (n > CLEAN_STRONG_ABOVE) {
      var r = ui.prompt('⚠ Limpiar inventario',
        'Hay ' + n + ' filas: esto no parece una prueba.\n\nSe borrarán TODAS y sus fotos irán a la papelera de Drive.\nPara continuar escribe BORRAR:',
        ui.ButtonSet.OK_CANCEL);
      if (r.getSelectedButton() !== ui.Button.OK || r.getResponseText().trim().toUpperCase() !== 'BORRAR') {
        ui.alert('Cancelado. No se ha borrado nada.');
        return;
      }
    } else {
      var ok = ui.alert('Limpiar inventario',
        'Se borrarán ' + n + ' filas y sus fotos irán a la papelera de Drive. ¿Continuar?',
        ui.ButtonSet.YES_NO);
      if (ok !== ui.Button.YES) return;
    }
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) { notify_(ui, ss, 'La hoja está ocupada (alguien está guardando). Inténtalo en unos segundos.'); return; }
  var fotos;
  try {
    var now = lastDataRow_(sheet) - 1;
    if (now > n) {
      notify_(ui, ss, 'Han entrado ' + (now - n) + ' filas nuevas mientras confirmabas. No se ha borrado nada; vuelve a intentarlo.');
      return;
    }
    n = now;
    if (n <= 0) { notify_(ui, ss, 'La hoja ya está vacía.'); return; }
    fotos = sheet.getRange(2, columnIndex('foto_url') + 1, n, 1).getValues();
    sheet.getRange(2, 1, n, COLUMNS.length).clearContent();   // conserva formatos y desplegables
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  var trashed = 0;
  fotos.forEach(function (f) { if (trashPhoto_(f[0])) trashed++; });
  var msg = 'Borradas ' + n + ' filas' + (trashed ? ' y ' + trashed + ' fotos a la papelera' : '') + '.';
  console.log(msg);
  ss.toast(msg, 'Inventario', 6);
}

function notify_(ui, ss, msg) {
  console.log(msg);
  if (ui) ui.alert(msg); else ss.toast(msg, 'Inventario', 6);
}

/* ================================================================== */
/* Funciones para ejecutar a mano desde el editor                      */
/* ================================================================== */

/**
 * Ejecútala una vez desde el editor: pide los permisos, crea la hoja y la carpeta
 * de fotos y comprueba la configuración. No muestra el token.
 */
function setup() {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('TOKEN');
  console.log('TOKEN: ' + (token && token.length >= 32 ? 'configurado (' + token.length + ' caracteres)' : 'FALTA o es demasiado corto (mínimo 32)'));
  console.log('GEMINI_API_KEY: ' + (props.getProperty('GEMINI_API_KEY') ? 'configurada' : 'no configurada (el nivel Gemini dará error)'));
  console.log('GOOGLE_BOOKS_API_KEY: ' + (props.getProperty('GOOGLE_BOOKS_API_KEY') ? 'configurada' : 'no configurada (riesgo de 429 desde Apps Script)'));
  console.log('GEMINI_MODEL: ' + prop_(props, 'GEMINI_MODEL'));
  console.log('CASCADE: ' + parseCascade(prop_(props, 'CASCADE')).join(' → '));
  var sheet = getSheet_();
  console.log('Hoja: "' + sheet.getName() + '" lista. URL: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl());
  if (prop_(props, 'SAVE_PHOTOS') === 'true') {
    var folderId = photosFolderId_(props);
    console.log('Carpeta de fotos: https://drive.google.com/drive/folders/' + folderId + ' (compártela con los ayudantes).');
  }
}

/** Prueba rápida de las APIs externas sin pasar por la web. */
function selfTest() {
  var props = PropertiesService.getScriptProperties();
  var c = lookupIsbnCandidate_('9788437604947', 'isbn', props);
  console.log('Google Books/Open Library (9788437604947): ' + (c ? c.titulo + ' — ' + c.autores : 'no encontrado'));
  if (props.getProperty('GEMINI_API_KEY')) {
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(prop_(props, 'GEMINI_MODEL'));
    var res = UrlFetchApp.fetch(url, { headers: { 'x-goog-api-key': props.getProperty('GEMINI_API_KEY') }, muteHttpExceptions: true });
    console.log('Gemini modelo ' + prop_(props, 'GEMINI_MODEL') + ': HTTP ' + res.getResponseCode() + (res.getResponseCode() === 200 ? ' (existe)' : ' (revisa GEMINI_MODEL)'));
  }
}
