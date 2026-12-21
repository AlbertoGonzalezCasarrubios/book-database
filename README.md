# Inventario de libros y objetos

**App:** https://albertogonzalezcasarrubios.github.io/book-database/ (ábrela con el QR de configuración; sin él pide escanearlo)

Herramienta web para el móvil con la que varias personas a la vez (pensada para unas 5) inventarían libros y objetos por cajas al vaciar una casa. Cada elemento acaba como una fila en una Google Sheet privada.

Se usa **directamente en el navegador** del móvil (Chrome o Safari), sin instalar nada. Si se prefiere, también se puede añadir a la pantalla de inicio como una app (PWA).

- **Libros con código de barras**: se escanea el ISBN y los datos salen de Google Books u Open Library.
- **Libros sin código de barras**: se hace una foto de la portadilla o de la página de créditos. La foto pasa primero por OCR y, si hace falta, por la IA de Gemini.
- **Objetos**: foto y nombre libre.
- Antes de guardar, una persona revisa y corrige los datos. Mientras tanto se pueden seguir haciendo fotos, porque las anteriores se procesan en una cola.

Cómo está construido por dentro: [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Índice

1. [Qué hay en el repositorio](#qué-hay-en-el-repositorio)
2. [Despliegue paso a paso](#despliegue-paso-a-paso)
3. [Propiedades del script (configuración)](#propiedades-del-script-configuración)
4. [Uso diario](#uso-diario)
5. [Rotar el token](#rotar-el-token)
6. [Limpiar el inventario tras una prueba](#limpiar-el-inventario-tras-una-prueba)
7. [Gemini: capa gratuita y cómo activar la facturación](#gemini-capa-gratuita-y-cómo-activar-la-facturación)
8. [Prueba con 30 libros y elección de la cascada](#prueba-con-30-libros-y-elección-de-la-cascada)
9. [Columnas de búsqueda de precio (HYPERLINK)](#columnas-de-búsqueda-de-precio-hyperlink)
10. [Límites conocidos](#límites-conocidos)
11. [Pruebas y comprobación de secretos](#pruebas-y-comprobación-de-secretos)
12. [Suposiciones tomadas](#suposiciones-tomadas)

---

## Qué hay en el repositorio

```
web/                      Web estática (lo que se publica)
  index.html  app.js  core.js  style.css  sw.js  manifest.webmanifest  _headers
  icons/                  Iconos de la app
  vendor/zxing-wasm/      Lector de códigos para iOS (zxing-wasm 3.1.9, MIT), incluido en el repo
apps-script/              Backend: se pega en el editor de Apps Script de la hoja
  Code.gs                 Acciones de la API, hoja, Drive, Google Books, Open Library, Gemini
  Normalize.gs            Esquema de columnas y normalización (funciones puras, con pruebas)
  appsscript.json         Manifiesto: servicio avanzado Drive v3, permisos, aplicación web
tools/make_qr.py          Genera el TOKEN y el QR de configuración
tests/normalize.test.js   Pruebas unitarias (node tests/normalize.test.js)
.github/workflows/pages.yml  Pruebas y despliegue automático en GitHub Pages
netlify.toml              Alternativa: Netlify
```

El repositorio no contiene secretos. La URL del script, el token y las claves de API viven solo en las propiedades del script y en el QR.

---

## Despliegue paso a paso

Hace falta una cuenta de Google (la del organizador), Python 3 para generar el QR y una cuenta de GitHub. Node solo hace falta para ejecutar las pruebas en local.

### 1. Crear la hoja de cálculo

1. Crea una Google Sheet nueva, por ejemplo *Inventario casa*.
2. Compártela **solo** con las cuentas de los ayudantes, como Editor o Lector según prefieras. La app no necesita que la compartas: el script escribe como tú.

No crees la pestaña a mano. El script crea la pestaña `Inventario` con las cabeceras, los formatos y los desplegables la primera vez.

### 2. Pegar el script

1. En la hoja: **Extensiones → Apps Script**.
2. Sustituye el contenido de `Código.gs` por el de [apps-script/Code.gs](apps-script/Code.gs).
3. Pulsa **+ → Secuencia de comandos**, llámala `Normalize` y pega [apps-script/Normalize.gs](apps-script/Normalize.gs).
4. **Configuración del proyecto** (rueda dentada) → marca *Mostrar el archivo de manifiesto «appsscript.json» en el editor*. Vuelve al editor y sustituye `appsscript.json` por el de [apps-script/appsscript.json](apps-script/appsscript.json). Ese archivo activa el servicio avanzado **Drive API v3** y fija los permisos mínimos.
5. Guarda.

### 3. Conseguir las claves de API

| Clave | Dónde | Para qué |
|---|---|---|
| **Gemini** | [Google AI Studio → API keys](https://aistudio.google.com/apikey) | Nivel 3 de la cascada (IA). Sin ella, ese nivel da error y la app ofrece la entrada manual. |
| **Google Books** (recomendada) | [Google Cloud Console](https://console.cloud.google.com/): crea un proyecto → *APIs y servicios → Biblioteca* → **Books API** → Habilitar → *Credenciales → Crear credenciales → Clave de API*. Restríngela a *Books API*. | Sin clave, las peticiones anónimas desde Apps Script salen de IPs compartidas de Google y reciben a menudo el error 429. |

### 4. Propiedades del script

**Configuración del proyecto → Propiedades del script → Añadir propiedad**. Como mínimo:

- `GEMINI_API_KEY`
- `GOOGLE_BOOKS_API_KEY`

El `TOKEN` se añade en el paso 7. Mientras no exista, el script rechaza todas las peticiones, así que es seguro publicarlo antes. La lista completa está en [Propiedades del script](#propiedades-del-script-configuración).

### 5. Ejecutar `setup` una vez

En el editor, elige la función **`setup`** y pulsa **Ejecutar**.

1. Google pedirá permisos: hoja actual, archivos de Drive creados por la app y servicios externos. Si aparece «Google no ha verificado esta aplicación», pulsa *Configuración avanzada → Ir a … (no seguro)*. Es tu propio script.
2. En el registro verás si falta alguna propiedad, la URL de la hoja y la URL de la **carpeta de fotos**, que el script crea en tu Drive.
3. **Comparte esa carpeta** con los ayudantes (Lector) para que los enlaces `foto_url` les funcionen.

Opcional: ejecuta **`selfTest`**. Comprueba Google Books y Open Library con un ISBN y que el modelo de Gemini configurado existe.

### 6. Publicar como aplicación web

1. **Implementar → Nueva implementación → Tipo: Aplicación web**.
2. *Ejecutar como*: **Yo**. *Quién tiene acceso*: **Cualquier usuario**. Tiene que ser «Cualquier usuario» y no «Cualquier usuario con cuenta de Google»: la app hace peticiones anónimas, y lo que la protege es el token.
3. Copia la **URL de la aplicación web**, la que termina en `/exec`.

> **Al actualizar el código, no crees una implementación nueva**: cambiaría la URL y habría que regenerar el QR. Usa **Implementar → Gestionar implementaciones → ✏️ (editar) → Versión: Nueva versión → Implementar**. La URL se mantiene.

### 7. Publicar la web en GitHub Pages

1. Sube este repositorio a GitHub (público): [AlbertoGonzalezCasarrubios/book-database](https://github.com/AlbertoGonzalezCasarrubios/book-database).
2. En GitHub, en el repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Cada `push` a `main` ejecuta las pruebas y, si pasan, publica la carpeta `web/` en **https://albertogonzalezcasarrubios.github.io/book-database/**. El progreso se ve en la pestaña **Actions**.

El flujo también marca `sw.js` con el commit. Así cada versión tiene su propia caché y los móviles reciben la nueva al volver a abrir la app.

<details>
<summary>Alternativas: Netlify o Cloudflare Pages</summary>

- **Netlify**: *Add new site → Import an existing project* → elige el repo. [netlify.toml](netlify.toml) ya indica la carpeta `web` y el comando que marca la versión. Las cabeceras de seguridad están en [web/_headers](web/_headers).
- **Cloudflare Pages**: *Create → Pages → Connect to Git* → elige el repo.
  - *Build command*: `sed -i "s/__BUILD__/${CF_PAGES_COMMIT_SHA:0:8}/" web/sw.js`
  - *Build output directory*: `web`
  - También usa `web/_headers`.

Sea cual sea el alojamiento, tiene que ser **HTTPS**: sin HTTPS no hay cámara.
</details>

### 8. Generar el token y el QR

```bash
pip install segno
python3 tools/make_qr.py \
  --site https://albertogonzalezcasarrubios.github.io/book-database/ \
  --script-url https://script.google.com/macros/s/XXXXXXXX/exec \
  --out ~/qr-inventario.png
```

1. El script imprime un **TOKEN** nuevo, de 43 caracteres aleatorios generados con `secrets`. Pégalo en las propiedades del script como `TOKEN`.
2. El PNG contiene el enlace `https://SITIO/#u=<URL_SCRIPT>&t=<TOKEN>`.
   - Imprímelo o enséñalo en pantalla a los ayudantes.
   - **Trátalo como una contraseña**: no lo subas al repo (`.gitignore` ya ignora `qr-config*.png`) ni lo publiques.
   - Con `--print-link` también imprime el enlace, por si prefieres mandarlo por un canal privado.

### 9. Usar en el móvil (en el navegador o instalada)

**En el navegador, sin instalar** (Android o iPhone):
1. Escanea el QR con la cámara del móvil y abre el enlace en Chrome o Safari.
2. La página guarda la configuración y la borra de la barra de direcciones. Ya se puede usar.
3. Las siguientes veces basta con abrir https://albertogonzalezcasarrubios.github.io/book-database/ (por ejemplo, desde un marcador): la configuración se recuerda en ese navegador.

También se puede mandar el enlace de configuración (`--print-link`) por un canal privado: tocarlo equivale a escanear el QR.

**Opcional: instalarla como app**

*Android (Chrome)*: con la página abierta, menú ⋮ → **Instalar app** (o *Añadir a pantalla de inicio*). La app instalada comparte los datos con Chrome.

*iPhone (Safari)*:
1. Con la página abierta, Compartir → **Añadir a pantalla de inicio**.
2. Abre la app desde el icono. En iOS la app instalada **no comparte almacenamiento con Safari**, así que pedirá la configuración otra vez.
3. Pulsa **Escanear QR de configuración** y escanea el mismo QR desde dentro de la app.

La primera vez, la app pide la **caja activa** y el **nombre** de la persona. Los dos se recuerdan en ese móvil.

---

## Propiedades del script (configuración)

| Propiedad | Obligatoria | Por defecto | Descripción |
|---|---|---|---|
| `TOKEN` | **Sí** | — | Secreto compartido con la app. Mínimo 32 caracteres. Sin él, todo devuelve `UNAUTHORIZED`. |
| `GEMINI_API_KEY` | Para el nivel IA | — | Clave de Google AI Studio. |
| `GOOGLE_BOOKS_API_KEY` | Recomendada | — | Evita los 429 de Google Books. Se envía en cabecera, no en la URL. |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Modelo de Gemini. Ver [Límites conocidos](#límites-conocidos). |
| `CASCADE` | No | `ocr,gemini` | Orden de los niveles para fotos: `ocr,gemini`, `gemini,ocr`, `ocr` o `gemini`. |
| `OCR_MIN_SCORE` | No | `0.6` | Puntuación mínima (0–1) para dar por bueno un candidato del OCR sin pasar a Gemini. |
| `OCR_LANGUAGE` | No | `es` | Pista de idioma para el OCR de Drive (ISO 639-1). |
| `SAVE_PHOTOS` | No | `true` | `false` para no guardar las fotos en Drive. |
| `SHEET_NAME` | No | `Inventario` | Nombre de la pestaña. |
| `SHEET_URL` | No | URL de la hoja | Enlace que muestra la app en *Avanzado*. Solo hace falta si quieres otro. |
| `PHOTOS_FOLDER_ID` | No (automática) | — | La crea el script. No la cambies a mano (ver [Límites conocidos](#límites-conocidos)). |

Los cambios en las propiedades se aplican al momento, sin volver a implementar.

---

## Uso diario

1. **Caja activa** arriba: tócala para cambiarla, por ejemplo `C-014`. Cada elemento se guarda con la caja que estaba activa al añadirlo; se puede corregir en la revisión.
2. **Escanear ISBN**. Arriba, en la cámara, el botón **Modo** cambia entre dos formas de trabajar (se recuerda en cada móvil):
   - **Modo: uno** (por defecto). Al leer el código, la imagen **se congela**, la cámara se apaga y, en cuanto llegan los datos, se abre la revisión para pulsar **OK** y guardar. **Escanear otro** vuelve a encender la cámara.
   - **Modo: varios**. La cámara sigue encendida para escanear libros seguidos; cada uno entra en la cola como «listo · revisar» y se revisa después.

   Cada lectura se confirma con dos lecturas iguales y una vibración (en Android). Si el código no se deja leer, está el botón *Escribir ISBN*.
3. **Foto portadilla**: abre la cámara del sistema. Al volver, la foto entra en la cola y puedes hacer la siguiente. Si el libro no tiene código de barras pero tiene un **ISBN impreso en la página de créditos**, fotografía esa página: el OCR lo encuentra y es lo más fiable.
4. **Objeto**: foto y nombre libre.
5. **Cola**: cada elemento muestra *pendiente*, *procesando*, **listo · revisar**, *guardando*, *guardado* o el error correspondiente. Toca uno «listo · revisar» para ver la foto, elegir entre los candidatos si hay varios, corregir y pulsar **OK**. **Reintentar con IA** manda la foto a Gemini. **Descartar** lo elimina. **Luego** lo deja en la cola.
6. Si un ISBN ya está en la hoja, un aviso rojo indica en qué **caja y fila**. Se puede guardar igualmente, por ejemplo si hay dos ejemplares.
7. **Sin conexión**: todo se queda en el móvil (IndexedDB) y se reenvía solo al volver la red. Volver a enviar nunca duplica filas.
8. **Avanzado**:
   - enlace a la hoja;
   - últimas 10 entradas: **tócalas para revisarlas y corregirlas** (título, autores, caja, estado, destino, valor, notas…); se conservan la fecha, quién la añadió, la foto y el origen;
   - **Deshacer última**, que borra la fila y manda la foto a la papelera de Drive (solo entre las últimas 20 filas);
   - cambiar caja o nombre, y tema claro u oscuro;
   - guardado automático de ISBN encontrados sin duplicado;
   - volver a configurar.

Los elementos **guardados** de la cola también se pueden tocar para revisarlos y corregirlos en la hoja. Editar necesita conexión.

El contador «N hoy» cuenta lo que esa persona ha guardado hoy desde ese móvil.

---

## Rotar el token

Rota el token si se pierde un móvil, si el QR circula donde no debe o, simplemente, al terminar.

1. Genera un QR nuevo con un token nuevo:
   ```bash
   python3 tools/make_qr.py --site https://albertogonzalezcasarrubios.github.io/book-database/ \
     --script-url https://script.google.com/macros/s/XXXXXXXX/exec --out ~/qr-inventario.png
   ```
2. En Apps Script → *Propiedades del script*, **sustituye** `TOKEN` por el nuevo. Desde ese momento el token anterior deja de funcionar.
3. En cada móvil, la app mostrará «El token no es válido». Hay que ir a **Avanzado → Escanear otro QR de configuración** y escanear el nuevo.

Lo que esté en la cola de un móvil no se pierde: se envía cuando ese móvil tenga el token nuevo.

Para **cortar el acceso del todo**: borra la propiedad `TOKEN` o archiva la implementación en *Gestionar implementaciones*.

Para regenerar el QR **sin** rotar (por ejemplo, si cambió la URL del sitio): `--token "TOKEN_ACTUAL"`.

---

## Limpiar el inventario tras una prueba

Al abrir la hoja aparece un menú **Inventario → Limpiar inventario (pruebas)…**. Vacía todas las filas de datos y manda sus fotos a la papelera de Drive. Conserva la fila de cabeceras, los formatos, los desplegables y las columnas extra de la derecha (enlaces de precio).

| Filas en la hoja | Qué hace |
|---|---|
| Menos de 10 | Borra sin preguntar y muestra un aviso abajo a la derecha con lo borrado. |
| De 10 a 50 | Pide confirmación (Sí/No). |
| Más de 50 | Hay que escribir **BORRAR**: con tantas filas ya no parece una prueba. |

- Si alguien guarda algo mientras confirmas, no se borra nada y te pide repetir, para no llevarse por delante una fila que no viste.
- Las fotos van a la **papelera** de Drive, no se eliminan del todo: se pueden recuperar durante 30 días.
- Las filas tampoco se pierden del todo: se pueden recuperar con **Archivo → Historial de versiones** de la hoja.
- Para borrar **solo** las filas de prueba y conservar el resto, usa una caja de prueba (`PRUEBA`) y elimina esas filas con un filtro. También puedes usar **Deshacer** en la app para las últimas 20.

**Primera vez:** después de pegar el código nuevo del script, guarda y **recarga la hoja** para que aparezca el menú. No pide permisos nuevos. No hace falta volver a implementar la aplicación web para el menú, aunque conviene hacerlo («Nueva versión») para que la web use el mismo código.

---

## Gemini: capa gratuita y cómo activar la facturación

**Por defecto se usa la capa gratuita.** Ten en cuenta:

- **Los límites cambian.** Google recortó mucho la capa gratuita a finales de 2025 y no publica cifras fijas para los modelos Flash/Flash-Lite. Consulta los tuyos en [AI Studio → Rate limit](https://aistudio.google.com/rate-limit). Al agotarse, la app muestra «Se ha agotado la cuota gratuita…» y ofrece la entrada manual sin perder la foto.
- **Privacidad.** En la capa gratuita, Google indica que el contenido enviado *se usa para mejorar sus productos*. En la de pago, no. Aquí son fotos de portadillas, pero tenlo en cuenta.

**Si hiciera falta más cuota**:

1. En [Google AI Studio](https://aistudio.google.com/) → *API keys* / *Billing*, vincula el proyecto de la clave a una cuenta de facturación de Google Cloud.
2. En Google Cloud → *Facturación → Presupuestos y alertas*, crea un presupuesto con alertas, por ejemplo 5 €.
3. ⚠️ **Verifica si existe un tope de gasto real.** Los presupuestos de Google Cloud solo **avisan**, no cortan el gasto.
   - La documentación de Gemini menciona límites de gasto por nivel («Billing tier cap» y un límite de gasto por ventana de 10 minutos). Compruébalos en [aistudio.google.com/docs/billing](https://aistudio.google.com/docs/billing) y en la página de límites antes de confiar en ellos como tope.
   - Si no hay tope duro, la protección práctica es que solo tu app conoce la clave y solo llama a Gemini cuando la cascada llega a ese nivel o alguien pulsa «Reintentar con IA».
4. Coste orientativo: los modelos Flash-Lite cuestan del orden de décimas de dólar por millón de tokens de entrada, y una foto son unos pocos cientos o miles de tokens. Mil fotos deberían costar céntimos. Comprueba los precios vigentes en [la página de precios](https://aistudio.google.com/docs/pricing).

---

## Prueba con 30 libros y elección de la cascada

Sirve para decidir el valor de `CASCADE` (`ocr,gemini` o `gemini,ocr`) con datos reales.

**Muestra**, 30 libros representativos de la casa:
- 10 modernos con código de barras;
- 10 de entre 1970 y 2005 sin código de barras pero con ISBN impreso en la página de créditos;
- 10 antiguos sin ISBN.

**Procedimiento**:
1. Usa una caja de prueba, `PRUEBA`, para borrar después esas filas fácilmente.
2. Libros con código de barras: *Escanear ISBN*. Anota si sale bien.
3. Libros sin código de barras:
   - Pon `CASCADE = ocr` y haz una foto de cada uno. Haz la de la página de créditos si tiene ISBN; si no, la de la portadilla.
   - En la revisión, la etiqueta **origen** (arriba a la derecha) dice qué nivel respondió y la lista de candidatos su fiabilidad. Anota si el **primer candidato** era correcto.
   - Sin guardar todavía, pulsa **Reintentar con IA** en el mismo elemento. Así Gemini procesa la misma foto. Anota si es correcto.
4. Apunta también el tiempo aproximado de cada nivel. El OCR de Drive suele tardar entre 5 y 15 s.

**Plantilla**:

| # | Grupo | ISBN escáner ✓/✗ | OCR ✓/✗ (fiab.) | Gemini ✓/✗ (legib.) | Notas |
|---|---|---|---|---|---|
| 1 | moderno | ✓ | — | — | |
| 11 | 1970–2005 | — | ✓ 0.95 (vía ISBN) | ✓ 0.9 | |
| 21 | antiguo | — | ✗ 0.3 | ✓ 0.8 | autor mal leído |

**Cómo decidir**:
- Si el OCR acierta en la mayoría de los libros sin código de barras y Gemini apenas mejora: `CASCADE = ocr,gemini`, que gasta menos cuota.
- Si el OCR falla mucho con los antiguos (lo esperable, porque Google Books los cubre mal) y Gemini acierta: `CASCADE = gemini,ocr`. El OCR queda como respaldo cuando se agota la cuota.
- Ajusta `OCR_MIN_SCORE` si ves candidatos correctos con fiabilidad algo menor de 0,6 (bájalo) o falsos positivos por encima (súbelo).

---

## Columnas de búsqueda de precio (HYPERLINK)

La app no hace *scraping* de precios. Para buscar a mano, añade columnas **a la derecha de `notas`** (U, V, W, X…). El script escribe solo hasta la columna T y calcula la fila siguiente por la columna ID, así que estas fórmulas no le molestan.

Pon cada fórmula **en la fila 1** de su columna. Se extiende sola a todas las filas. Usan el ISBN si existe y, si no, título y autores. Están escritas con el separador `;` (configuración regional España). Con la configuración en inglés, cambia `;` por `,`.

**U1 — Iberlibro**
```
={"Iberlibro"; ARRAYFORMULA(IF(A2:A=""; ; HYPERLINK(IF(F2:F<>""; "https://www.iberlibro.com/servlet/SearchResults?isbn="&F2:F; "https://www.iberlibro.com/servlet/SearchResults?kn="&ENCODEURL(G2:G&" "&H2:H)); "Iberlibro")))}
```
**V1 — eBay (vendidos)**
```
={"eBay vendidos"; ARRAYFORMULA(IF(A2:A=""; ; HYPERLINK("https://www.ebay.es/sch/i.html?LH_Sold=1&LH_Complete=1&_nkw="&ENCODEURL(IF(F2:F<>""; F2:F; G2:G&" "&H2:H)); "eBay")))}
```
**W1 — Wallapop**
```
={"Wallapop"; ARRAYFORMULA(IF(A2:A=""; ; HYPERLINK("https://es.wallapop.com/app/search?keywords="&ENCODEURL(G2:G&" "&H2:H); "Wallapop")))}
```
**X1 — Todocolección**
```
={"Todocolección"; ARRAYFORMULA(IF(A2:A=""; ; HYPERLINK("https://www.todocoleccion.net/buscador?bu="&ENCODEURL(IF(F2:F<>""; F2:F; G2:G&" "&H2:H)); "Todocolección")))}
```

Las URL de búsqueda de esas webs pueden cambiar. Si un enlace deja de funcionar, haz una búsqueda a mano en la web y copia el formato de su URL. Las columnas `valor_min` y `valor_max` están listas para anotar lo que encuentres.

---

## Límites conocidos

- **Modelos de Gemini.** `gemini-3.5-flash-lite` era en diciembre de 2026 el modelo Flash-Lite estable con capa gratuita y sin fecha de retirada anunciada. Los modelos se retiran (los `gemini-2.0-*` se apagaron en junio de 2026 y `gemini-2.5-flash` en diciembre de 2026).
  - Si Gemini responde 404, la app dirá «El modelo … no existe o fue retirado». Cambia `GEMINI_MODEL` según la [página de modelos](https://aistudio.google.com/docs/models) y la de [retiradas](https://aistudio.google.com/docs/deprecations).
  - `selfTest` comprueba el modelo.
- **Salida estructurada.** Se usa `generationConfig.responseJsonSchema` (JSON Schema). Si el modelo lo rechazara, el script reintenta automáticamente con `responseSchema` (formato OpenAPI).
- **OCR de Drive.**
  - Se sube la imagen pidiendo el tipo «Google Docs» con el parámetro `ocrLanguage` de Drive API v3, se exporta como texto y se borra el archivo temporal.
  - La documentación de v3 documenta `ocrLanguage`, pero no describe de forma explícita la conversión por tipo MIME. Es el mecanismo habitual, aunque no está garantizado. Si un día falla («Falló el OCR de Drive»), pon `CASCADE = gemini`.
  - Tarda entre 5 y 15 s por foto.
- **Cobertura de las bases de datos.** Google Books y Open Library conocen mal muchos libros españoles antiguos o de tirada pequeña. Por eso un ISBN válido puede dar «no encontrado»: la app guarda el ISBN y deja rellenar el resto.
- **Número de móviles.** El código no limita cuántos móviles se conectan. Con 5 personas y concurrencia 2 por móvil hay como mucho 10 peticiones a la vez. Las escrituras en la hoja van de una en una (cada una tarda menos de un segundo), así que no se pisan. El límite real es la **cuota gratuita de Gemini**, que comparten todos los móviles: con más gente se agota antes.
- **Cuotas de Apps Script** (cuenta gratuita): unas 20 000 llamadas a URL externas al día, 6 minutos por ejecución y 30 ejecuciones simultáneas.
- **Permiso `drive.file`.** El script solo puede tocar archivos de Drive que él mismo crea. Por eso crea su propia carpeta de fotos. Si pones en `PHOTOS_FOLDER_ID` una carpeta creada a mano, la subida fallará (la fila se guarda igualmente, sin foto).
- **iOS.**
  - No tiene `BarcodeDetector`, así que se usa zxing-wasm. La primera vez se descarga cerca de 1 MB; después queda en caché.
  - La linterna solo se puede controlar en Android.
  - La app instalada tiene su propio almacenamiento (ver el paso 9).
  - Si se usa en Safari sin instalar, Safari puede borrar los datos de una web que lleva unos 7 días sin abrirse. Con uso diario no pasa. Si pasara, se pierde lo que estuviera sin enviar y hay que volver a escanear el QR.
- **Almacenamiento local.**
  - La cola vive en IndexedDB del móvil. Si alguien borra los datos del navegador con elementos sin enviar, se pierden.
  - La app pide almacenamiento persistente, pero el sistema puede negarlo.
  - Las fotos se borran del móvil cuando la fila se ha guardado.
- **El token** se guarda en el `localStorage` del móvil. Quien tenga el móvil desbloqueado puede usar la app. Para cortarlo, [rota el token](#rotar-el-token).
- **Aplicación web pública.** La URL `/exec` es accesible para cualquiera, pero sin el token solo responde `UNAUTHORIZED`. El token tiene unos 256 bits de entropía, así que adivinarlo por fuerza bruta no es viable.
- **Precisión de la IA.** Gemini está instruido para devolver solo lo que se lee y poner `null` en lo que no se ve. Aun así puede equivocarse: por eso **siempre** se revisa antes de guardar, salvo que actives el guardado automático, que solo se aplica a los ISBN escaneados.
- **Actualizaciones de la web.** Al abrir o volver a la app, esta comprueba si hay versión nueva y se recarga sola (si hay algo a medias, muestra «Actualizar ahora»). La versión instalada se ve en *Avanzado → Conexión* («App 1.2.0»).

---

## Pruebas y comprobación de secretos

```bash
node tests/normalize.test.js
```

Las pruebas no tienen dependencias y usan el ejecutor integrado de Node (≥ 18). Cubren:
- ISBN válidos, inválidos, conversión de ISBN-10 a ISBN-13, prefijo 979 y EAN de revistas, contra la copia del servidor y la del cliente;
- ISBN dentro de texto OCR;
- autores, año, título y enumerados;
- protección frente a fórmulas;
- adaptadores de Google Books, Open Library y Gemini;
- puntuación del OCR;
- configuración por QR.

Antes de cada `push`, comprueba que no se cuela nada:

```bash
git status --ignored
git grep -nE "script\.google\.com/(a/macros/[^/]+/)?macros/s/[A-Za-z0-9_-]{30,}|AIza[0-9A-Za-z_-]{30,}"
git ls-files | grep -iE "qr-config|\.png$" | grep -v "^web/icons/"
```

Ninguna de las dos órdenes debe mostrar nada: ni claves `AIza…`, ni URL `/exec` reales (las de los ejemplos y pruebas son cortas y falsas), ni PNG que no sean los iconos.

---

## Suposiciones tomadas

- **Autores** en orden natural tal como llegan de la fuente («Gabriel García Márquez»), separados por `; ` y sin duplicados. No se invierte a «Apellido, Nombre», porque la conversión falla con los apellidos compuestos.
- **Caja**: se guarda en mayúsculas (`c-014` → `C-014`) para que no haya dos variantes de la misma caja.
- **Título**: si la fuente trae subtítulo, se guarda como «Título: Subtítulo».
- **Estado de conservación**: nuevo / muy bueno / bueno / aceptable / malo. **Destino**: vender / quedarse / donar. Ambos con desplegable en la hoja.
- **fiabilidad**:
  - 1 si viene de un ISBN;
  - 0,95 si el OCR encontró un ISBN;
  - la similitud OCR–candidato si viene del OCR;
  - la `legibilidad` de Gemini si viene de Gemini (0,9 o más si además se confirmó por ISBN).
- **Gemini y el ISBN**: si Gemini lee un ISBN válido, se contrasta con Google Books. Si el libro encontrado no se parece a lo leído, el ISBN se descarta y se añade una nota.
- **Datos de la base frente a lo leído**: con Gemini, lo leído en la foto manda y la base de datos solo rellena huecos, porque describe *esta* edición. Con ISBN, manda Google Books y Open Library rellena huecos.
- **Contador «hoy»**: por persona y móvil, del día natural.
- **Deshacer** borra la fila. No hay restricción por persona: no hay cuentas, solo un nombre.
- **Fecha y hora** en la zona `Europe/Madrid` (`appsscript.json`).
- **Tamaño de la foto**: 1280 px de lado como máximo, JPEG con calidad 0,8, unos 150–400 KB.
- **El lector de códigos** (zxing-wasm 3.1.9) está incluido en el repositorio en vez de cargarse de un CDN, para que funcione sin red y no dependa de terceros en tiempo de ejecución.
