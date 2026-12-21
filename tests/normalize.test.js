/*
 * Pruebas unitarias de la normalización. Sin dependencias: `node tests/normalize.test.js`.
 *
 * - apps-script/Normalize.gs se carga con `vm` (en Apps Script es código global).
 * - web/core.js es la copia de la validación de ISBN que usa el cliente; los casos de
 *   ISBN se ejecutan contra LAS DOS copias para que no se desincronicen.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const gs = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(root, 'apps-script/Normalize.gs'), 'utf8'), gs, { filename: 'Normalize.gs' });
const core = require(path.join(root, 'web/core.js'));

/* ------------------------------------------------------------------ */
/* ISBN (servidor y cliente)                                           */
/* ------------------------------------------------------------------ */

const ISBN_CASES = [
  // [entrada, ISBN-13 esperado ('' = inválido), descripción]
  ['9780306406157', '9780306406157', 'ISBN-13 válido'],
  ['978-0-306-40615-7', '9780306406157', 'ISBN-13 con guiones'],
  ['978 84 376 0494 7', '9788437604947', 'ISBN-13 con espacios'],
  ['ISBN 978-84-376-0494-7', '9788437604947', 'con prefijo "ISBN"'],
  ['979-10-90636-07-1', '9791090636071', 'ISBN-13 con prefijo 979'],
  ['0306406152', '9780306406157', 'ISBN-10 → ISBN-13'],
  ['0-306-40615-2', '9780306406157', 'ISBN-10 con guiones'],
  ['080442957X', '9780804429573', 'ISBN-10 con X final'],
  ['0-8044-2957-x', '9780804429573', 'ISBN-10 con x minúscula'],
  ['9780306406158', '', 'ISBN-13 con dígito de control incorrecto'],
  ['0306406153', '', 'ISBN-10 con dígito de control incorrecto'],
  ['9770306406157', '', 'EAN-13 de revista (977), no es ISBN'],
  ['12345', '', 'demasiado corto'],
  ['97803064061577', '', 'demasiado largo'],
  ['', '', 'vacío'],
  [null, '', 'null'],
  [undefined, '', 'undefined'],
  ['abcdefghij', '', 'letras']
];

for (const [name, impl] of [['servidor (Normalize.gs)', gs], ['cliente (core.js)', core]]) {
  test(`normalizeIsbn — ${name}`, () => {
    for (const [input, expected, desc] of ISBN_CASES) {
      assert.equal(impl.normalizeIsbn(input), expected, `${desc}: ${input}`);
    }
  });
  test(`isValidIsbn10 / isValidIsbn13 / isbn10to13 — ${name}`, () => {
    assert.equal(impl.isValidIsbn10('0306406152'), true);
    assert.equal(impl.isValidIsbn10('080442957X'), true);
    assert.equal(impl.isValidIsbn10('0306406153'), false);
    assert.equal(impl.isValidIsbn10('03064061X2'), false, 'X solo puede ir al final');
    assert.equal(impl.isValidIsbn13('9788437604947'), true);
    assert.equal(impl.isValidIsbn13('9788437604948'), false);
    assert.equal(impl.isbn10to13('84-376-0494-X'), '9788437604947');
    assert.equal(impl.isbn10to13('8437604940'), '', 'ISBN-10 inválido');
  });
}

test('isbnFromBarcode (cliente): solo EAN-13 978/979 válidos', () => {
  assert.equal(core.isbnFromBarcode('9788437604947'), '9788437604947');
  assert.equal(core.isbnFromBarcode('9770306406157'), '');
  assert.equal(core.isbnFromBarcode('8412345678905'), '');
  assert.equal(core.isbnFromBarcode('0306406152'), '', 'un código de barras nunca es ISBN-10');
  assert.equal(core.isbnFromBarcode('9788437604948'), '');
});

test('findIsbnsInText: ISBN dentro del texto OCR de la página de créditos', () => {
  const text = [
    'Primera edición: 1984',
    '© Herederos de Gabriel García Márquez',
    'ISBN: 84-376-0494-X',
    'Depósito legal: M. 1.234-1984',
    'ISBN 978-0-306-40615-7 (obra completa)',
    'Tel. 91 123 45 67'
  ].join('\n');
  assert.deepEqual(Array.from(gs.findIsbnsInText(text)), ['9788437604947', '9780306406157']);
  assert.deepEqual(Array.from(gs.findIsbnsInText('ISBN 84-376-0494-8')), [], 'dígito de control incorrecto');
  assert.deepEqual(Array.from(gs.findIsbnsInText('')), []);
  assert.deepEqual(Array.from(gs.findIsbnsInText('I.S.B.N. 0-8044-2957-X.')), ['9780804429573']);
});

/* ------------------------------------------------------------------ */
/* Autores                                                             */
/* ------------------------------------------------------------------ */

test('normalizeAuthors: orden natural, separados por "; ", sin duplicados', () => {
  assert.equal(gs.normalizeAuthors(['Gabriel García Márquez']), 'Gabriel García Márquez', 'no se invierte el orden');
  assert.equal(gs.normalizeAuthors(['Miguel de Unamuno', 'Ramón del Valle-Inclán']), 'Miguel de Unamuno; Ramón del Valle-Inclán');
  assert.equal(gs.normalizeAuthors(['Julio Cortázar', 'JULIO CORTAZAR', ' Julio  Cortázar ']), 'Julio Cortázar', 'duplicados sin tildes ni mayúsculas');
  assert.equal(gs.normalizeAuthors('Ana María Matute; Carmen Laforet;'), 'Ana María Matute; Carmen Laforet');
  assert.equal(gs.normalizeAuthors([{ name: 'Benito Pérez Galdós' }, { name: 'Benito Pérez Galdós' }]), 'Benito Pérez Galdós', 'formato Open Library');
  assert.equal(gs.normalizeAuthors(['J. R. R. Tolkien']), 'J. R. R. Tolkien', 'conserva iniciales con punto');
  assert.equal(gs.normalizeAuthors(['García Márquez, Gabriel']), 'García Márquez, Gabriel', 'si la fuente trae "Apellido, Nombre" se respeta');
  assert.equal(gs.normalizeAuthors([]), '');
  assert.equal(gs.normalizeAuthors(null), '');
  assert.equal(gs.normalizeAuthors(['null', 'desconocido', '']), '', 'marcadores de vacío');
});

/* ------------------------------------------------------------------ */
/* Año                                                                 */
/* ------------------------------------------------------------------ */

test('normalizeYear: entero de 4 cifras o vacío', () => {
  assert.equal(gs.normalizeYear('1985'), 1985);
  assert.equal(gs.normalizeYear(1985), 1985);
  assert.equal(gs.normalizeYear('1985-03-02'), 1985);
  assert.equal(gs.normalizeYear('c1985'), 1985);
  assert.equal(gs.normalizeYear('[¿1985?]'), 1985);
  assert.equal(gs.normalizeYear('Madrid, 1967'), 1967);
  assert.equal(gs.normalizeYear('2031', 2026), '', 'futuro');
  assert.equal(gs.normalizeYear('2027', 2026), 2027, 'año siguiente permitido (novedades)');
  assert.equal(gs.normalizeYear('1200'), '', 'anterior a la imprenta');
  assert.equal(gs.normalizeYear('85'), '', 'dos cifras');
  assert.equal(gs.normalizeYear('19850'), '', 'cinco cifras');
  assert.equal(gs.normalizeYear(''), '');
  assert.equal(gs.normalizeYear(null), '');
  assert.equal(gs.normalizeYear('s.f.'), '', 'sin fecha');
});

/* ------------------------------------------------------------------ */
/* Título y otros campos                                               */
/* ------------------------------------------------------------------ */

test('normalizeTitle: recorta espacios y puntuación final, no toca mayúsculas', () => {
  assert.equal(gs.normalizeTitle('  Cien años de soledad.  '), 'Cien años de soledad');
  assert.equal(gs.normalizeTitle('CIEN AÑOS DE SOLEDAD /'), 'CIEN AÑOS DE SOLEDAD', 'no cambia mayúsculas');
  assert.equal(gs.normalizeTitle('El Quijote :'), 'El Quijote');
  assert.equal(gs.normalizeTitle('Rayuela ,;'), 'Rayuela');
  assert.equal(gs.normalizeTitle('¿Quién teme a Virginia Woolf?'), '¿Quién teme a Virginia Woolf?', 'conserva interrogación');
  assert.equal(gs.normalizeTitle('Y entonces...'), 'Y entonces...', 'conserva puntos suspensivos');
  assert.equal(gs.normalizeTitle('«La colmena»'), 'La colmena', 'quita comillas envolventes');
  assert.equal(gs.normalizeTitle('Niebla   (nivola)'), 'Niebla (nivola)');
  assert.equal(gs.normalizeTitle(null), '');
  assert.equal(gs.normalizeTitle('null'), '');
});

test('normalizeLanguage, normalizeReliability, normalizeMoney, normalizeBox', () => {
  assert.equal(gs.normalizeLanguage('spa'), 'es');
  assert.equal(gs.normalizeLanguage('Español'), 'es');
  assert.equal(gs.normalizeLanguage('en-GB'), 'en');
  assert.equal(gs.normalizeLanguage('xx-yy-zz'), 'xx');
  assert.equal(gs.normalizeLanguage('klingon'), '');
  assert.equal(gs.normalizeReliability(0.876), 0.88);
  assert.equal(gs.normalizeReliability(3), 1);
  assert.equal(gs.normalizeReliability('abc'), '');
  assert.equal(gs.normalizeMoney('12,50'), 12.5);
  assert.equal(gs.normalizeMoney('-3'), '');
  assert.equal(gs.normalizeBox('  c-014 '), 'C-014');
});

/* ------------------------------------------------------------------ */
/* Candidato y fila                                                    */
/* ------------------------------------------------------------------ */

test('normalizeCandidate: todos los campos; desconocidos como cadena vacía', () => {
  const c = gs.normalizeCandidate({ titulo: 'Niebla.', isbn: '84-376-0494-X', anio: 'hacia 1914', origen: 'GEMINI', fiabilidad: '0.7', inventado: 'x' });
  assert.equal(c.tipo, 'libro');
  assert.equal(c.titulo, 'Niebla');
  assert.equal(c.isbn13, '9788437604947');
  assert.equal(c.anio, 1914);
  assert.equal(c.origen, 'gemini');
  assert.equal(c.fiabilidad, 0.7);
  assert.equal(c.editorial, '');
  assert.equal(c.autores, '');
  assert.equal(c.inventado, undefined, 'no se copian campos desconocidos');
  assert.equal(gs.normalizeCandidate({}).origen, 'manual');
});

test('normalizeCandidate: objeto → solo título libre + notas', () => {
  const c = gs.normalizeCandidate({ tipo: 'objeto', titulo: 'Lámpara de latón', isbn13: '9788437604947', autores: ['X'], anio: 1950, notas: 'Funciona' });
  assert.equal(c.tipo, 'objeto');
  assert.equal(c.titulo, 'Lámpara de latón');
  for (const k of ['isbn13', 'autores', 'editorial', 'anio', 'idioma', 'edicion']) assert.equal(c[k], '', k);
  assert.equal(c.notas, 'Funciona');
});

test('normalizeCandidate: enumerados y valores', () => {
  const c = gs.normalizeCandidate({ titulo: 'T', estado: 'Muy Bueno', destino: 'VENDER', valor_min: '20', valor_max: '5' });
  assert.equal(c.estado, 'muy bueno');
  assert.equal(c.destino, 'vender');
  assert.equal(c.valor_min, 5, 'mín y máx se ordenan');
  assert.equal(c.valor_max, 20);
  assert.equal(gs.normalizeCandidate({ titulo: 'T', destino: 'tirar' }).destino, '', 'valor fuera de la lista');
});

test('candidateToRow: orden de COLUMNS y protección frente a fórmulas', () => {
  const row = gs.candidateToRow({ titulo: '=IMPORTXML("http://x")', autores: ['A B'] },
    { id: '123e4567-e89b-42d3-a456-426614174000', fecha: 'F', user: ' Ana ', box: 'c-1', fotoUrl: '' });
  assert.equal(row.length, gs.COLUMNS.length);
  const o = gs.rowToObject(row);
  assert.equal(o.id, '123e4567-e89b-42d3-a456-426614174000');
  assert.equal(o.anadido_por, 'Ana');
  assert.equal(o.caja, 'C-1');
  assert.equal(o.titulo, `'=IMPORTXML("http://x")`);
  assert.equal(o.autores, 'A B');
  assert.deepEqual(Array.from(gs.headers()).slice(0, 4), ['ID', 'fecha_hora', 'añadido_por', 'caja']);
});

/* ------------------------------------------------------------------ */
/* Adaptadores y OCR                                                   */
/* ------------------------------------------------------------------ */

test('fromGoogleBooksVolume y fromOpenLibraryData', () => {
  const gb = gs.fromGoogleBooksVolume({
    volumeInfo: {
      title: 'Cien años de soledad', authors: ['Gabriel García Márquez'], publisher: 'Cátedra',
      publishedDate: '1987-01-01', language: 'es',
      industryIdentifiers: [{ type: 'ISBN_10', identifier: '843760494X' }, { type: 'ISBN_13', identifier: '9788437604947' }]
    }
  }, 'isbn');
  assert.equal(gb.titulo, 'Cien años de soledad');
  assert.equal(gb.isbn13, '9788437604947');
  assert.equal(gb.anio, 1987);
  assert.equal(gb.idioma, 'es');
  const ol = gs.fromOpenLibraryData({ title: 'Niebla', subtitle: 'nivola', authors: [{ name: 'Miguel de Unamuno' }], publishers: [{ name: 'Espasa-Calpe' }], publish_date: '1975' }, '9780306406157');
  assert.equal(ol.titulo, 'Niebla: nivola');
  assert.equal(ol.editorial, 'Espasa-Calpe');
  assert.equal(ol.anio, 1975);
});

test('fromGeminiResult: descarta ISBN con dígito de control incorrecto y usa legibilidad', () => {
  const c = gs.fromGeminiResult({ tipo: 'libro', titulo: 'Rayuela', autores: ['Julio Cortázar'], isbn: '9788437604948', anio: null, legibilidad: 0.8, editorial: null });
  assert.equal(c.isbn13, '');
  assert.equal(c.anio, '');
  assert.equal(c.editorial, '');
  assert.equal(c.fiabilidad, 0.8);
  assert.equal(c.origen, 'gemini');
});

test('OCR: consultas y puntuación de candidatos', () => {
  const ocr = 'GABRIEL GARCÍA MÁRQUEZ\n\nCIEN AÑOS\nDE SOLEDAD\n\nEDITORIAL SUDAMERICANA\nBUENOS AIRES';
  const q = gs.buildOcrQueries(ocr);
  assert.ok(q.length >= 1);
  assert.ok(!/sudamericana|buenos/i.test(q[0]), 'descarta líneas de editorial y ciudad');
  assert.ok(/cien/.test(q.join(' ')) && /soledad/.test(q.join(' ')));
  const ranked = gs.rankCandidates([
    { titulo: 'El amor en los tiempos del cólera', autores: 'Gabriel García Márquez', isbn13: '1' },
    { titulo: 'Cien años de soledad', autores: 'Gabriel García Márquez', isbn13: '2' },
    { titulo: 'Cien años de soledad', autores: 'Gabriel García Márquez', isbn13: '2' }
  ], ocr, 3);
  assert.equal(ranked.length, 2, 'sin duplicados');
  assert.equal(ranked[0].titulo, 'Cien años de soledad');
  assert.equal(ranked[0].fiabilidad, 1);
  assert.ok(ranked[1].fiabilidad < 0.6);
});

test('parseCascade y safeEqual', () => {
  assert.deepEqual(Array.from(gs.parseCascade('gemini,ocr')), ['gemini', 'ocr']);
  assert.deepEqual(Array.from(gs.parseCascade('ocr')), ['ocr']);
  assert.deepEqual(Array.from(gs.parseCascade('')), ['ocr', 'gemini']);
  assert.deepEqual(Array.from(gs.parseCascade('magia')), ['ocr', 'gemini']);
  assert.equal(gs.safeEqual('abc', 'abc'), true);
  assert.equal(gs.safeEqual('abc', 'abd'), false);
  assert.equal(gs.safeEqual('abc', 'abcd'), false);
  assert.equal(gs.safeEqual('', ''), false, 'token vacío nunca vale');
  assert.equal(gs.isUuid('123e4567-e89b-42d3-a456-426614174000'), true);
  assert.equal(gs.isUuid('nope'), false);
});

/* ------------------------------------------------------------------ */
/* Configuración del cliente                                           */
/* ------------------------------------------------------------------ */

test('parseConfig (cliente): solo acepta URL de Apps Script y tokens largos', () => {
  const url = 'https://script.google.com/macros/s/AKfycbx_abc-123/exec';
  const token = 'A'.repeat(43);
  const frag = '#u=' + encodeURIComponent(url) + '&t=' + token;
  assert.deepEqual(core.parseConfig(frag), { url, token });
  assert.deepEqual(core.parseConfig('https://ejemplo.github.io/inventario/' + frag), { url, token }, 'enlace completo (QR)');
  const ws = 'https://script.google.com/a/macros/midominio.es/s/AKfy/exec';
  assert.deepEqual(core.parseConfig('#u=' + encodeURIComponent(ws) + '&t=' + token), { url: ws, token }, 'cuentas de Workspace');
  assert.equal(core.parseConfig('#u=' + encodeURIComponent('https://evil.example/exec') + '&t=' + token), null, 'otro dominio');
  assert.equal(core.parseConfig('#u=' + encodeURIComponent(url) + '&t=corto'), null, 'token corto');
  assert.equal(core.parseConfig('#u=' + encodeURIComponent(url)), null, 'sin token');
  assert.equal(core.parseConfig(''), null);
});
