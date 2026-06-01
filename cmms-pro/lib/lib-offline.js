// ============================================================
//  CMMS Pro — Módulo Offline + Sync (lib/offline.js)
//  Importar en technician/app.html
//  Gestiona: IndexedDB local, banner offline, SW registration,
//            cola de pendientes, sync automático al reconectar
// ============================================================

const DB_NAME    = 'cmms-offline';
const DB_VERSION = 2;
const STORES     = {
  PENDING_RESPONSES: 'pending_responses',  // Respuestas sin sincronizar
  WORK_ORDERS:       'work_orders_cache',  // OTs cacheadas para offline
  CHECKLIST_ITEMS:   'items_cache',        // Ítems de checklist
  SYNC_LOG:          'sync_log',           // Historial de syncs
};

// ════════════════════════════════════════════════════════════
//  CLASE PRINCIPAL
// ════════════════════════════════════════════════════════════
class CMMSOfflineManager {
  constructor() {
    this.db          = null;
    this.isOnline    = navigator.onLine;
    this.syncInProgress = false;
    this.listeners   = {};
    this.supabase    = null; // Se inyecta desde app.html
  }

  // ── INICIALIZACIÓN ──────────────────────────────────────
  async init(supabaseClient) {
    this.supabase = supabaseClient;
    this.db       = await this._openDB();

    this._setupNetworkListeners();
    this._injectOfflineBanner();
    await this._registerServiceWorker();
    await this._updateBanner();

    // Escuchar mensajes del SW (ej: SYNC_COMPLETE)
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', e => this._handleSWMessage(e));
    }

    console.log('[Offline] Manager iniciado. Online:', this.isOnline);
    return this;
  }

  // ── ABRIR INDEXEDDB ─────────────────────────────────────
  _openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = e => {
        const db = e.target.result;

        // Cola de respuestas pendientes
        if (!db.objectStoreNames.contains(STORES.PENDING_RESPONSES)) {
          const s = db.createObjectStore(STORES.PENDING_RESPONSES, { keyPath: 'local_id', autoIncrement: true });
          s.createIndex('execution_id', 'execution_id');
          s.createIndex('synced',       'synced');
          s.createIndex('timestamp',    'timestamp');
        }
        // Cache de OTs (para mostrar sin conexión)
        if (!db.objectStoreNames.contains(STORES.WORK_ORDERS)) {
          db.createObjectStore(STORES.WORK_ORDERS, { keyPath: 'id' });
        }
        // Cache de ítems de checklist
        if (!db.objectStoreNames.contains(STORES.CHECKLIST_ITEMS)) {
          const s = db.createObjectStore(STORES.CHECKLIST_ITEMS, { keyPath: 'id' });
          s.createIndex('template_id', 'template_id');
        }
        // Log de sincronizaciones
        if (!db.objectStoreNames.contains(STORES.SYNC_LOG)) {
          db.createObjectStore(STORES.SYNC_LOG, { keyPath: 'id', autoIncrement: true });
        }
      };

      req.onsuccess = e => resolve(e.target.result);
      req.onerror   = e => reject(e.target.error);
    });
  }

  // ── GUARDAR OTs EN CACHÉ LOCAL ───────────────────────────
  async cacheWorkOrders(workOrders) {
    const tx = this.db.transaction(STORES.WORK_ORDERS, 'readwrite');
    const st = tx.objectStore(STORES.WORK_ORDERS);
    for (const wo of workOrders) {
      st.put({ ...wo, cached_at: Date.now() });
    }
    return this._txPromise(tx);
  }

  async getCachedWorkOrders() {
    return this._getAll(STORES.WORK_ORDERS);
  }

  // ── GUARDAR ÍTEMS EN CACHÉ ───────────────────────────────
  async cacheChecklistItems(items) {
    const tx = this.db.transaction(STORES.CHECKLIST_ITEMS, 'readwrite');
    const st = tx.objectStore(STORES.CHECKLIST_ITEMS);
    for (const item of items) st.put(item);
    return this._txPromise(tx);
  }

  async getCachedItems(templateId) {
    return new Promise((resolve, reject) => {
      const tx  = this.db.transaction(STORES.CHECKLIST_ITEMS, 'readonly');
      const idx = tx.objectStore(STORES.CHECKLIST_ITEMS).index('template_id');
      const req = idx.getAll(templateId);
      req.onsuccess = e => resolve(e.target.result.sort((a,b) => a.order_index - b.order_index));
      req.onerror   = e => reject(e.target.error);
    });
  }

  // ── GUARDAR RESPUESTA OFFLINE ────────────────────────────
  async saveResponseOffline(executionId, item, value, photoUrl = null) {
    const record = {
      execution_id:  executionId,
      item_id:       item.id,
      item_type:     item.item_type,
      is_predictive: item.is_predictive,
      description:   item.description,
      unit:          item.unit,
      value_numeric: item.item_type === 'numeric'  ? parseFloat(value) : null,
      value_bool:    item.item_type === 'check'    ? Boolean(value)    : null,
      value_text:    item.item_type === 'text'     ? String(value)     : null,
      photo_url:     photoUrl,
      recorded_at:   new Date().toISOString(),
      synced:        0,        // 0 = pendiente, 1 = sincronizado
      timestamp:     Date.now(),
    };

    const tx     = this.db.transaction(STORES.PENDING_RESPONSES, 'readwrite');
    const result = await new Promise((res, rej) => {
      const req = tx.objectStore(STORES.PENDING_RESPONSES).add(record);
      req.onsuccess = e => res({ ...record, local_id: e.target.result });
      req.onerror   = e => rej(e.target.error);
    });

    await this._updateBanner();
    return result;
  }

  // ── CONTAR PENDIENTES ────────────────────────────────────
  async countPending() {
    return new Promise((resolve, reject) => {
      const tx  = this.db.transaction(STORES.PENDING_RESPONSES, 'readonly');
      const idx = tx.objectStore(STORES.PENDING_RESPONSES).index('synced');
      const req = idx.count(IDBKeyRange.only(0));
      req.onsuccess = e => resolve(e.target.result);
      req.onerror   = e => reject(e.target.error);
    });
  }

  // ── SINCRONIZAR CON SUPABASE ─────────────────────────────
  async syncPendingResponses() {
    if (!this.isOnline || this.syncInProgress || !this.supabase) return { synced: 0, failed: 0 };
    this.syncInProgress = true;
    this._emit('sync-start');

    const pending = await this._getPendingResponses();
    let synced = 0, failed = 0;
    const errors = [];

    for (const record of pending) {
      try {
        const payload = {
          execution_id:     record.execution_id,
          item_id:          record.item_id,
          recorded_at:      record.recorded_at,
          out_of_threshold: false,
          value_numeric:    record.value_numeric,
          value_bool:       record.value_bool,
          value_text:       record.value_text,
          photo_url:        record.photo_url,
        };

        const { error } = await this.supabase
          .from('checklist_responses')
          .upsert(payload, { onConflict: 'execution_id,item_id' });

        if (error) throw error;

        // Marcar como sincronizado
        await this._markSynced(record.local_id);

        // Disparar lectura predictiva si aplica
        if (record.is_predictive && record.item_type === 'numeric' && record.value_numeric !== null) {
          await this._insertPredictiveReading(record);
        }

        synced++;
      } catch (err) {
        console.error('[Offline] Sync error:', err.message);
        errors.push({ id: record.local_id, error: err.message });
        failed++;
      }
    }

    // Log de sync
    if (synced > 0 || failed > 0) {
      await this._logSync({ synced, failed, errors, timestamp: new Date().toISOString() });
    }

    this.syncInProgress = false;
    await this._updateBanner();
    this._emit('sync-complete', { synced, failed });
    return { synced, failed };
  }

  async _insertPredictiveReading(record) {
    // Obtener asset_id desde la ejecución
    const { data: exec } = await this.supabase
      .from('work_order_executions')
      .select('work_orders(asset_id)')
      .eq('id', record.execution_id)
      .single();
    if (!exec?.work_orders?.asset_id) return;

    await this.supabase.from('predictive_readings').insert({
      asset_id:       exec.work_orders.asset_id,
      execution_id:   record.execution_id,
      parameter_name: record.description,
      value:          record.value_numeric,
      unit:           record.unit,
      recorded_at:    record.recorded_at,
      source:         'checklist',
    });
  }

  // ── BANNER OFFLINE UI ────────────────────────────────────
  _injectOfflineBanner() {
    if (document.getElementById('offline-banner')) return;

    const banner = document.createElement('div');
    banner.id = 'offline-banner';
    banner.style.cssText = `
      position: fixed; top: 0; left: 0; right: 0; z-index: 9999;
      padding: 10px 20px;
      display: flex; align-items: center; gap: 12px; justify-content: space-between;
      font-family: 'DM Sans', sans-serif; font-size: .86rem; font-weight: 500;
      transform: translateY(-100%); transition: transform .3s ease;
      box-shadow: 0 4px 20px rgba(0,0,0,.4);
    `;
    banner.innerHTML = `
      <div id="ob-content" style="display:flex;align-items:center;gap:10px;">
        <span id="ob-icon" style="font-size:1.1rem;">📡</span>
        <span id="ob-text">Modo offline — Datos guardados localmente</span>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">
        <span id="ob-badge" style="font-size:.75rem;padding:3px 10px;border-radius:100px;font-weight:700;"></span>
        <button id="ob-sync" style="background:rgba(255,255,255,.15);border:none;color:inherit;padding:5px 12px;border-radius:6px;cursor:pointer;font-size:.8rem;font-weight:600;" onclick="window.offlineManager?.syncPendingResponses()">↻ Sincronizar</button>
      </div>
    `;
    document.body.prepend(banner);
    this._bannerEl = banner;
  }

  async _updateBanner() {
    if (!this._bannerEl) return;
    const pending = await this.countPending();
    const isOffline = !this.isOnline;

    const showBanner = isOffline || pending > 0;

    if (isOffline) {
      this._bannerEl.style.background = '#1C0808';
      this._bannerEl.style.color      = '#FCA5A5';
      this._bannerEl.style.borderBottom = '1px solid #7F1D1D';
      document.getElementById('ob-icon').textContent = '📡';
      document.getElementById('ob-text').textContent = 'Sin conexión — Los datos se guardan localmente';
    } else if (pending > 0) {
      this._bannerEl.style.background = '#1C1808';
      this._bannerEl.style.color      = '#FCD34D';
      this._bannerEl.style.borderBottom = '1px solid #78350F';
      document.getElementById('ob-icon').textContent = '🔄';
      document.getElementById('ob-text').textContent = `Sincronizando ${pending} respuesta${pending>1?'s':''}...`;
    } else {
      this._bannerEl.style.background = '#051510';
      this._bannerEl.style.color      = '#34D399';
      this._bannerEl.style.borderBottom = '1px solid #065F46';
      document.getElementById('ob-icon').textContent = '✓';
      document.getElementById('ob-text').textContent = 'Sincronizado — Todo al día';
    }

    const badge = document.getElementById('ob-badge');
    if (pending > 0) {
      badge.textContent = `${pending} pendiente${pending>1?'s':''}`;
      badge.style.background = isOffline ? '#7F1D1D' : '#78350F';
      badge.style.color      = isOffline ? '#FCA5A5' : '#FCD34D';
    } else {
      badge.textContent = '';
    }

    const syncBtn = document.getElementById('ob-sync');
    if (syncBtn) syncBtn.style.display = isOffline ? 'none' : (pending > 0 ? '' : 'none');

    this._bannerEl.style.transform = showBanner ? 'translateY(0)' : 'translateY(-100%)';

    // Auto-ocultar banner de "sincronizado" tras 3 seg
    if (!isOffline && pending === 0 && showBanner) {
      clearTimeout(this._hideTimer);
      this._hideTimer = setTimeout(() => {
        if (this._bannerEl) this._bannerEl.style.transform = 'translateY(-100%)';
      }, 3000);
    }
  }

  // ── SERVICE WORKER REGISTRATION ──────────────────────────
  async _registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      console.warn('[Offline] Service Worker no soportado en este navegador');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      console.log('[SW] Registrado:', reg.scope);

      // Listener para actualizaciones del SW
      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        newWorker?.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            this._showUpdateToast();
          }
        });
      });
    } catch (err) {
      console.error('[SW] Error de registro:', err);
    }
  }

  _showUpdateToast() {
    const toast = document.createElement('div');
    toast.style.cssText = 'position:fixed;bottom:80px;left:50%;transform:translateX(-50%);background:#182030;border:1px solid #1F2D45;color:#E2EBF8;padding:12px 20px;border-radius:10px;font-size:.85rem;z-index:9999;display:flex;gap:12px;align-items:center;box-shadow:0 8px 32px #00000060;';
    toast.innerHTML = `<span>🆕 Nueva versión disponible</span><button onclick="window.location.reload()" style="background:#00C8FF;color:#000;border:none;padding:5px 12px;border-radius:6px;cursor:pointer;font-weight:700;font-size:.8rem;">Actualizar</button>`;
    document.body.appendChild(toast);
  }

  // ── PUSH NOTIFICATIONS (suscripción) ─────────────────────
  async subscribeToPush(vapidPublicKey) {
    if (!('PushManager' in window)) { console.warn('[Push] No soportado'); return null; }
    const reg = await navigator.serviceWorker.ready;
    try {
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
      console.log('[Push] Suscripción OK:', sub.endpoint);
      return sub;
    } catch (err) {
      console.warn('[Push] No se pudo suscribir:', err.message);
      return null;
    }
  }

  // ── NETWORK LISTENERS ────────────────────────────────────
  _setupNetworkListeners() {
    window.addEventListener('online', async () => {
      this.isOnline = true;
      console.log('[Offline] Conexión restaurada. Iniciando sync...');
      await this._updateBanner();
      const result = await this.syncPendingResponses();
      if (result.synced > 0) {
        this._emit('connection-restored', result);
      }
    });

    window.addEventListener('offline', async () => {
      this.isOnline = false;
      console.log('[Offline] Conexión perdida. Modo offline activado.');
      await this._updateBanner();
      this._emit('went-offline');
    });
  }

  _handleSWMessage(event) {
    if (event.data?.type === 'SYNC_COMPLETE') {
      this._emit('sync-complete', { synced: event.data.count, failed: 0 });
      this._updateBanner();
    }
  }

  // ── EVENTOS INTERNOS ─────────────────────────────────────
  on(event, handler)     { if (!this.listeners[event]) this.listeners[event] = []; this.listeners[event].push(handler); }
  _emit(event, data = {}) { (this.listeners[event] || []).forEach(h => h(data)); }

  // ── IDB HELPERS ──────────────────────────────────────────
  _txPromise(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror    = e => reject(e.target.error);
    });
  }

  _getAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx  = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = e => resolve(e.target.result);
      req.onerror   = e => reject(e.target.error);
    });
  }

  _getPendingResponses() {
    return new Promise((resolve, reject) => {
      const tx  = this.db.transaction(STORES.PENDING_RESPONSES, 'readonly');
      const idx = tx.objectStore(STORES.PENDING_RESPONSES).index('synced');
      const req = idx.getAll(IDBKeyRange.only(0));
      req.onsuccess = e => resolve(e.target.result);
      req.onerror   = e => reject(e.target.error);
    });
  }

  _markSynced(localId) {
    return new Promise((resolve, reject) => {
      const tx  = this.db.transaction(STORES.PENDING_RESPONSES, 'readwrite');
      const st  = tx.objectStore(STORES.PENDING_RESPONSES);
      const req = st.get(localId);
      req.onsuccess = e => {
        const rec = e.target.result;
        if (rec) { rec.synced = 1; st.put(rec); }
      };
      tx.oncomplete = resolve;
      tx.onerror    = e => reject(e.target.error);
    });
  }

  _logSync(entry) {
    const tx = this.db.transaction(STORES.SYNC_LOG, 'readwrite');
    tx.objectStore(STORES.SYNC_LOG).add(entry);
    return this._txPromise(tx);
  }
}

// ─── UTILIDAD VAPID ──────────────────────────────────────────────
function urlBase64ToUint8Array(base64String) {
  const padding  = '='.repeat((4 - base64String.length % 4) % 4);
  const base64   = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData  = atob(base64);
  return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
}

// ─── EXPORT ──────────────────────────────────────────────────────
export const offlineManager = new CMMSOfflineManager();

// Hacer accesible desde la consola para debug
window.offlineManager = offlineManager;

/* ================================================================
   INTEGRACIÓN EN technician/app.html
   Agregar en el <script type="module">:
   ================================================================

import { offlineManager } from '../lib/offline.js';

// En init():
await offlineManager.init(supabase);

// Al cargar OTs (sustituye el fetch de Supabase):
async function loadWorkOrders() {
  let orders;
  if (!navigator.onLine) {
    orders = await offlineManager.getCachedWorkOrders();
    showToast('📡 Mostrando datos en caché', 'warn');
  } else {
    const { data } = await supabase.from('work_orders').select('...');
    orders = data || [];
    await offlineManager.cacheWorkOrders(orders);  // ← cachear
  }
  state.workOrders = orders;
  renderView();
}

// Al cargar ítems de checklist:
async function openChecklist(wo) {
  let items;
  if (!navigator.onLine) {
    items = await offlineManager.getCachedItems(wo.checklist_templates?.id);
  } else {
    const { data } = await supabase.from('checklist_items').select('*')...;
    items = data || [];
    await offlineManager.cacheChecklistItems(items);  // ← cachear
  }
  state.items = items;
  ...
}

// Al guardar respuesta (en saveResponse()):
if (!navigator.onLine) {
  await offlineManager.saveResponseOffline(executionId, item, value, photoUrl);
  showToast('💾 Guardado localmente — se sincronizará al reconectar', 'warn');
  return;
}

// Escuchar eventos de sincronización:
offlineManager.on('sync-complete', ({ synced, failed }) => {
  if (synced > 0) showToast(`✅ ${synced} respuesta${synced>1?'s':''} sincronizada${synced>1?'s':''}`, 'ok');
  if (failed > 0) showToast(`⚠ ${failed} no pudieron sincronizarse`, 'warn');
});
offlineManager.on('went-offline', () => showToast('📡 Sin conexión — modo offline', 'warn'));
offlineManager.on('connection-restored', () => showToast('🌐 Conexión restaurada', 'ok'));

================================================================ */
