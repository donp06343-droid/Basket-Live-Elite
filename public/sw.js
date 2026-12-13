/* Basket Live Elite — service worker (PWA v2.9)
 * Hace la app instalable y utilizable con mala conexión: cachea el "shell" (HTML, JS, íconos)
 * con estrategia cache-first y deja SIEMPRE pasar las llamadas a /api/ por red (datos en vivo y
 * análisis nunca se sirven viejos desde caché). No cachea nada de casas de apuestas: la app no
 * las toca. Si la red falla, el shell sigue abriendo y las capturas se analizan en el navegador.
 */
const CACHE = 'ble-shell-v2.9.0';
const SHELL = [
  '/', '/index.html',
  '/model.js', '/reader.js', '/analysis.js', '/app.js', '/reader-ui.js', '/signals-ui.js',
  '/manifest.json',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/favicon.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => {}));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          // no tocar terceros (p. ej. CDN de OCR)
  if (url.pathname.startsWith('/api/')) return;             // datos en vivo: siempre por red
  // navegación: red primero, caché de respaldo (para no quedar con una versión vieja del HTML)
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => { caches.open(CACHE).then(c => c.put('/index.html', r.clone())); return r; }).catch(() => caches.match('/index.html')));
    return;
  }
  // estáticos: caché primero, y si falta, red (y se guarda)
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
    if (r && r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return r;
  }).catch(() => hit)));
});
