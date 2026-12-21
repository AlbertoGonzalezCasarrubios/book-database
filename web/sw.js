/*
 * sw.js — service worker mínimo: guarda la "carcasa" de la app para que abra sin red.
 * Solo atiende peticiones GET del propio sitio; las llamadas al Apps Script (POST a
 * script.google.com) no pasan por aquí.
 *
 * BUILD se sustituye en el despliegue (GitHub Actions / Netlify / Cloudflare) por el
 * commit, para que cada versión publicada tenga su propia caché.
 */
const BUILD = '__BUILD__';
const CACHE = 'inventario-' + BUILD;
const SHELL = [
  './',
  'index.html',
  'app.js',
  'core.js',
  'style.css',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'vendor/zxing-wasm/zxing-reader.iife.js',
  'vendor/zxing-wasm/zxing_reader.wasm'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('inventario-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Navegación: red primero (para recibir versiones nuevas), caché si no hay red.
  // Se ignora el fragmento (#u=..&t=..), que nunca llega al servidor.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('index.html').then((r) => r || caches.match('./')))
    );
    return;
  }
  // Resto de la carcasa: caché primero.
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
