const DB_NAME = 'akbel-offline-db';
const DB_VERSION = 3;
const STORE_NAME = 'sync-queue';
const API_CACHE_STORE = 'api-cache';

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('drafts')) {
        db.createObjectStore('drafts', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(API_CACHE_STORE)) {
        db.createObjectStore(API_CACHE_STORE, { keyPath: 'key' });
      } else if (e.oldVersion < 3) {
        // Remove responses saved before cache keys were bound to an account.
        req.transaction.objectStore(API_CACHE_STORE).clear();
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function serializeBody(body) {
  if (body instanceof FormData) {
    const entries = [];
    for (const [key, value] of body.entries()) {
      entries.push({ key, value });
    }
    return { type: 'FormData', entries };
  } else if (typeof body === 'string') {
    return { type: 'string', value: body };
  } else if (body) {
    return { type: 'json', value: JSON.stringify(body) };
  }
  return null;
}

function deserializeBody(data) {
  if (!data) return null;
  if (data.type === 'FormData') {
    const fd = new FormData();
    for (const entry of data.entries) {
      fd.append(entry.key, entry.value);
    }
    return fd;
  } else if (data.type === 'string') {
    return data.value;
  } else if (data.type === 'json') {
    return data.value;
  }
  return data.value;
}

window.warehouseOfflineQueue = {
  async addRequest(url, options, authValue, accessToken) {
    const db = await openOfflineDb();
    const headersObj = {};
    if (options.headers) {
      const h = options.headers instanceof Headers ? options.headers : new Headers(options.headers);
      h.forEach((value, key) => {
        headersObj[key] = value;
      });
    }
    if (authValue && !headersObj['authorization'] && !headersObj['Authorization']) {
      headersObj['Authorization'] = authValue;
    }
    if (authValue && !headersObj['x-warehouse-authorization'] && !headersObj['X-Warehouse-Authorization']) {
      headersObj['X-Warehouse-Authorization'] = authValue;
    }
    if (accessToken && !headersObj['x-warehouse-access']) {
      headersObj['x-warehouse-access'] = accessToken;
    }

    if (options.idempotencyKey && !headersObj['idempotency-key']) {
      headersObj['idempotency-key'] = options.idempotencyKey;
    }
    if (typeof options.body === 'string' && !headersObj['content-type']) {
      headersObj['content-type'] = 'application/json';
    }

    const serializedBody = await serializeBody(options.body);

    const record = {
      url,
      method: options.method || 'GET',
      headers: headersObj,
      bodyData: serializedBody,
      timestamp: Date.now(),
      attempts: 0,
      lastError: null,
      status: 'pending',
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.add(record);
      tx.oncomplete = () => {
        window.dispatchEvent(new CustomEvent('warehouse-offline-saved'));
        resolve(req.result);
      };
      tx.onabort = () => reject(tx.error || req.error || new Error("Oflayn yozuv saqlanmadi"));
    });
  },

  async getPendingRequests() {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },

  async removeRequest(id) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },

  async updateRequest(id, patch) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const current = getReq.result;
        if (!current) {
          resolve();
          return;
        }
        const req = store.put({ ...current, ...patch });
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
  },

  async setDraft(key, data) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', 'readwrite');
      const store = tx.objectStore('drafts');
      const req = store.put({ key, data, updatedAt: Date.now() });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },

  async getDraft(key) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', 'readonly');
      const store = tx.objectStore('drafts');
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result ? req.result.data : null);
      req.onerror = () => reject(req.error);
    });
  },

  async clearDraft(key) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', 'readwrite');
      const store = tx.objectStore('drafts');
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },

  async setCachedGet(key, data) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(API_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(API_CACHE_STORE);
      const req = store.put({ key, data, updatedAt: Date.now() });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },

  async getCachedGet(key, maxAgeMs = 5 * 60 * 1000) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(API_CACHE_STORE, 'readonly');
      const store = tx.objectStore(API_CACHE_STORE);
      const req = store.get(key);
      req.onsuccess = () => {
        const record = req.result;
        if (!record) {
          resolve(null);
          return;
        }
        if (maxAgeMs > 0 && Date.now() - Number(record.updatedAt || 0) > maxAgeMs) {
          resolve(null);
          return;
        }
        resolve(record.data ?? null);
      };
      req.onerror = () => reject(req.error);
    });
  },

  async purgeExpiredCache(maxAgeMs = 24 * 60 * 60 * 1000) {
    const db = await openOfflineDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(API_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(API_CACHE_STORE);
      const req = store.getAll();
      req.onsuccess = async () => {
        const items = Array.isArray(req.result) ? req.result : [];
        const expired = items.filter((entry) => Date.now() - Number(entry.updatedAt || 0) > maxAgeMs);
        for (const entry of expired) {
          store.delete(entry.key);
        }
        resolve(expired.length);
      };
      req.onerror = () => reject(req.error);
    });
  },
  
  isSyncing: false,
  async syncPendingRequests() {
    if (!navigator.onLine || this.isSyncing) return;
    
    this.isSyncing = true;
    let pending = [];
    let successCount = 0;
    try {
      pending = (await this.getPendingRequests()).filter((entry) => entry.status !== 'rejected');
      if (pending.length === 0) return;
      window.dispatchEvent(new CustomEvent('warehouse-sync-start', { detail: { count: pending.length } }));
      for (const req of pending) {
        try {
          const body = deserializeBody(req.bodyData);
          const fetchOptions = {
            method: req.method,
            headers: req.headers,
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
          };
          const response = await fetch(req.url, fetchOptions);
          if (response.ok) {
            await this.removeRequest(req.id);
            successCount++;
          } else {
            const needsLogin = response.status === 401 || response.type === 'opaqueredirect';
            const rejected = [400, 403, 404, 409, 422].includes(response.status);
            await this.updateRequest(req.id, {
              attempts: Number(req.attempts || 0) + 1,
              lastError: needsLogin ? 'Kirish talab qilinadi' : `HTTP ${response.status}`,
              lastAttemptAt: Date.now(),
              status: rejected ? 'rejected' : 'retrying',
            });
            if (!rejected) break;
          }
        } catch (err) {
          await this.updateRequest(req.id, {
            attempts: Number(req.attempts || 0) + 1,
            lastError: err?.message || 'unknown',
            lastAttemptAt: Date.now(),
            status: 'retrying',
          });
          console.error('Oflayn sinxronizatsiya xatosi:', err);
          break;
        }
      }
    } finally {
      this.isSyncing = false;
      window.dispatchEvent(new CustomEvent('warehouse-sync-end', { detail: { successCount, totalCount: pending.length } }));
    }
  }
};

window.addEventListener('online', () => {
  window.warehouseOfflineQueue.syncPendingRequests();
});

document.addEventListener('DOMContentLoaded', () => {
  const container = document.createElement('div');
  container.id = 'offline-indicator';
  container.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#9f1239;color:#fff;text-align:center;padding:8px;font-size:14px;z-index:9999;display:none;box-shadow:0 4px 6px rgba(0,0,0,0.1);font-family:sans-serif;';
  document.body.prepend(container);

  function updateIndicator() {
    if (!navigator.onLine) {
      container.style.display = 'block';
      container.style.background = '#9f1239';
      window.warehouseOfflineQueue.getPendingRequests().then(pending => {
        if (pending.length > 0) {
          container.textContent = `Siz oflaynsiz. Tarmoq yo'q. (Kutilayotgan so'rovlar: ${pending.length} ta)`;
        } else {
          container.textContent = `Siz oflaynsiz. Tarmoq yo'q.`;
        }
      });
    } else {
      window.warehouseOfflineQueue.getPendingRequests().then(pending => {
        if (pending.length > 0) {
          container.style.display = 'block';
          container.style.background = '#9a6700';
          const rejected = pending.filter((entry) => entry.status === 'rejected').length;
          const waiting = pending.length - rejected;
          container.textContent = rejected
            ? `${rejected} ta yozuv server tomonidan rad etildi va brauzerda saqlandi. ${waiting} ta yozuv kutilmoqda.`
            : `${waiting} ta yozuv server tasdig'ini kutmoqda.`;
        } else {
          container.style.display = 'none';
        }
      });
    }
  }

  window.addEventListener('online', updateIndicator);
  window.addEventListener('offline', updateIndicator);
  window.addEventListener('warehouse-sync-end', updateIndicator);
  window.addEventListener('warehouse-offline-saved', updateIndicator);
  
  updateIndicator();
  window.warehouseOfflineQueue.syncPendingRequests();
  window.warehouseOfflineQueue.purgeExpiredCache().catch(() => {});
  setInterval(() => {
    if (navigator.onLine) {
      window.warehouseOfflineQueue.syncPendingRequests();
    }
  }, 30000);
});
