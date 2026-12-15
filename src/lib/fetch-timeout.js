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
    const res = await Promise.race([requestPromise, timeoutPromise]);
    // Keep the deadline active while the body is read so a stalled response
    // body cannot hang the caller after headers arrive. All callers consume
    // small JSON or ZIP responses; 204 and 304 replies have no body.
    if (
      res &&
      typeof res.arrayBuffer === "function" &&
      res.body != null &&
      res.status !== 204 &&
      res.status !== 205 &&
      res.status !== 304
    ) {
      const body = await Promise.race([res.arrayBuffer(), timeoutPromise]);
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
