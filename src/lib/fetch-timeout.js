/**
 * Shared network timeout helper for extension and web fetches.
 *
 * Wraps a fetch call with a hard deadline so a stalled sync, notification poll,
 * release metadata lookup or upload never leaves a request hanging forever.
 */

export function createTimeoutError(timeoutMs) {
  const err = new Error(`Request timed out after ${timeoutMs}ms`);
  err.code = "ETIMEDOUT";
  return err;
}

export async function fetchWithTimeout(
  fetchImpl,
  url,
  init = {},
  timeoutMs = 15000
) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new Error("No fetch implementation available.");
  }

  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;

  const requestPromise = Promise.resolve().then(() =>
    doFetch(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    })
  );

  if (!(timeoutMs > 0) || typeof setTimeout !== "function") {
    return requestPromise;
  }

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Ignore abort errors from custom fetch mocks
      }
      reject(createTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
