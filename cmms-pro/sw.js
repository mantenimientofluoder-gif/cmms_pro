// ============================================================
//  CMMS Pro — Service Worker v1.0
//  Archivo: /sw.js  (debe estar en la RAÍZ del proyecto)
//  Estrategias:
//    • Estáticos  → Cache First
//    • API Supabase → Network First + cache fallback
//    • Respuestas offline → Background Sync Queue
//    • Push → Notificaciones nativas
// ============================================================

const CACHE_NAME    = 'cmms-v1.2';
const SYNC_TAG      = 'cmms-sync-responses';
const PUSH_TAG      = 'cmms-alert';

// Recursos estáticos a pre-cachear en install
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/technician/app.html',
  '/admin/dashboard.html',
  'https://cdn.tailwindcss.com',
  'https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700;900&family=DM+Sans:wght@400;500;600&display=swap',
];

// Dominios que van siempre a la red
const NETWORK_ONLY_HOSTS = [
  'supabase.co',        // Auth, DB, Realtime
  'cloudinary.com',     // Upload de fotos
];

// ─── INSTALL ─────────────────────────────────────────────────────
self.addEventListener('install', event => {
  console.log('[SW] Installing CMMS Pro SW...');
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_URLS.filter(u => !u.includes('supabase') && !u.includes('cloudinary'))))
      .then(() => self.skipWaiting()) // Activar inmediatamente
  );
});

// ─── ACTIVATE ────────────────────────────────────────────────────
self.addEventListener('activate', event => {
  console.log('[SW] Activating...');
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key !== CACHE_NAME)
          .map(key => { console.log('[SW] Deleting old cache:', key); return caches.delete(key); })
      )
    ).then(() => self.clients.claim())
  );
});

// ─── FETCH ───────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);

  // 1. Ignorar extensiones de Chrome, websockets, etc.
  if (request.method !== 'GET' && request.method !== 'POST') return;
  if (url.protocol === 'chrome-extension:') return;
  if (request.url.includes('/realtime/')) return; // Websockets

  // 2. POSTs a Supabase → intentar red, si falla → guardar en IDB para sync
  if (request.method === 'POST' && url.hostname.includes('supabase.co')) {
    event.respondWith(networkWithOfflineQueue(request));
    return;
  }

  // 3. GETs a Supabase/Cloudinary → Network first
  const isNetworkOnly = NETWORK_ONLY_HOSTS.some(h => url.hostname.includes(h));
  if (isNetworkOnly) {
    event.respondWith(networkFirst(request));
    return;
  }

  // 4. Todo lo demás → Cache first
  event.respondWith(cacheFirst(request));
});

// ─── ESTRATEGIA: CACHE FIRST ─────────────────────────────────────
async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok && response.status < 400) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    // Sin red y sin caché → página offline básica
    return offlineFallback(request);
  }
}

// ─── ESTRATEGIA: NETWORK FIRST ───────────────────────────────────
async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    return cached || offlineFallback(request);
  }
}

// ─── ESTRATEGIA: NETWORK + COLA OFFLINE (para POSTs) ─────────────
async function networkWithOfflineQueue(request) {
  try {
    const response = await fetch(request.clone());
    return response;
  } catch {
    // Sin red → guardar en IndexedDB para sync posterior
    const body = await request.clone().text();
    await queueRequest({ url: request.url, body, headers: [...request.headers.entries()], timestamp: Date.now() });
    // Registrar Background Sync
    if ('sync' in self.registration) {
      await self.registration.sync.register(SYNC_TAG);
    }
    // Devolver respuesta simulada OK para que la UI no crashee
    return new Response(JSON.stringify({ queued: true, offline: true }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

// ─── BACKGROUND SYNC ─────────────────────────────────────────────
self.addEventListener('sync', event => {
  if (event.tag === SYNC_TAG) {
    console.log('[SW] Background Sync triggered');
    event.waitUntil(replayQueuedRequests());
  }
});

async function replayQueuedRequests() {
  const db      = await openDB();
  const pending = await getAllPending(db);
  console.log(`[SW] Replaying ${pending.length} queued requests...`);

  const toDelete = [];
  for (const item of pending) {
    try {
      const headers = Object.fromEntries(item.headers || []);
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      await fetch(item.url, { method: 'POST', headers, body: item.body });
      toDelete.push(item.id);
      console.log('[SW] Replayed:', item.url);
    } catch (err) {
      console.warn('[SW] Replay failed (still offline?):', err.message);
      break; // Si una falla, dejar las demás para el próximo sync
    }
  }

  for (const id of toDelete) await deleteItem(db, id);

  if (toDelete.length > 0) {
    notifyClients({ type: 'SYNC_COMPLETE', count: toDelete.length });
  }
}

// ─── PUSH NOTIFICATIONS ──────────────────────────────────────────
self.addEventListener('push', event => {
  let data = { title: 'CMMS Pro', body: 'Nueva alerta de mantenimiento', type: 'info' };
  try { data = { ...data, ...event.data.json() }; } catch {}

  const icon  = '/icon-192.png';
  const badge = '/icon-badge.png';
  const color = data.type === 'critical' ? '#EF4444' : data.type === 'warning' ? '#F59E0B' : '#10B981';

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body:    data.body,
      icon,
      badge,
      tag:     PUSH_TAG,
      renotify: true,
      vibrate: data.type === 'critical' ? [200, 100, 200, 100, 400] : [200, 100, 200],
      data:    { url: data.url || '/admin/dashboard.html', type: data.type },
      actions: data.type === 'critical'
        ? [{ action: 'view',    title: '👁 Ver alerta' },
           { action: 'dismiss', title: 'Ignorar'       }]
        : [{ action: 'view',    title: '📊 Ver Dashboard' }],
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  if (event.action === 'dismiss') return;

  const url = event.notification.data?.url || '/admin/dashboard.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(winClients => {
      const existing = winClients.find(c => c.url.includes(url));
      if (existing) return existing.focus();
      return clients.openWindow(url);
    })
  );
});

// ─── FALLBACK HTML OFFLINE ────────────────────────────────────────
function offlineFallback(request) {
  if (request.headers.get('Accept')?.includes('text/html')) {
    return new Response(`<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Sin conexión — CMMS Pro</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:'DM Sans',sans-serif;background:#0A0F1E;color:#E2EBF8;display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column;gap:16px;padding:32px;text-align:center}
.icon{font-size:4rem;opacity:.5}.title{font-size:1.5rem;font-weight:700}.sub{color:#4B5E7A;font-size:.9rem;max-width:280px;line-height:1.6}
.badge{background:#182030;border:1px solid #1F2D45;padding:8px 16px;border-radius:100px;font-size:.8rem;color:#10B981;margin-top:8px;display:inline-block}
.btn{margin-top:20px;padding:12px 28px;background:#10B981;color:#fff;border:none;border-radius:10px;cursor:pointer;font-size:.95rem;font-weight:600}</style></head>
<body><div class="icon">📡</div>
<div class="title">Sin conexión a internet</div>
<div class="sub">El sistema está funcionando en modo offline. Tus checklists se guardarán localmente y se sincronizarán automáticamente cuando se restaure la conexión.</div>
<span class="badge">🔄 Sincronización automática activa</span>
<button class="btn" onclick="window.history.back()">← Volver</button></body></html>`,
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    );
  }
  return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
}

// ─── COMUNICACIÓN CON CLIENTES ────────────────────────────────────
function notifyClients(message) {
  self.clients.matchAll().then(cs => cs.forEach(c => c.postMessage(message)));
}

// ─── INDEXEDDB HELPERS (para la cola) ────────────────────────────
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('cmms-sync-queue', 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('queue')) {
        const store = db.createObjectStore('queue', { keyPath: 'id', autoIncrement: true });
        store.createIndex('timestamp', 'timestamp');
      }
    };
    req.onsuccess = e => resolve(e.target.result);
    req.onerror   = e => reject(e.target.error);
  });
}

function queueRequest(item) {
  return new Promise(async (resolve, reject) => {
    const db = await openDB();
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').add(item);
    tx.oncomplete = resolve;
    tx.onerror    = e => reject(e.target.error);
  });
}

function getAllPending(db) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction('queue', 'readonly');
    const req = tx.objectStore('queue').getAll();
    req.onsuccess = e => resolve(e.target.result);
    req.onerror   = e => reject(e.target.error);
  });
}

function deleteItem(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('queue', 'readwrite');
    tx.objectStore('queue').delete(id);
    tx.oncomplete = resolve;
    tx.onerror    = e => reject(e.target.error);
  });
}
