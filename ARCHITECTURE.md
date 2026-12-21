# Arquitectura

Este documento explica cómo está construido el inventario y por qué. La instalación y el uso están en el [README](README.md).

## Vista general

```mermaid
flowchart LR
  subgraph Movil["Móviles (unos 5 a la vez)"]
    UI["PWA estática<br/>index.html · app.js · core.js"]
    IDB[("IndexedDB<br/>cola")]
    LS[("localStorage<br/>config · caja · nombre")]
    SW["sw.js<br/>caché de la app"]
    UI <--> IDB
    UI <--> LS
    SW -.-> UI
  end
  subgraph Google["Cuenta de Google del organizador"]
    GAS["Apps Script<br/>Code.gs + Normalize.gs<br/>(aplicación web)"]
    SHEET[("Google Sheet<br/>pestaña Inventario")]
    DRIVE[("Drive<br/>carpeta de fotos · OCR temporal")]
    PROPS[("Script Properties<br/>TOKEN · claves · ajustes")]
    GAS --> SHEET
    GAS --> DRIVE
    GAS --> PROPS
  end
  GB["Google Books API"]
  OL["Open Library API"]
  GEM["Gemini API"]
  UI -- "POST text/plain {token, action, ...}" --> GAS
  GAS --> GB
  GAS --> OL
  GAS --> GEM
  HOST["GitHub Pages<br/>(o Netlify / Cloudflare)"] -- "HTTPS" --> UI

  classDef cliente fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a,stroke-width:1.5px
  classDef google fill:#dcfce7,stroke:#15803d,color:#14532d,stroke-width:1.5px
  classDef secreto fill:#fef3c7,stroke:#b45309,color:#78350f,stroke-width:1.5px
  classDef externa fill:#ffedd5,stroke:#c2410c,color:#7c2d12,stroke-width:1.5px
  classDef host fill:#f3f4f6,stroke:#4b5563,color:#1f2937,stroke-width:1.5px
  class UI,IDB,LS,SW cliente
  class GAS,SHEET,DRIVE google
  class PROPS secreto
  class GB,OL,GEM externa
  class HOST host
  style Movil fill:#eff6ff,stroke:#93c5fd,color:#1e3a8a
  style Google fill:#f0fdf4,stroke:#86efac,color:#14532d
```

Leyenda: azul = móvil · verde = cuenta de Google · ámbar = secretos (solo en el servidor) · naranja = APIs externas · gris = alojamiento estático.

| Componente | Responsabilidad | Qué NO hace |
|---|---|---|
| **Web estática** (`web/`) | Cámara, escáner, cola, revisión, reintentos, interfaz | No escribe en la hoja ni llama a APIs externas. No guarda secretos en el código. |
| **Apps Script** (`apps-script/`) | Único que escribe en la hoja. Único que llama a Google Books, Open Library, Drive y Gemini. Valida el token. Normaliza **todo** lo que guarda. | No confía en el cliente. |
| **Google Sheet** | Base de datos (una fila por elemento) | — |
| **Drive** | Fotos (opcional) y archivos temporales del OCR (se borran) | — |
| **Script Properties** | Secretos y ajustes | — |

No hay servidores de pago ni límite fijo de móviles: el alojamiento estático es gratuito y Apps Script se ejecuta en la cuenta del organizador.

## Archivos

```
web/core.js            Funciones puras del cliente: ISBN, lectura del QR, fecha, espera de reintento
web/app.js             Todo lo demás del cliente (IIFE, sin framework)
web/sw.js              Service worker: caché de la carcasa
apps-script/Normalize.gs  Esquema de columnas, normalización, adaptadores de fuentes, OCR→consulta, puntuación
apps-script/Code.gs    doPost, acciones, hoja, Drive, llamadas HTTP, Gemini
tests/normalize.test.js   Prueba Normalize.gs (cargado con vm) y core.js
```

`Normalize.gs` no usa ningún servicio de Apps Script. Así se puede probar en Node y queda en **un único lugar** cómo se limpia cada campo. En Apps Script todos los `.gs` comparten ámbito global, así que `Code.gs` usa sus funciones directamente.

La validación de ISBN está **duplicada** en `core.js`, porque el cliente la necesita para aceptar o rechazar una lectura del escáner sin ir al servidor. Para que las dos copias no se separen, las pruebas ejecutan los mismos casos contra ambas.

## Protocolo cliente ↔ script

### Transporte

- `fetch(URL_exec, { method: 'POST', headers: {'Content-Type': 'text/plain;charset=utf-8'}, body: JSON, credentials: 'omit', redirect: 'follow' })`.
- `text/plain` hace que sea una **petición simple**, sin *preflight* CORS. Apps Script no permite responder a `OPTIONS`.
- Apps Script responde **302** hacia `script.googleusercontent.com`. `fetch` sigue la redirección (como GET) y la respuesta final trae `Access-Control-Allow-Origin: *`.
- `credentials: 'omit'` evita que las cookies de Google del móvil interfieran (por ejemplo, con varias cuentas iniciadas). La aplicación web es anónima («Cualquier usuario»).
- Si la respuesta no es JSON (típicamente la página de inicio de sesión de Google porque el acceso no es «Cualquier usuario»), el cliente muestra `BAD_RESPONSE` con una pista.

### Formato

Petición: `{ token, action, ...parámetros }`. Respuesta: `{ ok: true, ... }` o `{ ok: false, error: CODIGO, message }`.

| Acción | Parámetros | Respuesta (`ok:true`) |
|---|---|---|
| `ping` | — | `version, sheetUrl, cascade[], geminiModel, geminiConfigured, savePhotos` |
| `lookupIsbn` | `isbn` | `candidates[1], found, warning ('' \| 'NOT_FOUND'), duplicates[{id,caja,fila,titulo}]` |
| `identifyPhoto` | `imageBase64, mime, mode ('auto' \| 'gemini' \| 'ocr')` | `candidates[≤3], source, steps[], warning, duplicatesByIsbn{isbn: [...]}` |
| `save` | `id (UUID), candidate, box, user, imageBase64?, mime?` | `id, rowNumber, row, alreadySaved?` |
| `recent` | `n` (1–50, por defecto 10) | `rows[{id, fecha_hora, anadido_por, caja, tipo, isbn13, titulo, autores, origen, rowNumber}]` |
| `undo` | `id` | `id, deleted` |
| `get` | `id` | `rowNumber, row` (todos los campos) |
| `update` | `id, candidate, box?` | `id, rowNumber, row`. Sustituye los campos editables (normalizados otra vez) y la caja; conserva ID, fecha, `añadido_por`, foto, origen y fiabilidad. |

Códigos de error:

| Código | Cuándo |
|---|---|
| `UNAUTHORIZED` | Token ausente o incorrecto. Sin más detalles. |
| `BAD_REQUEST` | Parámetros inválidos. |
| `INVALID_ISBN` | El ISBN no supera la validación. |
| `RATE_LIMIT` | Gemini devolvió 429. |
| `GEMINI_MODEL`, `GEMINI_AUTH`, `GEMINI_NOT_CONFIGURED`, `GEMINI_UNAVAILABLE`, `GEMINI_EMPTY` | Problemas con Gemini (modelo, clave, configuración, disponibilidad, respuesta vacía). |
| `OCR_ERROR` | Falló el OCR de Drive. |
| `BUSY` | No se obtuvo el bloqueo de la hoja. Es reintentable. |
| `NOT_FOUND` | El elemento a deshacer no está entre las últimas 20 filas, o la fila pedida a `get`/`update` ya no existe. |
| `SCHEMA_MISMATCH` | Las cabeceras de la hoja no coinciden con el esquema. |
| `INTERNAL` | Error inesperado. |
| `UNKNOWN_ACTION` | Acción desconocida. |

### Candidato (formato común)

Todos los niveles (ISBN, OCR, Gemini, manual) devuelven el mismo objeto, ya pasado por `normalizeCandidate`:

```js
{ tipo, isbn13, titulo, autores, editorial, anio, idioma, edicion,
  origen, fiabilidad, estado, destino, valor_min, valor_max, notas }
```

- Los campos desconocidos son `''`, nunca texto inventado.
- Si `tipo = 'objeto'`, los campos de libro se vacían.
- `save` vuelve a normalizar lo que manda el cliente.

## Cascada de identificación

```mermaid
flowchart TD
  A[Elemento nuevo] --> B{¿Tipo?}
  B -- "Código de barras" --> C["Cliente: BarcodeDetector o zxing-wasm<br/>2 lecturas iguales · solo 978/979 · dígito de control"]
  C --> D["lookupIsbn: Google Books (isbn:) → Open Library si faltan datos<br/>(cacheado 6 h)"]
  B -- Foto --> E["Cliente: redimensiona a 1280 px, JPEG 0,8"]
  E --> F{"CASCADE<br/>(Script Properties)"}
  F -- ocr --> G["OCR de Drive (v3, ocrLanguage) → texto"]
  G --> H{"¿ISBN válido en el texto?"}
  H -- sí --> D2["lookupIsbn → fiabilidad 0,95"]
  H -- no --> I["Consultas a Google Books (q / intitle)<br/>puntuación por palabras del título y autor"]
  I --> J{"¿mejor ≥ OCR_MIN_SCORE?"}
  J -- sí --> R[Revisión]
  J -- no --> F
  F -- gemini --> K["Gemini: JSON Schema, temperatura 0<br/>solo lo legible, null si no se ve"]
  K --> L{"¿ISBN válido?"}
  L -- sí --> M["Contrastar con Google Books<br/>si casa: completar; si no: descartar ISBN"]
  L -- no --> R
  M --> R
  K -- 429 --> N["RATE_LIMIT → revisión con aviso<br/>(se conserva la foto; entrada manual)"]
  D --> R
  D2 --> R
  B -- "Objeto / Manual" --> R
  R -- OK --> S[save]

  classDef inicio fill:#f3f4f6,stroke:#4b5563,color:#1f2937
  classDef decision fill:#ffffff,stroke:#6b7280,color:#111827,stroke-dasharray:4 3
  classDef isbn fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef ocr fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a
  classDef ia fill:#ede9fe,stroke:#6d28d9,color:#4c1d95
  classDef revision fill:#fef9c3,stroke:#a16207,color:#713f12,stroke-width:2px
  classDef error fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d
  classDef fin fill:#15803d,stroke:#14532d,color:#ffffff,stroke-width:2px
  class A,E inicio
  class B,F,H,J,L decision
  class C,D,D2 isbn
  class G,I ocr
  class K,M ia
  class R revision
  class N error
  class S fin
```

Leyenda: verde = vía ISBN · azul = OCR · morado = Gemini · amarillo = revisión humana · rojo = límite de cuota.

- Si ningún nivel es fiable pero el OCR dio candidatos flojos, se devuelven (hasta 3) con `warning: 'LOW_CONFIDENCE'` para que la persona elija.
- **Reintentar con IA** vuelve a llamar a `identifyPhoto` con `mode: 'gemini'`, saltándose el OCR.
- `steps` registra qué hizo cada nivel (`ok`, `weak`, `no_match` o `error`), lo que ayuda a diagnosticar.

## Escáner: modo uno y modo varios

- **Uno** (por defecto): al aceptar un ISBN se copia el fotograma a una imagen fija (`#scanner-still`), se apaga la cámara y el elemento entra en la cola marcado como pendiente del escáner (`scanner.pendingId`). Cuando el planificador termina con él (`afterItemRun`), se cierra el escáner y se abre la revisión. Si se guardó solo (guardado automático) o no hay red, se indica en pantalla y queda en la cola.
- **Varios**: la cámara sigue encendida; cada ISBN entra en la cola y se ignora el mismo ISBN durante 5 s.
- El modo se guarda en `localStorage` (`inv.scanMulti`).

## Cola del cliente

Cada elemento se guarda en IndexedDB (almacén `items`, clave `id`) con su foto en base64. Así nada se pierde si se cierra la app o se va la red.

```mermaid
stateDiagram-v2
  [*] --> pending: escaneo / foto
  [*] --> review: objeto / manual
  pending --> processing: hay hueco (máx. 2)
  processing --> review: candidatos o error no transitorio
  processing --> pending: red / BUSY → espera 5–120 s
  review --> pending: Reintentar con IA
  review --> queued: OK
  review --> [*]: Descartar
  queued --> saving: hay hueco
  saving --> saved: ok
  saving --> queued: red / BUSY → espera
  saving --> review: error no transitorio (se muestra)
  saved --> undone: Deshacer

  classDef espera fill:#f3f4f6,stroke:#4b5563,color:#1f2937
  classDef trabajando fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a
  classDef revision fill:#fef9c3,stroke:#a16207,color:#713f12
  classDef hecho fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef deshecho fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d
  class pending, queued espera
  class processing, saving trabajando
  class review revision
  class saved hecho
  class undone deshecho
```

Leyenda: gris = en cola · azul = en curso · amarillo = espera a una persona · verde = guardado · rojo = deshecho.

- **Concurrencia 2**: hay un único planificador (`pump`) para identificar y guardar. Lo ya confirmado (guardar) tiene prioridad.
- **Reintentos**:
  - Los errores de red, los *timeouts* y `BUSY` se reintentan con espera creciente: 5, 15, 30, 60 y 120 s.
  - `INTERNAL` se reintenta como mucho 3 veces.
  - Los eventos `online` y `visibilitychange` despiertan la cola de inmediato.
- **Idempotencia**: el UUID de la fila se genera en el cliente al crear el elemento. Si `save` llega dos veces (respuesta perdida, app cerrada a mitad), el servidor encuentra el ID y devuelve la fila existente. Al arrancar, lo que estaba en `processing` o `saving` vuelve a `pending` o `queued`.
- **`UNAUTHORIZED`** detiene la cola sin perder nada y muestra un aviso para escanear el QR nuevo.
- **Fallos de identificación** (cuota de IA, OCR, ISBN desconocido): el elemento pasa a revisión con el aviso. La foto nunca se pierde.
- Tras guardar se borra la foto del móvil (se queda una miniatura). Al arrancar, los elementos guardados de días anteriores se eliminan de la cola.

## Escritura en la hoja

- **Esquema**: `COLUMNS` en `Normalize.gs` define el orden y las cabeceras. `getSheet_()` crea la pestaña si no existe y comprueba las cabeceras si existe (`SCHEMA_MISMATCH` si no coinciden), para no escribir nunca en columnas equivocadas.
- **Formatos**: `ID`, `caja` e `isbn13` en texto plano, para que Sheets no convierta `9788437604947` en `9,79E+12` ni `014` en `14`. Hay validación de datos en `tipo`, `origen`, `estado` y `destino`.
- **Siguiente fila**: se calcula por la **columna ID** (`getNextDataCell`), no con `getLastRow()`. Así las columnas extra con `ARRAYFORMULA` (enlaces de precio) no alteran dónde se escribe.
- **Concurrencia**: `LockService.getScriptLock()` envuelve el cálculo de la fila y el `setValues`, y también `deleteRow` en `undo`. La subida de la foto a Drive y las llamadas a APIs se hacen **fuera** del bloqueo para no bloquear a los demás. Dentro del bloqueo se vuelve a comprobar el ID (idempotencia frente a carreras).
- **Fórmulas**: los textos que empiezan por `=`, `+`, `-` o `@` se guardan con `'` delante (`sheetSafe`), para que un título nunca se ejecute como fórmula.
- **Duplicados**: `TextFinder` sobre la columna `isbn13` devuelve caja y fila de las coincidencias (máximo 5). Es un aviso: no bloquea, porque puede haber dos ejemplares.

## Menú de la hoja

`onOpen` (activador simple) añade el menú **Inventario** a la hoja. `limpiarInventario()`:
- pregunta **antes** de tomar el bloqueo, para no frenar a quien esté guardando;
- con el bloqueo, vuelve a contar las filas: si han entrado nuevas mientras se confirmaba, cancela;
- vacía con `clearContent`, que conserva formatos y desplegables, y solo las columnas del esquema;
- manda las fotos a la papelera fuera del bloqueo.

Los umbrales están en `CLEAN_SILENT_BELOW` (10) y `CLEAN_STRONG_ABOVE` (50). No se ofrece como acción de la API: limpiar solo es posible para quien puede abrir la hoja.

## Seguridad

Modelo de amenazas: el repositorio y la web son **públicos**. La URL `/exec` también es alcanzable por cualquiera. Lo que se protege es la hoja (lectura y escritura), las cuotas y las claves.

| Medida | Detalle |
|---|---|
| Sin secretos en el repo | La URL del script, el token y las claves viven solo en Script Properties y en el QR. `.gitignore` excluye los PNG de QR, `.env` y `.clasp.json`. |
| Token | Al menos 32 caracteres (`secrets.token_urlsafe(32)` → 43). Va en el **cuerpo**, nunca en la URL. Se compara en tiempo constante (`safeEqual`). Si falla: `{ok:false, error:"UNAUTHORIZED"}` sin detalles. |
| Configuración por fragmento | `#u=…&t=…`: el fragmento no se envía al servidor que aloja la web ni aparece en `Referer`. `app.js` lo guarda en `localStorage` y lo borra con `history.replaceState`. |
| Solo URL de Apps Script | `core.parseConfig` solo acepta `https://script.google.com/(a/macros/…/)macros/s/…/exec`. Un QR malicioso no puede redirigir el token a otro servidor. |
| Registros | `doPost` nunca registra la petición (lleva token e imagen); solo el mensaje de error. Las claves van en cabeceras (`x-goog-api-key`), no en URL que puedan acabar en registros. |
| Permisos mínimos | `spreadsheets.currentonly`, `drive.file` (solo archivos creados por el script) y `script.external_request`. |
| Web | La CSP en `<meta>` solo permite el propio sitio, `script.google.com` y `script.googleusercontent.com`, más `wasm-unsafe-eval` para zxing. `Referrer-Policy: no-referrer`. Todo el texto se pinta con `textContent`, nunca con `innerHTML`. |
| Dependencias | zxing-wasm incluido en el repo con versión fija (sin CDN en tiempo de ejecución). |
| Rotación | Cambiar `TOKEN` en Script Properties invalida al momento todos los QR anteriores (ver el README). |

Riesgo aceptado: quien tenga un móvil configurado y desbloqueado puede añadir o deshacer filas. Mitigación: rotar el token.

## Decisiones de diseño

| Decisión | Alternativa descartada | Motivo |
|---|---|---|
| QR escaneable **desde dentro** de la app | Solo abrir el enlace | En iOS la app instalada no comparte almacenamiento con Safari. |
| UUID generado en el cliente | ID en el servidor | Permite reintentar sin duplicar filas. |
| Orden de la cascada configurable (`CASCADE`) | Orden fijo OCR → Gemini | El OCR más Google Books rinde mal con libros antiguos. Se decide con datos (prueba de 30 libros). |
| Buscar ISBN en el texto del OCR | Solo búsqueda por título | Muchos libros de 1970 a 2005 tienen ISBN impreso sin código de barras: es el camino más fiable. |
| Autores en orden natural | «Apellido, Nombre» | La inversión automática falla con apellidos compuestos y empeora las búsquedas. |
| Clave de Google Books | Peticiones anónimas | Desde Apps Script las anónimas reciben 429 con frecuencia. |
| `Normalize.gs` separado | Todo en `Code.gs` | Se puede probar en Node sin simular Apps Script. |
| Service worker mínimo | Sin service worker | La app abre sin red, en coherencia con la cola resistente. Cada versión tiene su caché (marcada con el commit) y se descarga con `cache: 'reload'`, porque GitHub Pages permite al navegador reutilizar copias de hasta 10 minutos. Al activarse una versión nueva, la app se recarga sola si no hay nada abierto; si lo hay, muestra «Actualizar ahora». |
| Exportar el OCR por la API de Drive | `DocumentApp` | Evita pedir el permiso de Documentos; `drive.file` basta. |
| GitHub Pages con Actions | Netlify o Cloudflare | El repo ya es público en GitHub: HTTPS y despliegue sin otra cuenta. Las otras quedan documentadas. |
| `responseJsonSchema` con respaldo a `responseSchema` | Solo uno | La documentación actual usa JSON Schema; el respaldo cubre modelos que no lo acepten. |

## Cómo extender

- **Nueva columna**:
  1. Añádela al **final** de `COLUMNS`, en `Normalize.gs`.
  2. Inclúyela en `normalizeCandidate`.
  3. Añade su cabecera a mano en la hoja existente; `getSheet_` comprueba las cabeceras.
  4. Añade el campo al formulario de `index.html` y a `fillForm`/`readForm` en `app.js`.
- **Nueva fuente de datos** (por ejemplo, la Biblioteca Nacional): escribe un adaptador `fromX(...)` puro en `Normalize.gs`, con su prueba, y llámalo desde `lookupIsbnCandidate_` como Open Library.
- **Nuevo nivel en la cascada**: añádelo a `parseCascade` y al bucle de `actionIdentifyPhoto_`.
