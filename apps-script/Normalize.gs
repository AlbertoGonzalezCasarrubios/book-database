/**
 * Normalize.gs — esquema de datos y normalización (funciones PURAS).
 *
 * Este archivo es el ÚNICO lugar donde se define el esquema de la hoja y
 * cómo se limpia cada campo. No usa ningún servicio de Apps Script
 * (SpreadsheetApp, UrlFetchApp, ...), así que se puede cargar y probar en
 * Node (ver tests/normalize.test.js, que lo carga con `vm`).
 *
 * En Apps Script todos los .gs comparten ámbito global: Code.gs usa
 * directamente estas funciones y constantes.
 */

/* ------------------------------------------------------------------ */
/* Esquema                                                             */
/* ------------------------------------------------------------------ */

/** Columnas de la hoja, en orden. `key` es el nombre interno; `header` la cabecera visible. */
var COLUMNS = [
  { key: 'id', header: 'ID' },
  { key: 'fecha_hora', header: 'fecha_hora' },
  { key: 'anadido_por', header: 'añadido_por' },
  { key: 'caja', header: 'caja' },
  { key: 'tipo', header: 'tipo' },
  { key: 'isbn13', header: 'isbn13' },
  { key: 'titulo', header: 'título' },
  { key: 'autores', header: 'autores' },
  { key: 'editorial', header: 'editorial' },
  { key: 'anio', header: 'año' },
  { key: 'idioma', header: 'idioma' },
  { key: 'edicion', header: 'edición' },
  { key: 'origen', header: 'origen' },
  { key: 'fiabilidad', header: 'fiabilidad' },
  { key: 'foto_url', header: 'foto_url' },
  { key: 'estado', header: 'estado' },
  { key: 'destino', header: 'destino' },
  { key: 'valor_min', header: 'valor_min' },
  { key: 'valor_max', header: 'valor_max' },
  { key: 'notas', header: 'notas' }
];

/** Valores permitidos de los campos con lista cerrada ('' = vacío, siempre permitido). */
var ENUMS = {
  tipo: ['libro', 'objeto'],
  origen: ['isbn', 'ocr', 'gemini', 'manual'],
  estado: ['nuevo', 'muy bueno', 'bueno', 'aceptable', 'malo'],
  destino: ['vender', 'quedarse', 'donar']
};

/** Campos que solo tienen sentido en libros (se vacían si tipo = objeto). */
var BOOK_ONLY_FIELDS = ['isbn13', 'autores', 'editorial', 'anio', 'idioma', 'edicion'];

var MAX_LEN = { titulo: 500, autores: 500, editorial: 200, edicion: 100, notas: 2000, caja: 30, usuario: 40 };

/** Devuelve el índice (0-based) de una columna por su clave interna. */
function columnIndex(key) {
  for (var i = 0; i < COLUMNS.length; i++) if (COLUMNS[i].key === key) return i;
  throw new Error('Columna desconocida: ' + key);
}

function headers() {
  return COLUMNS.map(function (c) { return c.header; });
}

/* ------------------------------------------------------------------ */
/* Utilidades de texto                                                 */
/* ------------------------------------------------------------------ */

/** Valores que significan "no sé" y nunca deben acabar en la hoja como texto. */
var EMPTY_MARKERS = /^(null|undefined|none|n\/a|n\.a\.|na|-|—|desconocido|unknown|sin datos|no visible|\?+)$/i;

/** Texto limpio o ''. Nunca devuelve texto inventado: lo desconocido es cadena vacía. */
function normalizeText(value, maxLen) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    else return '';
  }
  var s = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (EMPTY_MARKERS.test(s)) return '';
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

/** Texto multilínea (notas): conserva saltos de línea, limpia el resto. */
function normalizeMultiline(value, maxLen) {
  if (typeof value !== 'string') return normalizeText(value, maxLen);
  var s = value.replace(/\r\n?/g, '\n').split('\n').map(function (l) {
    return l.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[ \t]+/g, ' ').trim();
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (EMPTY_MARKERS.test(s)) return '';
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s;
}

/** Minúsculas sin tildes ni signos, para comparar. */
function foldText(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ */
/* ISBN                                                                */
/* ------------------------------------------------------------------ */

/** Quita guiones, espacios y cualquier cosa que no sea dígito o X. */
function cleanIsbn(value) {
  if (value === null || value === undefined) return '';
  return String(value).toUpperCase().replace(/^\s*ISBN(-1[03])?:?/, '').replace(/[^0-9X]/g, '');
}

function isValidIsbn10(s) {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  var sum = 0;
  for (var i = 0; i < 10; i++) {
    var d = s.charAt(i) === 'X' ? 10 : Number(s.charAt(i));
    sum += d * (10 - i);
  }
  return sum % 11 === 0;
}

function isbn13CheckDigit(first12) {
  var sum = 0;
  for (var i = 0; i < 12; i++) sum += Number(first12.charAt(i)) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

function isValidIsbn13(s) {
  if (!/^97[89]\d{10}$/.test(s)) return false;
  return isbn13CheckDigit(s.slice(0, 12)) === s.charAt(12);
}

/** ISBN-10 válido → ISBN-13 (prefijo 978). Devuelve '' si no es válido. */
function isbn10to13(s) {
  s = cleanIsbn(s);
  if (!isValidIsbn10(s)) return '';
  var first12 = '978' + s.slice(0, 9);
  return first12 + isbn13CheckDigit(first12);
}

/**
 * Normaliza cualquier ISBN (10 o 13, con guiones o espacios) a ISBN-13.
 * Devuelve '' si no es un ISBN válido (dígito de control incorrecto, longitud, prefijo).
 */
function normalizeIsbn(value) {
  var s = cleanIsbn(value);
  if (s.length === 13) return isValidIsbn13(s) ? s : '';
  if (s.length === 10) return isbn10to13(s);
  return '';
}

/**
 * Busca ISBN válidos dentro de un texto (p. ej. el OCR de la página de créditos).
 * Devuelve una lista de ISBN-13 sin repetir, en orden de aparición.
 */
function findIsbnsInText(text) {
  if (!text) return [];
  var src = String(text).replace(/[‐‑‒–—−]/g, '-');
  var re = /(?:97[89][\s\-.]?)?(?:\d[\s\-.]?){8}\d[\s\-.]?[\dXx](?![\dXx])/g;
  var found = [];
  var m;
  while ((m = re.exec(src)) !== null) {
    var raw = m[0];
    var digits = raw.replace(/[^0-9Xx]/g, '').toUpperCase();
    var isbn = '';
    if (digits.length === 13) isbn = isValidIsbn13(digits) ? digits : '';
    else if (digits.length === 10) isbn = isbn10to13(digits);
    else if (digits.length > 10) {
      // Puede haber capturado dígitos de más por delante: probar el sufijo de 10.
      isbn = isbn10to13(digits.slice(-10));
    }
    if (isbn && found.indexOf(isbn) === -1) found.push(isbn);
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Autores, título, año, idioma                                        */
/* ------------------------------------------------------------------ */

/**
 * Autores en ORDEN NATURAL tal como llegan de la fuente ("Gabriel García Márquez"),
 * separados por "; " y sin duplicados (comparando sin tildes ni mayúsculas).
 * Acepta un array (de cadenas u objetos {name}) o una cadena separada por ";".
 */
function normalizeAuthors(value) {
  var list = [];
  if (Array.isArray(value)) {
    value.forEach(function (a) {
      if (a && typeof a === 'object' && a.name) a = a.name;
      if (typeof a === 'string') list = list.concat(a.split(/\s*;\s*|\n/));
    });
  } else if (typeof value === 'string') {
    list = value.split(/\s*;\s*|\n/);
  }
  var seen = {};
  var out = [];
  list.forEach(function (a) {
    var s = normalizeText(a, 150).replace(/^[\s,;:]+|[\s,;:]+$/g, '').trim();
    if (!s) return;
    var key = foldText(s).replace(/\s+/g, '');
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(s);
  });
  return out.join('; ').slice(0, MAX_LEN.autores);
}

/**
 * Título: recorta espacios y puntuación sobrante al principio y al final.
 * No cambia mayúsculas/minúsculas.
 */
function normalizeTitle(value) {
  var s = normalizeText(value, MAX_LEN.titulo);
  if (!s) return '';
  // Comillas que envuelven todo el título.
  var m = s.match(/^["“«'‘](.*)["”»'’]$/);
  if (m) s = m[1].trim();
  s = s.replace(/^[\s,;:.\/\\\-–—_·•*]+/, '');
  s = s.replace(/[\s,;:\/\\\-–—_·•*]+$/, '');
  // Un único punto final sobra; los puntos suspensivos se conservan.
  if (/[^.]\.$/.test(s)) s = s.slice(0, -1).trim();
  s = s.replace(/[\s,;:\/\\\-–—_]+$/, '');
  return s;
}

/**
 * Año: entero de 4 cifras plausible (1450..año actual + 1) o ''.
 * Acepta "1985", 1985, "1985-03-02", "c1985", "[¿1985?]", "Madrid, 1985".
 */
function normalizeYear(value, nowYear) {
  if (value === null || value === undefined || value === '') return '';
  var max = (nowYear || new Date().getFullYear()) + 1;
  var s = String(value);
  var re = /(?:^|[^\d])(1[4-9]\d\d|20\d\d)(?!\d)/g;
  var m;
  while ((m = re.exec(s)) !== null) {
    var y = Number(m[1]);
    if (y >= 1450 && y <= max) return y;
  }
  return '';
}

var LANGUAGE_MAP = {
  es: 'es', spa: 'es', 'español': 'es', espanol: 'es', castellano: 'es', spanish: 'es',
  en: 'en', eng: 'en', 'inglés': 'en', ingles: 'en', english: 'en',
  fr: 'fr', fre: 'fr', fra: 'fr', 'francés': 'fr', frances: 'fr', french: 'fr',
  de: 'de', ger: 'de', deu: 'de', 'alemán': 'de', aleman: 'de', german: 'de',
  it: 'it', ita: 'it', italiano: 'it', italian: 'it',
  pt: 'pt', por: 'pt', 'portugués': 'pt', portugues: 'pt', portuguese: 'pt',
  ca: 'ca', cat: 'ca', 'catalán': 'ca', catalan: 'ca', 'català': 'ca',
  gl: 'gl', glg: 'gl', gal: 'gl', gallego: 'gl', galego: 'gl',
  eu: 'eu', eus: 'eu', baq: 'eu', euskera: 'eu', vasco: 'eu',
  la: 'la', lat: 'la', 'latín': 'la', latin: 'la'
};

/** Idioma como código ISO 639-1 de 2 letras ("es") o ''. */
function normalizeLanguage(value) {
  var s = normalizeText(value).toLowerCase();
  if (!s) return '';
  s = s.split(/[-_]/)[0];
  if (LANGUAGE_MAP[s]) return LANGUAGE_MAP[s];
  return /^[a-z]{2}$/.test(s) ? s : '';
}

/** Número entre 0 y 1 con 2 decimales, o ''. */
function normalizeReliability(value) {
  if (value === null || value === undefined || value === '') return '';
  var n = Number(value);
  if (!isFinite(n)) return '';
  n = Math.max(0, Math.min(1, n));
  return Math.round(n * 100) / 100;
}

/** Importe >= 0 (acepta "12,50") o ''. */
function normalizeMoney(value) {
  if (value === null || value === undefined || value === '') return '';
  var n = typeof value === 'number' ? value : Number(String(value).replace(/[€\s]/g, '').replace(',', '.'));
  if (!isFinite(n) || n < 0) return '';
  return Math.round(n * 100) / 100;
}

/** Valor de una lista cerrada (sin distinguir tildes/mayúsculas) o ''. */
function normalizeEnum(value, allowed) {
  var f = foldText(value);
  if (!f) return '';
  for (var i = 0; i < allowed.length; i++) if (foldText(allowed[i]) === f) return allowed[i];
  return '';
}

/** Caja activa: texto corto en mayúsculas ("c-014" → "C-014"). */
function normalizeBox(value) {
  return normalizeText(value, MAX_LEN.caja).toUpperCase();
}

function normalizeUser(value) {
  return normalizeText(value, MAX_LEN.usuario);
}

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/* ------------------------------------------------------------------ */
/* Candidato (formato común a todos los niveles de la cascada)        */
/* ------------------------------------------------------------------ */

/**
 * Normaliza un candidato venga de donde venga (ISBN, OCR, Gemini, manual o cliente).
 * Devuelve SIEMPRE todos los campos; los desconocidos como ''.
 */
function normalizeCandidate(c) {
  c = c || {};
  var tipo = normalizeEnum(c.tipo, ENUMS.tipo) || 'libro';
  var out = {
    tipo: tipo,
    isbn13: normalizeIsbn(c.isbn13 || c.isbn),
    titulo: normalizeTitle(c.titulo),
    autores: normalizeAuthors(c.autores),
    editorial: normalizeText(c.editorial, MAX_LEN.editorial).replace(/[\s,;:]+$/, ''),
    anio: normalizeYear(c.anio),
    idioma: normalizeLanguage(c.idioma),
    edicion: normalizeText(c.edicion, MAX_LEN.edicion),
    origen: normalizeEnum(c.origen, ENUMS.origen) || 'manual',
    fiabilidad: normalizeReliability(c.fiabilidad),
    estado: normalizeEnum(c.estado, ENUMS.estado),
    destino: normalizeEnum(c.destino, ENUMS.destino),
    valor_min: normalizeMoney(c.valor_min),
    valor_max: normalizeMoney(c.valor_max),
    notas: normalizeMultiline(c.notas, MAX_LEN.notas)
  };
  if (tipo === 'objeto') {
    BOOK_ONLY_FIELDS.forEach(function (k) { out[k] = ''; });
  }
  if (out.valor_min !== '' && out.valor_max !== '' && out.valor_min > out.valor_max) {
    var t = out.valor_min; out.valor_min = out.valor_max; out.valor_max = t;
  }
  return out;
}

/** Rellena los campos vacíos de `primary` con los de `secondary`. */
function mergeCandidates(primary, secondary) {
  var out = {};
  var k;
  for (k in primary) out[k] = primary[k];
  if (!secondary) return out;
  for (k in secondary) {
    if ((out[k] === '' || out[k] === undefined || out[k] === null) && secondary[k] !== '' && secondary[k] !== undefined) {
      out[k] = secondary[k];
    }
  }
  return out;
}

/** Evita que un texto se interprete como fórmula en Sheets (=, +, -, @). */
function sheetSafe(value) {
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(value)) return "'" + value;
  return value;
}

/** Candidato normalizado + metadatos → fila en el orden de COLUMNS. */
function candidateToRow(candidate, meta) {
  var c = normalizeCandidate(candidate);
  var values = {
    id: meta.id,
    fecha_hora: meta.fecha,
    anadido_por: normalizeUser(meta.user),
    caja: normalizeBox(meta.box),
    foto_url: meta.fotoUrl || ''
  };
  return COLUMNS.map(function (col) {
    var v = values.hasOwnProperty(col.key) ? values[col.key] : c[col.key];
    return sheetSafe(v === undefined || v === null ? '' : v);
  });
}

/** Fila → objeto con claves internas. */
function rowToObject(row) {
  var o = {};
  COLUMNS.forEach(function (col, i) { o[col.key] = row[i] === undefined ? '' : row[i]; });
  return o;
}

/* ------------------------------------------------------------------ */
/* Adaptadores de fuentes externas → candidato                         */
/* ------------------------------------------------------------------ */

/** Un `item` de Google Books (volumes) → candidato. */
function fromGoogleBooksVolume(item, origen) {
  var v = (item && item.volumeInfo) || {};
  var isbn = '';
  (v.industryIdentifiers || []).forEach(function (id) {
    if (!isbn && id && id.type === 'ISBN_13') isbn = normalizeIsbn(id.identifier);
  });
  (v.industryIdentifiers || []).forEach(function (id) {
    if (!isbn && id && id.type === 'ISBN_10') isbn = normalizeIsbn(id.identifier);
  });
  var title = v.title || '';
  if (title && v.subtitle) title = title + ': ' + v.subtitle;
  return normalizeCandidate({
    tipo: 'libro',
    isbn13: isbn,
    titulo: title,
    autores: v.authors || [],
    editorial: v.publisher || '',
    anio: v.publishedDate || '',
    idioma: v.language || '',
    origen: origen || 'isbn',
    fiabilidad: 1
  });
}

/** Respuesta de Open Library `api/books?jscmd=data` para un ISBN → candidato. */
function fromOpenLibraryData(data, isbn, origen) {
  if (!data) return null;
  var title = data.title || '';
  if (title && data.subtitle) title = title + ': ' + data.subtitle;
  return normalizeCandidate({
    tipo: 'libro',
    isbn13: isbn,
    titulo: title,
    autores: (data.authors || []).map(function (a) { return a && a.name; }),
    editorial: ((data.publishers || [])[0] || {}).name || '',
    anio: data.publish_date || '',
    origen: origen || 'isbn',
    fiabilidad: 1
  });
}

/**
 * Respuesta estructurada de Gemini → candidato. Si el ISBN no supera el dígito
 * de control, se descarta (Gemini no debe inventarlo).
 */
function fromGeminiResult(r) {
  r = r || {};
  var leg = normalizeReliability(r.legibilidad);
  return normalizeCandidate({
    tipo: r.tipo === 'objeto' ? 'objeto' : 'libro',
    isbn13: normalizeIsbn(r.isbn),
    titulo: r.titulo,
    autores: r.autores || [],
    editorial: r.editorial,
    anio: r.anio,
    idioma: r.idioma,
    edicion: r.edicion,
    origen: 'gemini',
    fiabilidad: leg === '' ? 0.5 : leg,
    notas: r.notas
  });
}

/* ------------------------------------------------------------------ */
/* OCR: construir búsquedas y puntuar candidatos                       */
/* ------------------------------------------------------------------ */

var STOPWORDS = (
  'de del la las el los lo un una unos unas y e o u a al en con por para sin sobre ' +
  'the of and an to in on for by with le les des du et der die das und von il di da ' +
  'que su sus se es'
).split(' ');

/** Palabras significativas (sin tildes, minúsculas, sin palabras vacías). */
function significantTokens(text) {
  return foldText(text).split(' ').filter(function (w) {
    return w.length >= 2 && STOPWORDS.indexOf(w) === -1 && !/^\d+$/.test(w);
  });
}

var OCR_NOISE_LINE = /(editorial|ediciones|edici[oó]n|\bed\.|impres|imprenta|printed|copyright|©|isbn|dep[oó]sito legal|\bd\.\s?l\.|traducci[oó]n|traducido|traductor|pr[oó]logo|ilustraci|colecci[oó]n|\btomo\b|volumen|reservados|madrid|barcelona|buenos aires|m[eé]xico|valencia|sevilla|\bs\.\s?a\.|\bs\.\s?l\.|www\.|http)/i;

/**
 * A partir del texto OCR de una portadilla, construye hasta 2 consultas
 * para Google Books: una general (q) y otra por título (intitle).
 */
function buildOcrQueries(text) {
  var lines = String(text || '').split(/\r?\n/).map(function (l) { return normalizeText(l); }).filter(function (l) {
    if (l.length < 2) return false;
    var letters = (l.match(/[A-Za-zÀ-ÿ]/g) || []).length;
    if (letters < 2 || letters / l.length < 0.5) return false;
    return !OCR_NOISE_LINE.test(l);
  });
  var head = lines.slice(0, 6);
  var queries = [];
  var words = [];
  head.forEach(function (l) {
    significantTokens(l).forEach(function (w) { if (words.length < 10 && words.indexOf(w) === -1) words.push(w); });
  });
  if (words.length) queries.push(words.join(' '));
  var longest = head.slice(0, 4).sort(function (a, b) { return significantTokens(b).length - significantTokens(a).length; })[0];
  if (longest && significantTokens(longest).length >= 1) {
    var t = 'intitle:' + significantTokens(longest).slice(0, 6).join(' ');
    if (queries.indexOf(t) === -1) queries.push(t);
  }
  return queries;
}

/**
 * Puntuación 0..1 de cuánto encaja un candidato con el texto OCR:
 * 75 % proporción de palabras del título presentes, 25 % de los autores.
 */
function scoreCandidateAgainstText(candidate, text) {
  var textTokens = {};
  significantTokens(text).forEach(function (w) { textTokens[w] = true; });
  function coverage(s) {
    var toks = significantTokens(s);
    if (!toks.length) return 0;
    var hit = toks.filter(function (w) { return textTokens[w]; }).length;
    return hit / toks.length;
  }
  var titleCov = coverage(candidate.titulo);
  var authorCov = candidate.autores ? coverage(candidate.autores) : 0;
  var score = 0.75 * titleCov + 0.25 * authorCov;
  if (significantTokens(candidate.titulo).length <= 1) score *= 0.8;
  return Math.round(score * 100) / 100;
}

/** Ordena candidatos por similitud con el texto, sin duplicados, y devuelve los `max` mejores. */
function rankCandidates(candidates, text, max) {
  var seen = {};
  var scored = [];
  (candidates || []).forEach(function (c) {
    var key = c.isbn13 || foldText(c.titulo + '|' + c.autores);
    if (!key || seen[key]) return;
    seen[key] = true;
    var copy = mergeCandidates(c, {});
    copy.fiabilidad = scoreCandidateAgainstText(c, text);
    scored.push(copy);
  });
  scored.sort(function (a, b) { return b.fiabilidad - a.fiabilidad; });
  return scored.slice(0, max || 3);
}

/* ------------------------------------------------------------------ */
/* Cascada configurable                                                */
/* ------------------------------------------------------------------ */

/** "ocr,gemini" → ['ocr','gemini']; valores desconocidos se ignoran; por defecto ocr→gemini. */
function parseCascade(value) {
  var steps = String(value || '').toLowerCase().split(/[\s,;>]+/).filter(function (s) {
    return s === 'ocr' || s === 'gemini';
  });
  var out = [];
  steps.forEach(function (s) { if (out.indexOf(s) === -1) out.push(s); });
  return out.length ? out : ['ocr', 'gemini'];
}

/** Comparación de cadenas en tiempo constante (para el token). */
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  var diff = a.length ^ b.length;
  var len = Math.max(a.length, b.length);
  for (var i = 0; i < len; i++) diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  return diff === 0 && a.length > 0;
}
