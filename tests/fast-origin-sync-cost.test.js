import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createSyncApp, buildWeakEtag, ifNoneMatchMatches } from "../server/app.js";
import { createDatabaseClient } from "../server/db.js";
import {
  CLOUD_SYNC_PERIOD_MINUTES,
  UPDATE_CHECK_PERIOD_MINUTES,
  buildReleaseZipCandidates,
  createRuntimeDispatcher,
  hashSyncPayload,
  installBackgroundAutomation,
  planCloudSyncPush,
  refreshCloudSyncPushState,
  resolveReleaseZipUrl,
} from "../src/background/service-worker.js";
import { ALARM_NAMES, RUNTIME_MESSAGE } from "../src/config/selectors.js";
import { fetchWithTimeout } from "../src/lib/fetch-timeout.js";
import {
  DEFAULT_CLOUD_SYNC_PROFILE,
  getCloudSyncProfile,
  getSecretApiKeysMap,
  getSettings,
  getSubtitleCacheList,
  normalizeCloudSyncPushState,
  saveCloudSyncProfile,
  saveSettings,
  setApiKey,
  setSecretCloudSyncToken,
} from "../src/lib/storage.js";
import { buildUnifiedStatsReport } from "../src/lib/stats-model.js";
import {
  clearWebNotificationsCache,
  clearWebSyncCache,
  loadWebNotificationsCache,
  loadWebSyncCache,
  saveWebNotificationsCache,
  saveWebSyncCache,
  WEB_NOTIFICATIONS_CACHE_KEY,
  WEB_SYNC_CACHE_KEY,
} from "../src/lib/web-sync-cache.js";

function createMemoryStorage() {
  const data = {};
  return {
    data,
    async get(key) {
      if (typeof key === "string") return { [key]: data[key] };
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) out[k] = data[k];
        return out;
      }
      return { ...data };
    },
    async set(obj) {
      Object.assign(data, obj);
    },
  };
}

function createLocalStorageMock() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function invokeDispatcher(dispatcher, msg, sender = { tab: { id: 7 } }) {
  return new Promise((resolve) => {
    dispatcher(msg, sender, (res) => resolve(res));
  });
}

function authHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function signup(app, email, password = "correct-horse-battery") {
  const res = await app.request("http://localhost/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, name: "Test User" }),
  });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.ok, true);
  return json.token;
}

async function createTestApp() {
  const db = await createDatabaseClient({ inMemory: true });
  const app = createSyncApp({
    dbPromise: Promise.resolve(db),
    encryptionSecret: "e2e-test-secret-material-for-lm-subs-fast-origin",
  });
  return { db, app };
}

function createRoutedFetch(app, options = {}) {
  const requests = [];
  const serverPrefix = options.serverPrefix || "https://sync.test";
  const fetchImpl = async (url, init = {}) => {
    const rawUrl = String(url);
    if (!rawUrl.startsWith(serverPrefix)) {
      requests.push({
        url: rawUrl,
        method: String(init.method || "GET").toUpperCase(),
        headers: init.headers || {},
        bodyText: typeof init.body === "string" ? init.body : "",
        status: 404,
        external: true,
      });
      return new Response("{}", { status: 404 });
    }
    const res = await app.request(rawUrl, init);
    const headers = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    requests.push({
      url: rawUrl,
      path: new URL(rawUrl).pathname + new URL(rawUrl).search,
      method: String(init.method || "GET").toUpperCase(),
      headers: init.headers || {},
      bodyText: typeof init.body === "string" ? init.body : "",
      status: res.status,
      etag: headers.etag || "",
      external: false,
    });
    return res;
  };
  return { fetchImpl, requests };
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return String(value);
  }
  return "";
}

test("weak ETag helpers compare weak tags and If-None-Match lists", () => {
  const a = buildWeakEtag("sync-pull", { userId: "u1", subtitleCount: 0 });
  const b = buildWeakEtag("sync-pull", { userId: "u2", subtitleCount: 0 });
  assert.match(a, /^W\/"[0-9a-f]{32}"$/);
  assert.notEqual(a, b);
  assert.ok(ifNoneMatchMatches(a, a));
  assert.ok(ifNoneMatchMatches(`"other", ${a}`, a));
  assert.ok(ifNoneMatchMatches("*", a));
  assert.ok(ifNoneMatchMatches(a.replace(/^W\//, ""), a), "strong form matches weak tag");
  assert.equal(ifNoneMatchMatches('W/"deadbeef"', a), false);
  assert.equal(ifNoneMatchMatches("", a), false);
});

test("Sync pull ETag is per-user, changes with data, includeSecrets and preserves zeros", async () => {
  const { db, app } = await createTestApp();
  try {
    const alice = await signup(app, "etag-alice@lmsubs.dev");
    const bob = await signup(app, "etag-bob@lmsubs.dev");

    const first = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice),
    });
    assert.equal(first.status, 200);
    const aliceEtag = first.headers.get("etag");
    assert.match(aliceEtag, /^W\/"/);
    assert.equal(first.headers.get("cache-control"), "private, no-cache");
    assert.match(first.headers.get("vary"), /Authorization/);
    assert.notEqual(first.headers.get("vary"), "*");

    const preflight = await app.request("http://localhost/api/sync/pull", {
      method: "OPTIONS",
      headers: {
        Origin: "https://lm-subs.vercel.app",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,if-none-match",
      },
    });
    assert.ok(preflight.status === 204 || preflight.status === 200);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "https://lm-subs.vercel.app"
    );
    assert.match(preflight.headers.get("access-control-allow-headers") || "", /If-None-Match/i);
    assert.match(preflight.headers.get("access-control-expose-headers") || "", /ETag/i);

    const notModified = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": aliceEtag }),
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("etag"), aliceEtag);
    assert.equal(notModified.headers.get("cache-control"), "private, no-cache");
    assert.equal(await notModified.text(), "");

    const legacy = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice),
    });
    assert.equal(legacy.status, 200, "old clients without If-None-Match keep working");

    const secretsFirst = await app.request("http://localhost/api/sync/pull?includeSecrets=1", {
      headers: authHeaders(alice),
    });
    const secretsEtag = secretsFirst.headers.get("etag");
    assert.notEqual(secretsEtag, aliceEtag, "includeSecrets changes the tag");
    const secrets304 = await app.request("http://localhost/api/sync/pull?includeSecrets=1", {
      headers: authHeaders(alice, { "If-None-Match": secretsEtag }),
    });
    assert.equal(secrets304.status, 304);

    const bobFirst = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(bob),
    });
    const bobEtag = bobFirst.headers.get("etag");
    assert.notEqual(bobEtag, aliceEtag, "tags are per user");
    const bobWithAliceTag = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(bob, { "If-None-Match": aliceEtag }),
    });
    assert.equal(bobWithAliceTag.status, 200);

    // Push zero-valued rows and settings and check the tag changes once
    const pushBody = {
      settings: { primaryProvider: "groq", fontSize: "medium" },
      apiKeys: { groq: "gsk_etag_same_key_1111" },
      subtitles: [
        {
          cacheKey: "artifact:zero-row",
          artifactId: "zero-row",
          title: "Zero Row",
          language: "en",
          provider: "groq",
          spokenSeconds: 0,
          latencyMs: 0,
          cues: [{ startSec: 0, endSec: 0, text: "Zero duration." }],
        },
      ],
    };
    const push1 = await app.request("http://localhost/api/sync/push", {
      method: "POST",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify(pushBody),
    });
    assert.equal(push1.status, 200);

    const afterPush = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice),
    });
    assert.equal(afterPush.status, 200);
    const afterPushEtag = afterPush.headers.get("etag");
    assert.notEqual(afterPushEtag, aliceEtag);
    const pulled = await afterPush.json();
    assert.equal(pulled.subtitles.length, 1);
    assert.equal(pulled.subtitles[0].latencyMs, 0, "zero latency is preserved");
    assert.equal(pulled.subtitles[0].spokenSeconds, 0, "zero spoken seconds is preserved");

    // Identical settings, keys and subtitles do not bump the ETag
    const push2 = await app.request("http://localhost/api/sync/push", {
      method: "POST",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify(pushBody),
    });
    assert.equal(push2.status, 200);
    const afterSame = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": afterPushEtag }),
    });
    assert.equal(afterSame.status, 304, "repeat push keeps the ETag stable");

    // Same preferences keep the tag; changing preferences changes it
    const prefsSame = await app.request("http://localhost/api/sync/preferences", {
      method: "PUT",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        syncPreferences: { syncApiKeys: true, syncTranscripts: true, syncSettings: true },
      }),
    });
    assert.equal(prefsSame.status, 200);
    const stillSame = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": afterPushEtag }),
    });
    assert.equal(stillSame.status, 304);

    const prefsChanged = await app.request("http://localhost/api/sync/preferences", {
      method: "PUT",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        syncPreferences: { syncApiKeys: true, syncTranscripts: true, syncSettings: false },
        purgeDisabled: true,
      }),
    });
    assert.equal(prefsChanged.status, 200);
    const afterPrefs = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice),
    });
    const afterPrefsEtag = afterPrefs.headers.get("etag");
    assert.notEqual(afterPrefsEtag, afterPushEtag, "purge and preference change update the tag");

    // Stats route keeps zero-valued rows without throwing (before the cue edit)
    const statsRes = await app.request("http://localhost/api/stats", {
      headers: authHeaders(alice),
    });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.totals.videosCaptioned, 1);
    assert.equal(stats.recentTranscripts[0].latencyMs, 0);
    assert.equal(stats.recentTranscripts[0].spokenSeconds, 0);
    assert.equal(stats.totals.spokenMinutes, 0);
    assert.equal(statsRes.headers.get("cache-control"), "private, no-store");

    // Cue edit changes the tag
    const editRes = await app.request("http://localhost/api/sync/subtitle", {
      method: "PUT",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        cacheKey: "artifact:zero-row",
        title: "Zero Row Edited",
        language: "en",
        cues: [{ startSec: 0, endSec: 1, text: "Edited cue." }],
      }),
    });
    assert.equal(editRes.status, 200);
    const afterEdit = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": afterPrefsEtag }),
    });
    assert.equal(afterEdit.status, 200);
    const afterEditJson = await afterEdit.json();
    assert.equal(afterEditJson.subtitles[0].latencyMs, 0);
    const afterEditEtag = afterEdit.headers.get("etag");

    // Deleting a transcript changes the ETag and invalidates the old tag
    const deleteRes = await app.request("http://localhost/api/sync/push", {
      method: "POST",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify({ deletedCacheKeys: ["artifact:zero-row"] }),
    });
    assert.equal(deleteRes.status, 200);
    const afterDelete = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": afterEditEtag }),
    });
    assert.equal(afterDelete.status, 200);
    assert.notEqual(afterDelete.headers.get("etag"), afterEditEtag);
    const afterDeleteJson = await afterDelete.json();
    assert.equal(afterDeleteJson.subtitles.length, 0);
    const afterDeleteEtag = afterDelete.headers.get("etag");

    // Account fields returned by the pull are part of the ETag
    await db.query("UPDATE lmsubs_users SET name = $1 WHERE email = $2", [
      "Alice Renamed",
      "etag-alice@lmsubs.dev",
    ]);
    const afterRename = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": afterDeleteEtag }),
    });
    assert.equal(afterRename.status, 200, "an account name change invalidates the pull tag");
    assert.equal((await afterRename.json()).user.name, "Alice Renamed");
    const renamedEtag = afterRename.headers.get("etag");
    const renamedCached = await app.request("http://localhost/api/sync/pull?includeSecrets=0", {
      headers: authHeaders(alice, { "If-None-Match": renamedEtag }),
    });
    assert.equal(renamedCached.status, 304);

    // Version fallback is publicly cacheable
    const versionRes = await app.request("http://localhost/api/version");
    assert.equal(versionRes.status, 200);
    assert.equal(
      versionRes.headers.get("cache-control"),
      "public, s-maxage=300, stale-while-revalidate=3600"
    );
  } finally {
    await db.close();
  }
});

test("Notification ETag revalidates and changes on new, read and cleared notifications", async () => {
  const { db, app } = await createTestApp();
  try {
    const alice = await signup(app, "notif-etag@lmsubs.dev");
    const bob = await signup(app, "notif-bob@lmsubs.dev");

    const push = async (cacheKey, title) => {
      const res = await app.request("http://localhost/api/sync/push", {
        method: "POST",
        headers: authHeaders(alice, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          subtitles: [
            {
              cacheKey,
              artifactId: cacheKey,
              title,
              cues: [{ startSec: 0, endSec: 2, text: "Hello there." }],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
    };

    await push("artifact:n1", "First Overview");
    const first = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(alice),
    });
    assert.equal(first.status, 200);
    const etag1 = first.headers.get("etag");
    assert.match(etag1, /^W\/"/);
    assert.equal(first.headers.get("cache-control"), "private, no-cache");

    const cached = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(alice, { "If-None-Match": etag1 }),
    });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get("etag"), etag1);
    assert.equal(await cached.text(), "");

    const bobRes = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(bob),
    });
    assert.notEqual(bobRes.headers.get("etag"), etag1, "notification tags are per user");

    await push("artifact:n2", "Second Overview");
    const afterNew = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(alice, { "If-None-Match": etag1 }),
    });
    assert.equal(afterNew.status, 200);
    const etag2 = afterNew.headers.get("etag");
    assert.notEqual(etag2, etag1);

    const markRead = await app.request("http://localhost/api/notifications/read", {
      method: "POST",
      headers: authHeaders(alice, { "Content-Type": "application/json" }),
      body: JSON.stringify({ all: true }),
    });
    assert.equal(markRead.status, 200);
    const afterRead = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(alice, { "If-None-Match": etag2 }),
    });
    assert.equal(afterRead.status, 200);
    const etag3 = afterRead.headers.get("etag");
    assert.notEqual(etag3, etag2);

    const cleared = await app.request("http://localhost/api/notifications", {
      method: "DELETE",
      headers: authHeaders(alice),
    });
    assert.equal(cleared.status, 200);
    const afterClear = await app.request("http://localhost/api/notifications", {
      headers: authHeaders(alice, { "If-None-Match": etag3 }),
    });
    assert.equal(afterClear.status, 200);
    const etag4 = afterClear.headers.get("etag");
    assert.notEqual(etag4, etag3);
  } finally {
    await db.close();
  }
});

test("Extension pull is conditional, 304 skips merge and unchanged ticks skip push", async () => {
  const { db, app } = await createTestApp();
  try {
    const store = createMemoryStorage();
    await setApiKey("groq", "gsk_extension_device_one_key_1111", store);
    await saveSettings({ fontSize: "large" }, store);
    const { fetchImpl, requests } = createRoutedFetch(app);
    const dispatcher = createRuntimeDispatcher({
      storageArea: store,
      fetchImpl,
    });

    await invokeDispatcher(dispatcher, {
      type: RUNTIME_MESSAGE.SAVE_IMPORTED_SUBTITLES,
      entry: {
        cacheKey: "artifact:fast-e2e-1",
        artifactId: "fast-e2e-1",
        title: "First Fast Overview",
        language: "en",
        provider: "groq",
        cues: [{ startSec: 0, endSec: 2, text: "Opening cue." }],
      },
    });

    const signupRes = await invokeDispatcher(dispatcher, {
      type: RUNTIME_MESSAGE.SYNC_SIGNUP,
      serverUrl: "https://sync.test",
      email: "fast-sync@lmsubs.dev",
      password: "correct-horse-battery",
      name: "Fast Sync",
    });
    assert.equal(signupRes.ok, true);
    const firstProfile = signupRes.profile;
    assert.equal(firstProfile.connected, true);
    assert.match(firstProfile.pullEtag, /^W\/"/);
    assert.equal(firstProfile.pushState.initialized, true);
    assert.ok(firstProfile.lastSyncedAt);
    const initialPushRequests = requests.filter(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.equal(initialPushRequests.length, 1);
    assert.ok(initialPushRequests[0].bodyText.includes("Opening cue."));

    // Unchanged tick: no push at all, pull sends the stored ETag and gets 304
    const cacheBeforeIdle = await getSubtitleCacheList(store);
    requests.length = 0;
    const idleRes = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.SYNC_NOW });
    assert.equal(idleRes.ok, true);
    assert.equal(idleRes.notModified, true);
    assert.deepEqual(idleRes.mergeResult, { addedEntries: [], updatedEntries: [] });
    assert.deepEqual(
      await getSubtitleCacheList(store),
      cacheBeforeIdle,
      "a 304 reply leaves the cached vault untouched"
    );
    const idlePush = requests.filter(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.equal(idlePush.length, 0, "unchanged sync must not upload the vault again");
    const idlePull = requests.find((r) => r.path.startsWith("/api/sync/pull"));
    assert.ok(idlePull);
    assert.equal(getHeader(idlePull.headers, "If-None-Match"), firstProfile.pullEtag);
    assert.equal(idlePull.status, 304);
    assert.equal(idlePull.bodyText, "");

    const idleProfile = await getCloudSyncProfile(store);
    assert.equal(idleProfile.pullEtag, firstProfile.pullEtag);
    assert.ok(Date.parse(idleProfile.lastSyncedAt) >= Date.parse(firstProfile.lastSyncedAt));

    // Changing settings uploads settings only, not keys or subtitles
    requests.length = 0;
    await saveSettings({ fontSize: "xlarge" }, store);
    const settingsSync = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.SYNC_NOW });
    assert.equal(settingsSync.ok, true);
    const settingsPush = requests.find(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.ok(settingsPush);
    const settingsBody = JSON.parse(settingsPush.bodyText);
    assert.equal(settingsBody.settings.fontSize, "xlarge");
    assert.equal(settingsBody.apiKeys, undefined, "unchanged keys are omitted");
    assert.equal(settingsBody.subtitles, undefined, "unchanged subtitles are omitted");
    assert.equal(settingsBody.deletedProviders, undefined);
    assert.ok(requests.some((r) => r.path.startsWith("/api/sync/pull") && r.status === 200));
    assert.notEqual(settingsSync.profile.pullEtag, firstProfile.pullEtag);

    // Device 2 signs in, gets the synced data, adds a transcript and pushes
    const store2 = createMemoryStorage();
    const routed2 = createRoutedFetch(app);
    const dispatcher2 = createRuntimeDispatcher({
      storageArea: store2,
      fetchImpl: routed2.fetchImpl,
    });
    const signinRes2 = await invokeDispatcher(dispatcher2, {
      type: RUNTIME_MESSAGE.SYNC_SIGNIN,
      serverUrl: "https://sync.test",
      email: "fast-sync@lmsubs.dev",
      password: "correct-horse-battery",
    });
    assert.equal(signinRes2.ok, true);
    assert.equal((await getSettings(store2)).fontSize, "xlarge");
    assert.ok((await getSecretApiKeysMap(store2)).groq);
    assert.ok(
      (await getSubtitleCacheList(store2)).some((s) => s.cacheKey === "artifact:fast-e2e-1")
    );

    // Pause the automatic push that follows a local save so this test controls
    // exactly which sync call is observed.
    await saveCloudSyncProfile({ autoSync: false }, store2);
    await invokeDispatcher(dispatcher2, {
      type: RUNTIME_MESSAGE.SAVE_IMPORTED_SUBTITLES,
      entry: {
        cacheKey: "artifact:fast-e2e-2",
        artifactId: "fast-e2e-2",
        title: "Second Fast Overview",
        language: "en",
        provider: "groq",
        cues: [{ startSec: 0, endSec: 3, text: "Second device cue." }],
      },
    });
    await saveCloudSyncProfile({ autoSync: true }, store2);
    routed2.requests.length = 0;
    const device2Sync = await invokeDispatcher(dispatcher2, { type: RUNTIME_MESSAGE.SYNC_NOW });
    assert.equal(device2Sync.ok, true);
    const device2Push = routed2.requests.find(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.ok(device2Push);
    const device2Body = JSON.parse(device2Push.bodyText);
    assert.equal(device2Body.subtitles.length, 1);
    assert.equal(device2Body.subtitles[0].cacheKey, "artifact:fast-e2e-2");

    // Device 1 sees the remote change on the next conditional pull
    requests.length = 0;
    const device1Pull = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.SYNC_NOW });
    assert.equal(device1Pull.ok, true);
    assert.equal(device1Pull.notModified, undefined);
    assert.ok(
      (await getSubtitleCacheList(store)).some((s) => s.cacheKey === "artifact:fast-e2e-2")
    );

    // Editing one cached subtitle uploads only that transcript
    await saveCloudSyncProfile({ autoSync: false }, store);
    const updatedSub = await invokeDispatcher(dispatcher, {
      type: RUNTIME_MESSAGE.UPDATE_CACHED_SUBTITLES,
      cacheKey: "artifact:fast-e2e-1",
      title: "First Fast Overview Edited",
      cues: [{ startSec: 0, endSec: 2, text: "Edited cue." }],
    });
    assert.equal(updatedSub.ok, true);
    await saveCloudSyncProfile({ autoSync: true }, store);
    requests.length = 0;
    const editedSync = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.SYNC_NOW });
    assert.equal(editedSync.ok, true);
    const editPush = requests.find(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.ok(editPush);
    const editBody = JSON.parse(editPush.bodyText);
    assert.equal(editBody.subtitles.length, 1);
    assert.equal(editBody.subtitles[0].cacheKey, "artifact:fast-e2e-1");
    assert.equal(editBody.subtitles[0].cues[0].text, "Edited cue.");

    // A failed push keeps a pending deletion and retries it on the next sync
    let failPushOnce = true;
    const flakyDispatcher = createRuntimeDispatcher({
      storageArea: store,
      fetchImpl: async (url, init) => {
        if (failPushOnce && String(url).includes("/api/sync/push")) {
          failPushOnce = false;
          throw new Error("offline during push");
        }
        return fetchImpl(url, init);
      },
    });
    const failedDelete = await invokeDispatcher(flakyDispatcher, {
      type: RUNTIME_MESSAGE.SYNC_NOW,
      deletedCacheKeys: ["artifact:fast-e2e-2"],
    });
    assert.equal(failedDelete.ok, false);
    const pendingProfile = await getCloudSyncProfile(store);
    assert.deepEqual(pendingProfile.pushState.pendingDeletedCacheKeys, [
      "artifact:fast-e2e-2",
    ]);
    requests.length = 0;
    const retryDelete = await invokeDispatcher(flakyDispatcher, {
      type: RUNTIME_MESSAGE.SYNC_NOW,
    });
    assert.equal(retryDelete.ok, true);
    const retryPush = requests.find(
      (r) => r.method === "POST" && r.path === "/api/sync/push"
    );
    assert.ok(retryPush);
    assert.deepEqual(JSON.parse(retryPush.bodyText).deletedCacheKeys, [
      "artifact:fast-e2e-2",
    ]);
    const afterRetryProfile = await getCloudSyncProfile(store);
    assert.deepEqual(afterRetryProfile.pushState.pendingDeletedCacheKeys, []);

    // Background notification polls send the stored notification ETag
    const tick1 = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK });
    assert.equal(tick1.ok, true);
    const afterTick1 = await getCloudSyncProfile(store);
    assert.match(afterTick1.notificationsEtag, /^W\/"/);
    requests.length = 0;
    const tick2 = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK });
    assert.equal(tick2.ok, true);
    const notifReq = requests.find((r) => r.path === "/api/notifications");
    assert.ok(notifReq);
    assert.equal(getHeader(notifReq.headers, "If-None-Match"), afterTick1.notificationsEtag);
    assert.equal(notifReq.status, 304);

    // Signing into a different account does not reuse the old account ETags
    const oldProfile = await getCloudSyncProfile(store);
    await signup(app, "fast-sync-b@lmsubs.dev");
    requests.length = 0;
    const switchRes = await invokeDispatcher(dispatcher, {
      type: RUNTIME_MESSAGE.SYNC_SIGNIN,
      serverUrl: "https://sync.test",
      email: "fast-sync-b@lmsubs.dev",
      password: "correct-horse-battery",
    });
    assert.equal(switchRes.ok, true);
    const switchedProfile = await getCloudSyncProfile(store);
    assert.equal(switchedProfile.user.email, "fast-sync-b@lmsubs.dev");
    assert.notEqual(switchedProfile.pullEtag, oldProfile.pullEtag);
    assert.equal(switchedProfile.notificationsEtag, "");
    assert.ok(switchedProfile.pushState?.initialized);
    assert.ok(
      requests.every(
        (r) => getHeader(r.headers, "If-None-Match") !== oldProfile.pullEtag
      ),
      "the old account ETag is never sent after an account switch"
    );

    // Sign-out clears ETags, push state and sync time
    const signoutRes = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.SYNC_SIGNOUT });
    assert.equal(signoutRes.ok, true);
    const signedOutProfile = await getCloudSyncProfile(store);
    assert.equal(signedOutProfile.connected, false);
    assert.equal(signedOutProfile.pullEtag, "");
    assert.equal(signedOutProfile.notificationsEtag, "");
    assert.equal(signedOutProfile.pushState, null);
    assert.equal(signedOutProfile.lastSyncedAt, null);
  } finally {
    await db.close();
  }
});

test("Push planner skips unchanged data and hashes changes deterministically", () => {
  const syncPrefs = { syncApiKeys: true, syncTranscripts: true, syncSettings: true };
  const settings = { fontSize: "medium" };
  const keys = { groq: "gsk_key" };
  const subtitles = [
    {
      cacheKey: "artifact:p1",
      title: "One",
      language: "en",
      provider: "groq",
      cues: [{ startSec: 0, endSec: 1, text: "Hello." }],
    },
  ];
  const first = planCloudSyncPush({
    profile: { pushState: null },
    syncPrefs,
    localSettings: settings,
    localKeys: keys,
    localSubtitles: subtitles,
  });
  assert.equal(first.shouldPush, true);
  assert.ok(first.body.settings);
  assert.ok(first.body.apiKeys);
  assert.equal(first.body.subtitles.length, 1);
  assert.equal(first.nextPushState.initialized, true);

  const second = planCloudSyncPush({
    profile: { pushState: first.nextPushState },
    syncPrefs,
    localSettings: settings,
    localKeys: keys,
    localSubtitles: subtitles,
  });
  assert.equal(second.shouldPush, false);
  assert.equal(second.body, null);

  const changed = planCloudSyncPush({
    profile: { pushState: first.nextPushState },
    syncPrefs,
    localSettings: settings,
    localKeys: keys,
    localSubtitles: [
      ...subtitles,
      {
        cacheKey: "artifact:p2",
        title: "Two",
        language: "en",
        provider: "groq",
        cues: [{ startSec: 0, endSec: 1, text: "New." }],
      },
    ],
  });
  assert.equal(changed.shouldPush, true);
  assert.equal(changed.body.subtitles.length, 1);
  assert.equal(changed.body.subtitles[0].cacheKey, "artifact:p2");
  assert.equal(changed.body.settings, undefined);
  assert.equal(changed.body.apiKeys, undefined);

  // More than the old 35-row cap is included in one push (server accepts 60)
  const many = Array.from({ length: 40 }, (_, i) => ({
    cacheKey: `artifact:many-${i}`,
    title: `Many ${i}`,
    language: "en",
    provider: "groq",
    cues: [{ startSec: 0, endSec: 1, text: `Cue ${i}` }],
  }));
  const manyPush = planCloudSyncPush({
    profile: { pushState: null },
    syncPrefs,
    localSettings: settings,
    localKeys: keys,
    localSubtitles: many,
  });
  assert.equal(manyPush.body.subtitles.length, 40);

  assert.equal(hashSyncPayload({ b: 1, a: 2 }), hashSyncPayload({ a: 2, b: 1 }));
  assert.notEqual(hashSyncPayload({ a: 1 }), hashSyncPayload({ a: 2 }));

  const normal = normalizeCloudSyncPushState({
    initialized: true,
    subtitleHashes: { a: "h1", bad: 3 },
    pendingDeletedCacheKeys: [" k1 ", "k1", ""],
  });
  assert.deepEqual(normal.subtitleHashes, { a: "h1" });
  assert.deepEqual(normal.pendingDeletedCacheKeys, ["k1"]);
  assert.equal(normalizeCloudSyncPushState(null), null);
});

test("Refresh baseline only marks pulled rows synced and re-uploads after disabled categories", () => {
  const localSubtitles = [
    {
      cacheKey: "artifact:remote",
      title: "Remote",
      language: "en",
      provider: "groq",
      cues: [{ startSec: 0, endSec: 1, text: "Remote cue." }],
    },
    {
      cacheKey: "artifact:local-only",
      title: "Local only",
      language: "en",
      provider: "groq",
      cues: [{ startSec: 0, endSec: 1, text: "Local cue." }],
    },
    {
      cacheKey: "artifact:new-local",
      title: "New local",
      language: "en",
      provider: "groq",
      cues: [{ startSec: 0, endSec: 1, text: "New local cue." }],
    },
  ];
  const base = {
    initialized: true,
    prefsHash: "old-prefs",
    settingsHash: "old-settings",
    apiKeysHash: "old-keys",
    subtitleHashes: { "artifact:local-only": "local-old-hash", "artifact:missing": "old-hash" },
    pendingDeletedProviders: [],
    pendingDeletedCacheKeys: [],
  };
  const allOn = { syncApiKeys: true, syncTranscripts: true, syncSettings: true };
  const pulledRemote = {
    cacheKey: "artifact:remote",
    title: "Remote",
    language: "en",
    provider: "groq",
    cues: [{ startSec: 0, endSec: 1, text: "Remote cue." }],
  };
  const refreshed = refreshCloudSyncPushState(base, {
    syncPrefs: allOn,
    localSettings: { fontSize: "large" },
    localKeys: { groq: "gsk_x" },
    localSubtitles,
    pulledSubtitles: [pulledRemote],
  });
  assert.ok(refreshed.subtitleHashes["artifact:remote"]);
  assert.notEqual(refreshed.subtitleHashes["artifact:remote"], "old-hash");
  assert.equal(
    refreshed.subtitleHashes["artifact:local-only"],
    "local-old-hash",
    "local-only rows are not marked synced by a pull"
  );
  assert.equal(
    refreshed.subtitleHashes["artifact:new-local"],
    undefined,
    "a new local row gets no baseline until pushed"
  );

  // A local edit made while the pull ran is not marked synced by the old row
  const editedLocal = [
    {
      cacheKey: "artifact:edited",
      title: "Edited locally",
      language: "en",
      provider: "groq",
      cues: [{ startSec: 0, endSec: 1, text: "New local edit." }],
    },
  ];
  const editedRefreshed = refreshCloudSyncPushState(
    {
      ...base,
      subtitleHashes: { "artifact:edited": "ack-old-hash" },
    },
    {
      syncPrefs: allOn,
      localSubtitles: editedLocal,
      pulledSubtitles: [
        {
          cacheKey: "artifact:edited",
          title: "Edited locally",
          language: "en",
          provider: "groq",
          cues: [{ startSec: 0, endSec: 1, text: "Old server cue." }],
        },
      ],
    }
  );
  assert.equal(
    editedRefreshed.subtitleHashes["artifact:edited"],
    "ack-old-hash",
    "a concurrent local edit keeps its old baseline so the next push uploads it"
  );
  const editedPush = planCloudSyncPush({
    profile: { pushState: editedRefreshed },
    syncPrefs: allOn,
    localSubtitles: editedLocal,
  });
  assert.equal(editedPush.shouldPush, true);
  assert.equal(editedPush.body.subtitles[0].cues[0].text, "New local edit.");

  const disabled = refreshCloudSyncPushState(base, {
    syncPrefs: { syncApiKeys: false, syncTranscripts: false, syncSettings: false },
    localSettings: { fontSize: "large" },
    localKeys: { groq: "gsk_x" },
    localSubtitles,
    pulledSubtitles: [pulledRemote],
  });
  assert.deepEqual(disabled.subtitleHashes, {});
  assert.equal(disabled.settingsHash, "");
  assert.equal(disabled.apiKeysHash, "");

  const retryPlan = planCloudSyncPush({
    profile: { pushState: disabled },
    syncPrefs: allOn,
    localSettings: { fontSize: "large" },
    localKeys: { groq: "gsk_x" },
    localSubtitles,
  });
  assert.equal(retryPlan.shouldPush, true);
  assert.ok(retryPlan.body.settings);
  assert.ok(retryPlan.body.apiKeys);
  assert.equal(retryPlan.body.subtitles.length, 3);
});

test("Cloud sync profile adds ETag and push-state defaults for existing users", async () => {
  const store = createMemoryStorage();
  const fresh = await getCloudSyncProfile(store);
  assert.equal(fresh.pullEtag, DEFAULT_CLOUD_SYNC_PROFILE.pullEtag);
  assert.equal(fresh.notificationsEtag, "");
  assert.equal(fresh.pushState, null);

  store.data.cloudSyncProfile = {
    serverUrl: "https://lm-subs.vercel.app",
    connected: true,
    user: { id: "usr_old", email: "old@lmsubs.dev", name: "Old" },
    lastSyncedAt: "2026-11-20T10:00:00.000Z",
    subtitleCount: 12,
  };
  const normalized = await getCloudSyncProfile(store);
  assert.equal(normalized.connected, true);
  assert.equal(normalized.pullEtag, "");
  assert.equal(normalized.notificationsEtag, "");
  assert.equal(normalized.pushState, null);

  const saved = await saveCloudSyncProfile(
    {
      pullEtag: 'W/"abc"',
      notificationsEtag: 'W/"ntf"',
      pushState: { initialized: true, subtitleHashes: { k: "hash" } },
    },
    store
  );
  assert.equal(saved.pullEtag, 'W/"abc"');
  assert.equal(saved.notificationsEtag, 'W/"ntf"');
  assert.equal(saved.pushState.initialized, true);
  assert.deepEqual(saved.pushState.subtitleHashes, { k: "hash" });
  const cleared = await saveCloudSyncProfile(
    { pullEtag: "", pushState: null },
    store
  );
  assert.equal(cleared.pullEtag, "");
  assert.equal(cleared.pushState, null);
});

test("Purge keeps pending deletions and clears only purged category fingerprints", async () => {
  const store = createMemoryStorage();
  await setSecretCloudSyncToken("lms_purge_test_token", store);
  await saveCloudSyncProfile(
    {
      serverUrl: "https://sync.test",
      connected: true,
      autoSync: false,
      syncPreferences: {
        syncApiKeys: true,
        syncTranscripts: true,
        syncSettings: true,
      },
      user: { id: "usr_purge", email: "purge@lmsubs.dev" },
      pullEtag: 'W/"old-tag"',
      pushState: {
        initialized: true,
        prefsHash: "p",
        settingsHash: "s",
        apiKeysHash: "k",
        subtitleHashes: { "artifact:a": "h1" },
        pendingDeletedProviders: ["groq"],
        pendingDeletedCacheKeys: ["artifact:deleted"],
      },
    },
    store
  );
  const dispatcher = createRuntimeDispatcher({
    storageArea: store,
    fetchImpl: async (url, init = {}) => {
      if (String(url).includes("/api/sync/preferences")) {
        const body = init.body ? JSON.parse(init.body) : {};
        return new Response(
          JSON.stringify({
            ok: true,
            syncPreferences: body.syncPreferences,
            summary: { keyHints: {}, subtitleCount: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    },
  });
  const res = await invokeDispatcher(dispatcher, {
    type: RUNTIME_MESSAGE.SYNC_SAVE_PREFERENCES,
    syncPreferences: {
      syncApiKeys: true,
      syncTranscripts: false,
      syncSettings: true,
    },
    purgeDisabled: true,
  });
  assert.equal(res.ok, true);
  const profile = await getCloudSyncProfile(store);
  assert.equal(profile.pullEtag, "");
  assert.deepEqual(profile.pushState.subtitleHashes, {});
  assert.equal(profile.pushState.settingsHash, "s");
  assert.equal(profile.pushState.apiKeysHash, "k");
  assert.deepEqual(profile.pushState.pendingDeletedProviders, ["groq"]);
  assert.deepEqual(profile.pushState.pendingDeletedCacheKeys, [
    "artifact:deleted",
  ]);
});

test("Alarm intervals and startup or install re-create alarms and run checks", async () => {
  const createdAlarms = [];
  const invoked = [];
  let alarmListener = null;
  let startupListener = null;
  let installedListener = null;
  const welcomeTabs = [];

  const dispatcher = (msg, _sender, sendResponse) => {
    invoked.push(msg);
    sendResponse({ ok: true });
  };

  installBackgroundAutomation(dispatcher, {
    alarmsApi: {
      create: (name, opts) => createdAlarms.push({ name, opts }),
      onAlarm: { addListener: (fn) => { alarmListener = fn; } },
    },
    runtimeApi: {
      id: "abcdefghijklmnopabcdefghijklmnop",
      getManifest: () => ({ version: "0.2.9" }),
      onStartup: { addListener: (fn) => { startupListener = fn; } },
      onInstalled: { addListener: (fn) => { installedListener = fn; } },
      onUpdateAvailable: { addListener: () => {} },
    },
    tabsApi: {
      create: (opts) => welcomeTabs.push(opts),
    },
    notificationsApi: { onClicked: { addListener: () => {} } },
    storageArea: createMemoryStorage(),
    welcomeBaseUrl: "https://lm-subs.vercel.app",
  });

  const updateAlarm = createdAlarms.find((a) => a.name === ALARM_NAMES.UPDATE_CHECK);
  const syncAlarm = createdAlarms.find((a) => a.name === ALARM_NAMES.CLOUD_SYNC);
  assert.equal(updateAlarm.opts.periodInMinutes, UPDATE_CHECK_PERIOD_MINUTES);
  assert.equal(updateAlarm.opts.periodInMinutes, 5 * 24 * 60);
  assert.equal(updateAlarm.opts.delayInMinutes, 5 * 24 * 60);
  assert.equal(syncAlarm.opts.periodInMinutes, CLOUD_SYNC_PERIOD_MINUTES);
  assert.equal(syncAlarm.opts.periodInMinutes, 30);
  assert.equal(typeof startupListener, "function");
  assert.equal(typeof installedListener, "function");
  assert.equal(typeof alarmListener, "function");

  // Startup re-creates alarms (Chrome can clear them) and runs a sync + update check
  createdAlarms.length = 0;
  invoked.length = 0;
  startupListener();
  assert.ok(createdAlarms.some((a) => a.name === ALARM_NAMES.UPDATE_CHECK));
  assert.ok(createdAlarms.some((a) => a.name === ALARM_NAMES.CLOUD_SYNC));
  assert.ok(
    invoked.some(
      (m) => m.type === RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK && m.includeUpdateCheck === true
    ),
    "startup runs the update check even if the cloud sync is idle"
  );

  // Update install also re-creates alarms and runs the check without the welcome tab
  createdAlarms.length = 0;
  invoked.length = 0;
  welcomeTabs.length = 0;
  installedListener({ reason: "update" });
  assert.ok(createdAlarms.some((a) => a.name === ALARM_NAMES.UPDATE_CHECK));
  assert.ok(
    invoked.some(
      (m) => m.type === RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK && m.includeUpdateCheck === true
    )
  );
  assert.equal(welcomeTabs.length, 0);

  // Alarms invoke the right actions
  invoked.length = 0;
  alarmListener({ name: ALARM_NAMES.UPDATE_CHECK });
  alarmListener({ name: ALARM_NAMES.CLOUD_SYNC });
  assert.ok(invoked.some((m) => m.type === RUNTIME_MESSAGE.CHECK_FOR_UPDATES));
  assert.ok(invoked.some((m) => m.type === RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK));

  const manifest = JSON.parse(fs.readFileSync(path.resolve("extension/manifest.json"), "utf8"));
  assert.deepEqual(manifest.permissions, ["storage", "notifications", "alarms", "activeTab"]);
});

test("Worker boot keeps valid alarms and replaces missing or stale-cadence alarms", async () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const createMocks = (getImpl, created) => ({
    alarmsApi: {
      create: (name, opts) => created.push({ name, opts }),
      get: getImpl,
      onAlarm: { addListener: () => {} },
    },
    runtimeApi: {
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
      onUpdateAvailable: { addListener: () => {} },
    },
    notificationsApi: { onClicked: { addListener: () => {} } },
    storageArea: createMemoryStorage(),
  });

  const valid = {
    [ALARM_NAMES.UPDATE_CHECK]: { periodInMinutes: UPDATE_CHECK_PERIOD_MINUTES },
    [ALARM_NAMES.CLOUD_SYNC]: { periodInMinutes: CLOUD_SYNC_PERIOD_MINUTES },
  };
  const createdValid = [];
  installBackgroundAutomation(
    () => {},
    createMocks(async (name) => valid[name], createdValid)
  );
  await settle();
  assert.equal(createdValid.length, 0, "a worker wake must not reset healthy alarms");

  const stale = {
    [ALARM_NAMES.UPDATE_CHECK]: { periodInMinutes: 15 },
    [ALARM_NAMES.CLOUD_SYNC]: undefined,
  };
  const createdStale = [];
  installBackgroundAutomation(
    () => {},
    createMocks(async (name) => stale[name], createdStale)
  );
  await settle();
  const replacedUpdate = createdStale.find((a) => a.name === ALARM_NAMES.UPDATE_CHECK);
  const createdSync = createdStale.find((a) => a.name === ALARM_NAMES.CLOUD_SYNC);
  assert.equal(replacedUpdate?.opts.periodInMinutes, UPDATE_CHECK_PERIOD_MINUTES);
  assert.equal(createdSync?.opts.periodInMinutes, CLOUD_SYNC_PERIOD_MINUTES);
});

test("Update metadata comes from GitHub first with a Vercel fallback and safe offline retry", async () => {
  const latestMeta = JSON.parse(
    fs.readFileSync(path.resolve("docs/releases/latest.json"), "utf8")
  );

  const githubUrls = [];
  const storage = createMemoryStorage();
  const alerts = [];
  const dispatcher = createRuntimeDispatcher({
    storageArea: storage,
    runtimeApi: {
      getManifest: () => ({ version: "0.1.0" }),
      getURL: (rel) => `chrome-extension://abc/${rel}`,
    },
    dirHandleLoader: async () => null,
    notificationsApi: {
      create: (id, opts, cb) => {
        alerts.push({ id, opts });
        cb?.(id);
      },
    },
    fetchImpl: async (url) => {
      const u = String(url);
      githubUrls.push(u);
      if (u.startsWith("chrome-extension://")) {
        return new Response(JSON.stringify({ buildId: "oldbuild00000" }), { status: 200 });
      }
      if (u.startsWith("https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/latest.json")) {
        return new Response(JSON.stringify(latestMeta), {
          status: 200,
          headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
        });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const check = await invokeDispatcher(dispatcher, { type: RUNTIME_MESSAGE.CHECK_FOR_UPDATES });
  assert.equal(check.ok, true);
  assert.equal(check.updateAvailable, true);
  assert.equal(check.status.latestVersion, latestMeta.version);
  assert.ok(
    githubUrls.some((u) =>
      u.startsWith("https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/latest.json")
    )
  );
  assert.ok(
    !githubUrls.some((u) => u.includes("lm-subs.vercel.app")),
    "a working GitHub metadata fetch must not touch Vercel origin"
  );
  assert.equal(
    check.status.zipUrl,
    "https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/lm-subs-latest.zip"
  );
  assert.ok(alerts.some((a) => /Update available/.test(a.opts?.title || "")));

  assert.equal(
    resolveReleaseZipUrl(
      { zipUrl: "/releases/lm-subs-latest.zip" },
      "https://lm-subs.vercel.app",
      "https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs"
    ),
    "https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/lm-subs-latest.zip"
  );
  const candidates = buildReleaseZipCandidates(
    "https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/lm-subs-latest.zip",
    "https://lm-subs.vercel.app"
  );
  assert.equal(candidates[0], "https://raw.githubusercontent.com/sarang-cmd/lm-subs/main/docs/releases/lm-subs-latest.zip");
  assert.ok(candidates.includes("https://lm-subs.vercel.app/releases/lm-subs-latest.zip"));

  // When GitHub is blocked, fall back to Vercel release metadata
  const fallbackUrls = [];
  const fallbackStorage = createMemoryStorage();
  const fallbackDispatcher = createRuntimeDispatcher({
    storageArea: fallbackStorage,
    runtimeApi: {
      getManifest: () => ({ version: "0.1.0" }),
      getURL: (rel) => `chrome-extension://abc/${rel}`,
    },
    dirHandleLoader: async () => null,
    notificationsApi: { create: (_id, _opts, cb) => cb?.(_id) },
    fetchImpl: async (url) => {
      const u = String(url);
      fallbackUrls.push(u);
      if (u.startsWith("chrome-extension://")) {
        return new Response(JSON.stringify({ buildId: "oldbuild00000" }), { status: 200 });
      }
      if (u.startsWith("https://raw.githubusercontent.com/") || u.startsWith("https://api.github.com/")) {
        throw new Error("GitHub unreachable");
      }
      if (u === "https://lm-subs.vercel.app/releases/latest.json") {
        return new Response(JSON.stringify(latestMeta), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    },
  });
  const fallbackCheck = await invokeDispatcher(fallbackDispatcher, {
    type: RUNTIME_MESSAGE.CHECK_FOR_UPDATES,
  });
  assert.equal(fallbackCheck.ok, true);
  assert.equal(fallbackCheck.updateAvailable, true);
  assert.ok(fallbackUrls.some((u) => u.startsWith("https://raw.githubusercontent.com/")));
  assert.ok(fallbackUrls.includes("https://lm-subs.vercel.app/releases/latest.json"));
  assert.equal(
    fallbackCheck.status.zipUrl,
    "https://lm-subs.vercel.app/releases/lm-subs-latest.zip"
  );

  // Offline check fails quietly and a later check succeeds
  let online = false;
  const offlineStorage = createMemoryStorage();
  const offlineDispatcher = createRuntimeDispatcher({
    storageArea: offlineStorage,
    runtimeApi: {
      getManifest: () => ({ version: "0.1.0" }),
      getURL: (rel) => `chrome-extension://abc/${rel}`,
    },
    dirHandleLoader: async () => null,
    notificationsApi: { create: (_id, _opts, cb) => cb?.(_id) },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.startsWith("chrome-extension://")) {
        return new Response(JSON.stringify({ buildId: "oldbuild00000" }), { status: 200 });
      }
      if (!online) throw new Error("offline");
      if (u.startsWith("https://raw.githubusercontent.com/")) {
        return new Response(JSON.stringify(latestMeta), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    },
  });
  const offlineTick = await invokeDispatcher(offlineDispatcher, {
    type: RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK,
    includeUpdateCheck: true,
  });
  assert.equal(offlineTick.ok, true);
  assert.equal(offlineTick.update, null);
  online = true;
  const retryCheck = await invokeDispatcher(offlineDispatcher, {
    type: RUNTIME_MESSAGE.CHECK_FOR_UPDATES,
  });
  assert.equal(retryCheck.ok, true);
  assert.equal(retryCheck.updateAvailable, true);
});

test("fetchWithTimeout rejects stalled requests with ETIMEDOUT", async () => {
  const hangingFetch = () => new Promise(() => {});
  await assert.rejects(
    () => fetchWithTimeout(hangingFetch, "https://example.test/", {}, 20),
    (err) => err.code === "ETIMEDOUT"
  );
  const stalledBodyFetch = async () =>
    new Response(
      new ReadableStream({
        start() {},
      }),
      { status: 200 }
    );
  await assert.rejects(
    () => fetchWithTimeout(stalledBodyFetch, "https://example.test/", {}, 20),
    (err) => err.code === "ETIMEDOUT",
    "a stalled response body must also hit the deadline"
  );
  const ok = await fetchWithTimeout(
    async () => new Response("ok", { status: 200 }),
    "https://example.test/",
    {},
    1000
  );
  assert.equal(await ok.text(), "ok");
});

test("Web sync cache helpers pair ETag with payload, scope users and clear on demand", () => {
  const storage = createLocalStorageMock();
  assert.equal(loadWebSyncCache(storage), null);

  const payload = {
    user: { id: "usr_a", email: "a@lmsubs.dev" },
    subtitles: [],
    syncedAt: "2026-12-15T00:00:00.000Z",
  };
  assert.equal(
    saveWebSyncCache(storage, { etag: 'W/"tag-a"', data: payload, userId: "usr_a" }),
    true
  );
  assert.ok(storage.map.has(WEB_SYNC_CACHE_KEY));
  const loaded = loadWebSyncCache(storage);
  assert.equal(loaded.etag, 'W/"tag-a"');
  assert.deepEqual(loaded.data, payload);
  assert.equal(loadWebSyncCache(storage, "usr_a")?.userId, "usr_a");
  assert.equal(loadWebSyncCache(storage, "usr_b"), null, "cache does not leak across accounts");
  assert.equal(saveWebSyncCache(storage, { etag: "", data: payload }), false);
  assert.equal(
    saveWebSyncCache(storage, { etag: 'W/"x"', data: { user: { id: "" } } }),
    false,
    "sync cache requires an account id"
  );
  assert.equal(
    saveWebNotificationsCache(storage, { etag: 'W/"x"', notifications: [], userId: "" }),
    false,
    "notification cache requires an account id"
  );
  storage.map.set(
    WEB_NOTIFICATIONS_CACHE_KEY,
    JSON.stringify({ etag: 'W/"legacy"', notifications: [], userId: "" })
  );
  assert.equal(loadWebNotificationsCache(storage, "usr_a"), null);
  clearWebNotificationsCache(storage);
  clearWebSyncCache(storage);
  assert.equal(loadWebSyncCache(storage), null);

  assert.equal(
    saveWebNotificationsCache(storage, {
      etag: 'W/"ntf"',
      notifications: [{ id: "n1" }],
      userId: "usr_a",
    }),
    true
  );
  assert.ok(storage.map.has(WEB_NOTIFICATIONS_CACHE_KEY));
  assert.deepEqual(loadWebNotificationsCache(storage, "usr_a")?.notifications, [{ id: "n1" }]);
  assert.equal(loadWebNotificationsCache(storage, "usr_b"), null);
  clearWebNotificationsCache(storage);
  assert.equal(loadWebNotificationsCache(storage), null);

  storage.map.set(WEB_SYNC_CACHE_KEY, "{not json");
  assert.equal(loadWebSyncCache(storage), null);

  const failingStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {},
  };
  assert.equal(saveWebSyncCache(failingStorage, { etag: 'W/"x"', data: payload }), false);
});

test("Zero-valued stats rows stay numeric in the unified stats model", () => {
  const report = buildUnifiedStatsReport({
    cloudStats: {
      totals: {
        videosCaptioned: 1,
        totalCues: 1,
        spokenMinutes: 0,
        bandwidthSavedBytes: 0,
        medianLatencyMs: null,
        failoverCount: 0,
        exportCount: 0,
        cloudHitCount: 0,
      },
      byProvider: [],
      dailySeries: [],
      recentVideos: [
        {
          cacheKey: "artifact:zero",
          title: "Zero",
          provider: "groq",
          language: "en",
          cueCount: 0,
          latencyMs: 0,
          savedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    },
  });
  assert.equal(report.totals.spokenMinutes, 0);
  assert.equal(report.totals.bandwidthSavedBytes, 0);
  assert.equal(report.recentVideos[0].latencyMs, 0);
});

test("Web app sends stored ETags, handles 304, clears cache on account changes and polls every 120s", () => {
  const appSrc = fs.readFileSync(path.resolve("src/web/App.jsx"), "utf8");
  assert.ok(appSrc.includes("loadWebSyncCache"));
  assert.ok(appSrc.includes("saveWebSyncCache(undefined, {"));
  assert.ok(appSrc.includes('headers["If-None-Match"] = cached.etag'));
  assert.ok(appSrc.includes("res.status === 304"));
  assert.ok(appSrc.includes('force ? null : loadWebSyncCache()'));
  assert.ok(appSrc.includes("cached.userId !== newUser.id"));
  assert.ok(appSrc.includes("clearWebSyncCache();"));
  assert.ok(appSrc.includes("clearWebNotificationsCache();"));
  assert.ok(appSrc.includes("force: true"));

  const notifSrc = fs.readFileSync(path.resolve("src/web/NotificationCenter.jsx"), "utf8");
  assert.ok(notifSrc.includes('headers["If-None-Match"] = etagRef.current'));
  assert.ok(notifSrc.includes("res.status === 304"));
  assert.ok(notifSrc.includes("loadWebNotificationsCache(undefined, userId)"));
  assert.ok(notifSrc.includes("saveWebNotificationsCache(undefined"));
  assert.ok(notifSrc.includes("120000"));
  assert.ok(!notifSrc.includes("30000"));
});

test("Manual Sync now buttons exist and release docs match the implementation", () => {
  const optionsHtml = fs.readFileSync(path.resolve("extension/options.html"), "utf8");
  const popupHtml = fs.readFileSync(path.resolve("extension/popup.html"), "utf8");
  const librarySrc = fs.readFileSync(path.resolve("src/web/LibraryView.jsx"), "utf8");
  const appSrc = fs.readFileSync(path.resolve("src/web/App.jsx"), "utf8");
  assert.match(optionsHtml, /id="sync-now-btn"[^>]*>\s*Sync now/);
  assert.match(popupHtml, /id="popup-sync-now-btn"[^>]*>\s*Sync now/);
  assert.ok(librarySrc.includes(">Sync now<") || librarySrc.includes("\"Sync now\""));
  assert.ok(librarySrc.includes("onClick={onRefreshCloud}"));
  assert.ok(appSrc.includes("refreshCloud(token, { force: true })"));

  const webStoreGuide = fs.readFileSync(path.resolve("docs/CHROME_WEB_STORE_GUIDE.md"), "utf8");
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  const deployGuide = fs.readFileSync(path.resolve("DEPLOYMENT_GUIDE.md"), "utf8");
  assert.ok(webStoreGuide.includes("runtime.onStartup"));
  assert.ok(webStoreGuide.includes("every 5 days"));
  assert.ok(/auto-update/i.test(webStoreGuide));
  assert.ok(
    webStoreGuide.includes(
      "download a release ZIP that contains the bundled JavaScript"
    )
  );
  assert.ok(!webStoreGuide.includes("never downloads or executes remote JavaScript"));
  assert.ok(webStoreGuide.includes("SHA-256"));
  assert.ok(!webStoreGuide.includes("signed release ZIP"));
  assert.ok(readme.includes("every 5 days"));
  assert.ok(readme.includes("docs/releases/latest.json"));
  assert.ok(deployGuide.includes("runtime.onStartup"));
  assert.ok(deployGuide.includes("Chrome Web Store"));

  const manifest = JSON.parse(fs.readFileSync(path.resolve("extension/manifest.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  const latest = JSON.parse(fs.readFileSync(path.resolve("docs/releases/latest.json"), "utf8"));
  assert.equal(manifest.version, pkg.version);
  assert.equal(latest.version, manifest.version);
  assert.ok(latest.zipSha256);

  const vercelBuilder = fs.readFileSync(path.resolve("scripts/vercel-build.mjs"), "utf8");
  assert.ok(vercelBuilder.includes("styles\\\\.css"));
  assert.match(vercelBuilder, /latest\\\\\.json[\s\S]*max-age=3600, stale-while-revalidate=86400/);
  assert.ok(vercelBuilder.includes("max-age=0, must-revalidate"));
});
