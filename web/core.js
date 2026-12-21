/*
 * core.js — funciones puras del cliente (sin DOM), probadas en tests/normalize.test.js.
 *
 * La validación de ISBN es una COPIA de la de apps-script/Normalize.gs: el cliente la
 * necesita para aceptar o no una lectura del escáner. Los tests ejecutan los mismos
 * casos contra las dos copias para que no se desincronicen. El servidor vuelve a
 * normalizar todo: el cliente nunca es la fuente de verdad.
 */
(function (root) {
  'use strict';

  function cleanIsbn(value) {
    if (value === null || value === undefined) return '';
    return String(value).toUpperCase().replace(/^\s*ISBN(-1[03])?:?/, '').replace(/[^0-9X]/g, '');
  }

  function isValidIsbn10(s) {
    if (!/^\d{9}[\dX]$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : Number(s[i])) * (10 - i);
    return sum % 11 === 0;
  }

  function isbn13CheckDigit(first12) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
    return String((10 - (sum % 10)) % 10);
  }

  function isValidIsbn13(s) {
    return /^97[89]\d{10}$/.test(s) && isbn13CheckDigit(s.slice(0, 12)) === s[12];
  }

  function isbn10to13(s) {
    s = cleanIsbn(s);
    if (!isValidIsbn10(s)) return '';
    const first12 = '978' + s.slice(0, 9);
    return first12 + isbn13CheckDigit(first12);
  }

  /** ISBN-10/13 con o sin guiones → ISBN-13, o '' si no es válido. */
  function normalizeIsbn(value) {
    const s = cleanIsbn(value);
    if (s.length === 13) return isValidIsbn13(s) ? s : '';
    if (s.length === 10) return isbn10to13(s);
    return '';
  }

  /**
   * ¿Es la lectura de un código de barras EAN-13 un ISBN? Solo acepta 13 dígitos
   * con prefijo 978/979 y dígito de control correcto (descarta EAN de revistas 977,
   * códigos de tienda, etc.).
   */
  function isbnFromBarcode(text) {
    const s = String(text || '').replace(/\s/g, '');
    return /^\d{13}$/.test(s) && isValidIsbn13(s) ? s : '';
  }

  const SCRIPT_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[^/?#]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/;

  /** Solo se aceptan URL de aplicaciones web de Apps Script (evita mandar el token a otro sitio). */
  function isAllowedScriptUrl(url) {
    return typeof url === 'string' && SCRIPT_URL_RE.test(url);
  }

  /**
   * Lee la configuración de un fragmento "#u=<url codificada>&t=<token>" o de un
   * enlace completo que lo contenga. Devuelve {url, token} o null.
   */
  function parseConfig(input) {
    if (!input) return null;
    const str = String(input).trim();
    const hashAt = str.indexOf('#');
    const frag = hashAt >= 0 ? str.slice(hashAt + 1) : str;
    let params;
    try { params = new URLSearchParams(frag); } catch (e) { return null; }
    const url = params.get('u');
    const token = params.get('t');
    if (!url || !token) return null;
    if (!isAllowedScriptUrl(url)) return null;
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) return null;
    return { url, token };
  }

  /** Clave de fecha local "AAAA-MM-DD" (para el contador de hoy). */
  function localDateKey(d) {
    d = d || new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /** Espera antes del reintento n (0, 1, 2...): 5 s, 15 s, 30 s, 60 s, 120 s máx. */
  function backoffMs(attempt) {
    const steps = [5000, 15000, 30000, 60000, 120000];
    return steps[Math.min(attempt, steps.length - 1)];
  }

  const api = {
    cleanIsbn, isValidIsbn10, isValidIsbn13, isbn10to13, normalizeIsbn, isbnFromBarcode,
    isAllowedScriptUrl, parseConfig, localDateKey, backoffMs
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Core = api;
})(typeof self !== 'undefined' ? self : this);
