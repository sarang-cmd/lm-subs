/**
 * Browser cache helpers for conditional web sync and notification pulls.
 *
 * Stores only authenticated payloads that were already returned to the page
 * (never API keys; web pulls use `includeSecrets=0`). The ETag is always paired
 * with the payload it belongs to so a 304 can be rendered after a reload.
 */

export const WEB_SYNC_CACHE_KEY = "lmsubs_web_sync_cache_v1";
export const WEB_NOTIFICATIONS_CACHE_KEY = "lmsubs_web_notifications_cache_v1";

function resolveStorage(storage) {
  if (storage) return storage;
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // Storage can be blocked by privacy settings
  }
  return null;
}

export function readWebCache(storage, key) {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeWebCache(storage, key, value) {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota exceeded or storage disabled: conditional requests are skipped.
    return false;
  }
}

export function removeWebCache(storage, key) {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(key);
  } catch {
    // Ignore
  }
}

export function loadWebSyncCache(storage, expectedUserId = "") {
  const raw = readWebCache(storage, WEB_SYNC_CACHE_KEY);
  if (!raw || typeof raw.etag !== "string" || !raw.etag) return null;
  if (!raw.data || typeof raw.data !== "object" || !raw.data.user) return null;
  const cacheUserId = String(raw.userId || raw.data.user?.id || "").trim();
  if (expectedUserId && cacheUserId !== expectedUserId) return null;
  return {
    etag: raw.etag,
    data: raw.data,
    userId: cacheUserId,
    savedAt: Number(raw.savedAt) || 0,
  };
}

export function saveWebSyncCache(
  storage,
  { etag = "", data = null, userId = "" } = {}
) {
  if (!etag || !data || typeof data !== "object") return false;
  const cacheUserId = String(userId || data.user?.id || "").trim();
  if (!cacheUserId) return false;
  return writeWebCache(storage, WEB_SYNC_CACHE_KEY, {
    etag: String(etag),
    data,
    userId: cacheUserId,
    savedAt: Date.now(),
  });
}

export function clearWebSyncCache(storage) {
  removeWebCache(storage, WEB_SYNC_CACHE_KEY);
}

export function loadWebNotificationsCache(storage, expectedUserId = "") {
  const raw = readWebCache(storage, WEB_NOTIFICATIONS_CACHE_KEY);
  if (!raw || typeof raw.etag !== "string" || !raw.etag) return null;
  if (!Array.isArray(raw.notifications)) return null;
  const cacheUserId = String(raw.userId || "").trim();
  if (!cacheUserId) return null;
  if (expectedUserId && cacheUserId !== expectedUserId) return null;
  return {
    etag: raw.etag,
    notifications: raw.notifications,
    userId: cacheUserId,
    savedAt: Number(raw.savedAt) || 0,
  };
}

export function saveWebNotificationsCache(
  storage,
  { etag = "", notifications = [], userId = "" } = {}
) {
  if (!etag || !Array.isArray(notifications)) return false;
  const cacheUserId = String(userId || "").trim();
  if (!cacheUserId) return false;
  return writeWebCache(storage, WEB_NOTIFICATIONS_CACHE_KEY, {
    etag: String(etag),
    notifications,
    userId: cacheUserId,
    savedAt: Date.now(),
  });
}

export function clearWebNotificationsCache(storage) {
  removeWebCache(storage, WEB_NOTIFICATIONS_CACHE_KEY);
}
