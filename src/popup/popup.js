/**
 * Extension Toolbar Popup (`src/popup/popup.js` -> `extension/popup.js`).
 *
 * Security invariants:
 * - Never reads raw API keys or raw sync bearer tokens (`getSavedKeyPresenceMap` returns booleans only).
 * - Requests optional host permissions directly inside user click gestures.
 */

import { NOTEBOOKLM_HOSTS, RUNTIME_MESSAGE } from "../config/selectors.js";
import { resolveAvoidedVideoBytes } from "../lib/audio-extract.js";
import { renderReleaseNotes } from "../lib/release-notes.js";
import {
  playCompletionChimeSound,
  SOUND_PRESETS,
  unlockChimeAudio,
} from "../lib/chime.js";
import {
  buildUnifiedStatsReport,
  formatMegabytesValue,
  formatMinutesLabel,
} from "../lib/stats-model.js";
import {
  getProviderOriginPattern,
  getProviderSpec,
  listProviderSpecs,
} from "../lib/providers/registry.js";
import {
  getCloudSyncProfile,
  getLastStatus,
  getNotifications,
  getSavedKeyPresenceMap,
  getSettings,
  getSetupState,
  getSubtitleCacheList,
  getUpdateStatus,
  normalizeSyncServerUrl,
  saveSettings,
  saveSetupState,
  saveUpdateStatus,
  setApiKey,
} from "../lib/storage.js";
import { formatTxt, serializeSubtitles } from "../lib/subtitles.js";
import {
  inspectLinkedDirPermission,
  loadLinkedExtensionDirHandle,
  saveLinkedExtensionDirHandle,
} from "../lib/unpacked-updater.js";
import { createBrandMarkSvg } from "../ui/brand-icon.js";

function sendRuntime(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || null);
    });
  });
}

async function requestProviderOrigin(providerId, customBaseUrl = "") {
  const origin = getProviderOriginPattern(providerId, customBaseUrl);
  if (!origin || !chrome.permissions?.request) return true;
  try {
    return await chrome.permissions.request({ origins: [origin] });
  } catch {
    return true;
  }
}

async function requestSyncServerOrigin(rawUrl) {
  if (!chrome.permissions?.request) return true;
  try {
    const u = new URL(normalizeSyncServerUrl(rawUrl));
    return await chrome.permissions.request({ origins: [`${u.origin}/*`] });
  } catch {
    return true;
  }
}

function exportSubtitleEntry(entry, format = "srt") {
  if (!entry?.cues?.length) return;
  const { content, filename, mimeType } = serializeSubtitles(entry.cues, format, {
    title: entry.title,
    language: entry.language || "en",
    provider: entry.provider,
    model: entry.model,
    artifactId: entry.artifactId,
  });
  const blob = new Blob(["\uFEFF", content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function initPopup() {
  const iconSlot = document.getElementById("brand-icon-slot");
  iconSlot?.appendChild(createBrandMarkSvg(document, 24));

  const enabledToggle = document.getElementById("enabled-toggle");
  const providersDisclosure = document.getElementById("popup-providers-disclosure");
  const queueSummaryText = document.getElementById("queue-summary-text");
  const openQueueBtn = document.getElementById("open-queue-btn");
  const openOptionsBtn = document.getElementById("open-options-btn");
  const providerSelect = document.getElementById("provider-select");
  const keyPresenceBadge = document.getElementById("key-presence-badge");
  const providerTierHint = document.getElementById("provider-tier-hint");
  const customUrlField = document.getElementById("custom-url-field");
  const customUrlInput = document.getElementById("custom-url-input");
  const getKeyLink = document.getElementById("get-key-link");
  const apiKeyInput = document.getElementById("api-key-input");
  const saveKeyBtn = document.getElementById("save-key-btn");
  const testKeyBtn = document.getElementById("test-key-btn");
  const keyFeedback = document.getElementById("key-feedback");

  const popupSyncBadge = document.getElementById("popup-sync-badge");
  const popupSyncSummary = document.getElementById("popup-sync-summary");
  const popupSyncNowBtn = document.getElementById("popup-sync-now-btn");
  const popupGetCodeBtn = document.getElementById("popup-get-code-btn");
  const popupOpenSyncBtn = document.getElementById("popup-open-sync-btn");
  const popupLocalCodeRow = document.getElementById("popup-local-code-row");
  const popupLocalCodeInput = document.getElementById("popup-local-code-input");
  const popupConnectCodeBtn = document.getElementById("popup-connect-code-btn");
  const popupSyncFeedback = document.getElementById("popup-sync-feedback");

  const tabBadge = document.getElementById("tab-badge");
  const tabDescription = document.getElementById("tab-description");
  const generateNowBtn = document.getElementById("generate-now-btn");
  const popupExportBar = document.getElementById("popup-export-bar");
  const popupExportSource = document.getElementById("popup-export-source");
  const downloadLatestSrtBtn = document.getElementById("download-latest-srt-btn");
  const downloadLatestVttBtn = document.getElementById("download-latest-vtt-btn");
  const downloadLatestTxtBtn = document.getElementById("download-latest-txt-btn");
  const downloadLatestMdBtn = document.getElementById("download-latest-md-btn");
  const downloadLatestCsvBtn = document.getElementById("download-latest-csv-btn");
  const downloadLatestJsonBtn = document.getElementById("download-latest-json-btn");
  const copyLatestTxtBtn = document.getElementById("copy-latest-txt-btn");

  const popupNotifBadge = document.getElementById("popup-notif-badge");
  const popupNotifSummary = document.getElementById("popup-notif-summary");
  const popupSoundPreset = document.getElementById("popup-sound-preset");
  const popupPreviewSoundBtn = document.getElementById("popup-preview-sound-btn");
  const popupRefreshStatsBtn = document.getElementById("popup-refresh-stats-btn");
  const popupOpenStatsBtn = document.getElementById("popup-open-stats-btn");
  const popupEnableOsNotifBtn = document.getElementById("popup-enable-os-notif-btn");
  const popupCheckUpdatesBtn = document.getElementById("popup-check-updates-btn");
  const popupUpdateStatusHint = document.getElementById("popup-update-status-hint");
  const popupMarkReadBtn = document.getElementById("popup-mark-read-btn");
  const popupClearNotifBtn = document.getElementById("popup-clear-notif-btn");
  const popupNotifList = document.getElementById("popup-notif-list");

  const popupUpdateBanner = document.getElementById("popup-update-banner");
  const popupUpdateTitle = document.getElementById("popup-update-title");
  const popupUpdateDetail = document.getElementById("popup-update-detail");
  const popupUpdateNotes = document.getElementById("popup-update-notes");
  const popupApplyUpdateBtn = document.getElementById("popup-apply-update-btn");
  const popupDownloadUpdateLink = document.getElementById("popup-download-update-link");
  const lastStatusCard = document.getElementById("last-status-card");
  const lastStatusBadge = document.getElementById("last-status-badge");
  const lastStatusTitle = document.getElementById("last-status-title");
  const lastStatusMeta = document.getElementById("last-status-meta");
  const permWarningCard = document.getElementById("permission-warning-card");
  const grantGooglePermsBtn = document.getElementById("grant-google-perms-btn");
  const debugModeToggle = document.getElementById("debug-mode-toggle");
  const copyDebugBtn = document.getElementById("copy-debug-btn");

  // Record popup open so the /welcome interactive setup wizard verifies pinning live
  getSetupState()
    .then((st) =>
      saveSetupState({
        popupOpenedCount: (st?.popupOpenedCount || 0) + 1,
        lastPopupOpenedAt: new Date().toISOString(),
      })
    )
    .catch(() => {});

  const specs = listProviderSpecs();
  for (const spec of specs) {
    const opt = document.createElement("option");
    opt.value = spec.id;
    opt.textContent = `${spec.name} (${spec.badge})`;
    providerSelect.appendChild(opt);
  }

  let [
    settings,
    presenceMap,
    lastStatus,
    cacheList,
    syncProfile,
    notifications,
    updateStatus,
  ] = await Promise.all([
    getSettings(),
    getSavedKeyPresenceMap(),
    getLastStatus(),
    getSubtitleCacheList(),
    getCloudSyncProfile(),
    getNotifications(),
    getUpdateStatus(),
  ]);

  let activeTabId = null;
  let activeTabDiagnostics = null;
  let activeTabSubtitles = null;
  let missingGoogleOrigins = [];
  let initialDisclosureSet = false;

  function resolveExportTarget() {
    if (activeTabSubtitles?.cues?.length > 0) {
      return activeTabSubtitles;
    }
    if (cacheList.length > 0 && cacheList[0]?.cues?.length > 0) {
      return cacheList[0];
    }
    return null;
  }

  function renderExportBar() {
    if (!popupExportBar) return;
    const target = resolveExportTarget();
    if (!target) {
      popupExportBar.style.display = "none";
      return;
    }
    popupExportBar.style.display = "block";
    if (popupExportSource) {
      const sourceLabel = `${target.title || "Video Overview"} (${target.cues.length} cues)`;
      popupExportSource.textContent = sourceLabel;
      // The label truncates to fit the row, so the full name stays reachable.
      popupExportSource.title = sourceLabel;
    }
  }

  async function inspectGoogleHostPermissions() {
    if (!chrome.permissions?.contains) return;
    const required = [
      "https://*.googleusercontent.com/*",
      "https://*.google.com/*",
      "https://*.googlevideo.com/*",
      "https://*.usercontent.google.com/*",
    ];
    const missing = [];
    for (const origin of required) {
      try {
        const ok = await chrome.permissions.contains({ origins: [origin] });
        if (!ok) missing.push(origin);
      } catch {
        // Ignore
      }
    }
    missingGoogleOrigins = missing;
    if (permWarningCard) {
      permWarningCard.style.display = missing.length > 0 ? "block" : "none";
    }
  }

  function renderQueueSummary() {
    const activeIds = settings.queueOrder.filter((id) =>
      id === "custom" ? settings.customEnabled : presenceMap[id]
    );
    const guideEl = document.getElementById("beginner-guide-details");
    if (activeIds.length === 0) {
      queueSummaryText.textContent = "Add Groq or Mistral key";
      if (guideEl) guideEl.open = true;
      if (providersDisclosure && !initialDisclosureSet) {
        providersDisclosure.open = true;
        initialDisclosureSet = true;
      }
    } else {
      queueSummaryText.textContent = activeIds
        .slice(0, 3)
        .map((id, i) => `#${i + 1} ${getProviderSpec(id).name.split(" ")[0]}`)
        .join(" -> ");
      if (guideEl) guideEl.open = false;
      if (providersDisclosure && !initialDisclosureSet) {
        providersDisclosure.open = false;
        initialDisclosureSet = true;
      }
    }
  }

  function renderSelectedProvider() {
    const selectedId = providerSelect.value;
    const spec = getProviderSpec(selectedId);
    providerTierHint.textContent = spec.freeTierSummary;
    apiKeyInput.placeholder = spec.keyPlaceholder;
    getKeyLink.href = spec.keyUrl;
    getKeyLink.textContent =
      spec.id === "custom" ? "Local server docs" : "Get free key";

    customUrlField.style.display = spec.id === "custom" ? "block" : "none";
    customUrlInput.value = settings.customBaseUrl || "";

    const isConfigured =
      spec.id === "custom" ? settings.customEnabled : Boolean(presenceMap[spec.id]);
    if (isConfigured) {
      keyPresenceBadge.textContent = spec.id === "custom" ? "Enabled" : "Saved";
      keyPresenceBadge.className = "badge badge-saved";
    } else {
      keyPresenceBadge.textContent = "Not set";
      keyPresenceBadge.className = "badge";
    }
    keyFeedback.textContent = "";
    keyFeedback.dataset.kind = "";
  }

  function renderSyncStatus() {
    if (!popupSyncBadge || !popupSyncSummary) return;
    if (syncProfile?.connected && syncProfile.user?.email) {
      popupSyncBadge.textContent = "Synced";
      popupSyncBadge.className = "badge badge-saved";
      const keyCount = Object.keys(syncProfile.keyHints || {}).length;
      const transcriptCount = syncProfile.subtitleCount || 0;
      // Two lines instead of one run-on string: the address truncates on its
      // own line with the full value in a tooltip, and the counts stay together
      // underneath rather than breaking at whatever point the column ends.
      const email = syncProfile.user.email;
      popupSyncSummary.textContent = "";
      const emailLine = document.createElement("div");
      emailLine.className = "sync-email";
      emailLine.textContent = email;
      emailLine.title = email;
      const countsLine = document.createElement("div");
      countsLine.className = "sync-meta";
      countsLine.textContent = `${keyCount} ${keyCount === 1 ? "key" : "keys"}, ${transcriptCount} ${
        transcriptCount === 1 ? "transcript" : "transcripts"
      }`;
      popupSyncSummary.append(emailLine, countsLine);
      if (popupSyncNowBtn) popupSyncNowBtn.style.display = "inline-flex";
      if (popupGetCodeBtn) popupGetCodeBtn.style.display = "none";
      if (popupLocalCodeRow) popupLocalCodeRow.style.display = "none";
      if (popupOpenSyncBtn) popupOpenSyncBtn.textContent = "Account";
    } else {
      popupSyncBadge.textContent = "Signed out";
      popupSyncBadge.className = "badge";
      popupSyncSummary.textContent =
        "Paste your local code below or click Get code to sign in with Google, GitHub, or email.";
      if (popupSyncNowBtn) popupSyncNowBtn.style.display = "none";
      if (popupGetCodeBtn) popupGetCodeBtn.style.display = "inline-flex";
      if (popupLocalCodeRow) popupLocalCodeRow.style.display = "block";
      if (popupOpenSyncBtn) popupOpenSyncBtn.textContent = "Settings";
    }
  }

  /**
   * Statistics rendered in the toolbar popup use the exact same unified report
   * as the website dashboard and the extension settings page.
   */
  async function renderPopupStats() {
    const el = (id) => document.getElementById(id);
    const notebookStatsRes = await sendRuntime({
      type: RUNTIME_MESSAGE.GET_NOTEBOOKLM_STATS,
    });
    const notebookLmStats = notebookStatsRes?.ok ? notebookStatsRes.stats : null;

    let cloudStats = null;
    if (syncProfile?.connected) {
      const res = await sendRuntime({ type: RUNTIME_MESSAGE.SYNC_GET_STATS });
      if (res?.ok && res.totals) cloudStats = res;
    }

    const report = buildUnifiedStatsReport({
      cacheList,
      notebookLmStats,
      cloudStats,
    });

    const t = report.totals;
    const nb = report.notebookLm;

    const set = (id, value) => {
      const node = el(id);
      if (node) node.textContent = value;
    };

    set("popup-stat-videos", String(t.videosCaptioned || 0));
    set("popup-stat-cues", String(t.totalCues || 0));
    set("popup-stat-saved", formatMegabytesValue(t.bandwidthSavedBytes || 0));
    set(
      "popup-stat-latency",
      t.medianLatencyMs ? `${(t.medianLatencyMs / 1000).toFixed(1)}s` : "n/a"
    );
    set("popup-stat-notebooks", String(nb.notebooksCount || 0));
    set("popup-stat-sources", String(nb.sourcesIndexed || 0));
    set("popup-stat-study", formatMinutesLabel((nb.activeStudyMinutes || 0) * 60));
    set("popup-stat-citations", String(nb.citationsCount || 0));

    const summary = el("popup-stats-summary");
    if (summary) {
      summary.textContent = `${t.videosCaptioned || 0} captioned · ${
        nb.notebooksCount || 0
      } notebooks`;
    }
    const note = el("popup-stats-note");
    if (note) {
      note.textContent = syncProfile?.connected
        ? "Merged live account telemetry with this browser's local cache."
        : "Computed on this device. Sign in to merge cross-device numbers.";
    }
  }

  function renderLastStatus() {
    if (!lastStatus) {
      lastStatusCard.style.display = "none";
      return;
    }
    lastStatusCard.style.display = "block";
    const statusTitle = lastStatus.title || "Video Overview";
    lastStatusTitle.textContent = statusTitle;
    // Long notebook titles truncate in the row, so keep the whole one on hover.
    lastStatusTitle.title = statusTitle;

    if (lastStatus.state === "success") {
      lastStatusBadge.textContent = lastStatus.failoverUsed
        ? `${lastStatus.provider} (failover)`
        : lastStatus.provider || "Ready";
      lastStatusBadge.className = "badge badge-saved";
      const speedPart = lastStatus.latencyMs
        ? `, ${(lastStatus.latencyMs / 1000).toFixed(1)}s`
        : "";
      const byteStats = resolveAvoidedVideoBytes({
        originalBytes: lastStatus.originalBytes,
        extractedBytes: lastStatus.extractedBytes,
      });
      const avoidedPart =
        byteStats.savedBytes > 0
          ? `, ${(byteStats.savedBytes / 1048576).toFixed(1)} MB avoided`
          : "";
      lastStatusMeta.textContent = `${lastStatus.cueCount || 0} cues${speedPart}${avoidedPart}`;
    } else if (lastStatus.state === "working") {
      lastStatusBadge.textContent = "Working";
      lastStatusBadge.className = "badge badge-warn";
      lastStatusMeta.textContent = lastStatus.message || "Transcribing…";
    } else {
      lastStatusBadge.textContent = "Error";
      lastStatusBadge.className = "badge badge-err";
      lastStatusMeta.textContent = lastStatus.message || "Failed";
    }

    renderExportBar();
  }

  let setupTabConnected = false;

  async function inspectActiveTab() {
    if (!chrome.tabs?.query) return;
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs?.[0];
    let host = "";
    let pathname = "";
    try {
      const parsed = tab?.url ? new URL(tab.url) : null;
      host = parsed ? parsed.hostname.toLowerCase() : "";
      pathname = parsed ? parsed.pathname : "";
    } catch {
      host = "";
      pathname = "";
    }

    const isSetupOrigin =
      host === "lm-subs.vercel.app" ||
      host.endsWith(".vercel.app") ||
      host === "localhost" ||
      host === "127.0.0.1";
    if (
      tab?.id &&
      isSetupOrigin &&
      (pathname.startsWith("/welcome") ||
        pathname.startsWith("/setup") ||
        pathname.startsWith("/guide"))
    ) {
      setupTabConnected = true;
      tabBadge.textContent = "Setup linked";
      tabBadge.className = "badge badge-saved";
      tabDescription.textContent =
        "Two-way setup wizard verified. Pin LM Subs above, then open NotebookLM.";
      generateNowBtn.textContent = "Open NotebookLM";
      generateNowBtn.disabled = false;
      return;
    }

    setupTabConnected = false;
    generateNowBtn.textContent = "Generate subtitles";

    if (!tab?.id || !NOTEBOOKLM_HOSTS.includes(host)) {
      tabBadge.textContent = "Standby";
      tabBadge.className = "badge";
      generateNowBtn.disabled = true;
      return;
    }

    activeTabId = tab.id;
    chrome.tabs.sendMessage(
      tab.id,
      { type: RUNTIME_MESSAGE.GET_ACTIVE_TAB_STATE },
      (state) => {
        if (chrome.runtime.lastError || !state?.ok) {
          tabBadge.textContent = "NotebookLM";
          tabBadge.className = "badge";
          tabDescription.textContent =
            "Reload the NotebookLM tab once if you recently installed LM Subs.";
          generateNowBtn.disabled = false;
          return;
        }

        if (state.diagnostics) {
          activeTabDiagnostics = state.diagnostics;
        }
        if (state.activeSubtitles?.cues?.length > 0) {
          activeTabSubtitles = state.activeSubtitles;
          renderExportBar();
        }
        const isPodcast =
          state.mediaKind === "audio" || Boolean(state.hasAudioElement);
        const kindLabel = isPodcast ? "Podcast" : "Video";
        const kindFull = isPodcast ? "Audio Overview" : "Video Overview";

        if (state.hasVideoElement || state.readyArtifactCount > 0) {
          tabBadge.textContent = `${Math.max(1, state.readyArtifactCount)} ready`;
          tabBadge.className = "badge badge-saved";
          tabDescription.textContent = state.activeArtifact?.title
            ? `${kindLabel}: "${state.activeArtifact.title}"`
            : `${kindFull} ready for captioning.`;
          generateNowBtn.disabled = false;
        } else if (state.generatingCount > 0) {
          tabBadge.textContent = "Rendering";
          tabBadge.className = "badge badge-warn";
          tabDescription.textContent =
            `Studio is rendering the ${kindFull}. Captions start automatically when ready.`;
          generateNowBtn.disabled = true;
        } else {
          tabBadge.textContent = "Idle";
          tabBadge.className = "badge";
          tabDescription.textContent =
            "Open a Video or Audio Overview in NotebookLM Studio to generate captions.";
          generateNowBtn.disabled = false;
        }
      }
    );
  }

  async function renderUpdateBanner() {
    const dirHandle = await loadLinkedExtensionDirHandle();
    const dirInfo = await inspectLinkedDirPermission(dirHandle);
    const curVer =
      chrome.runtime?.getManifest?.()?.version ||
      updateStatus?.currentVersion ||
      "0.2.9";

    if (popupUpdateStatusHint) {
      const folderPart = dirInfo.linked
        ? `Folder linked (${dirInfo.folderName})`
        : "Auto-check active";
      popupUpdateStatusHint.textContent = updateStatus?.updateAvailable
        ? `Update v${updateStatus.latestVersion} available · ${folderPart}`
        : `Installed v${curVer} · ${folderPart}`;
    }

    if (!popupUpdateBanner) return;
    if (!updateStatus?.updateAvailable) {
      popupUpdateBanner.style.display = "none";
      return;
    }

    popupUpdateBanner.style.display = "block";
    if (popupUpdateTitle) {
      popupUpdateTitle.textContent = `Update ready: LM Subs v${updateStatus.latestVersion}`;
    }
    if (popupUpdateDetail) {
      popupUpdateDetail.textContent = dirInfo.linked
        ? `Ready to update ${dirInfo.folderName} and reload automatically.`
        : "Select your unzipped lm-subs folder once for automatic in-place updates.";
    }
    renderReleaseNotes(popupUpdateNotes, updateStatus.latestNotes, {
      version: updateStatus.latestVersion,
    });
    if (popupApplyUpdateBtn) {
      popupApplyUpdateBtn.textContent = dirInfo.linked
        ? "Update and reload"
        : "Link folder and update";
    }
    if (popupDownloadUpdateLink && updateStatus.zipUrl) {
      popupDownloadUpdateLink.href = updateStatus.zipUrl;
    }
  }

  function renderNotifications() {
    if (!popupNotifList) return;
    const list = Array.isArray(notifications) ? notifications : [];
    const unread = list.filter((n) => !n.read).length;

    if (popupNotifBadge) {
      popupNotifBadge.style.display = unread > 0 ? "inline-flex" : "none";
      popupNotifBadge.textContent = unread > 99 ? "99+" : String(unread);
    }
    if (popupNotifSummary) {
      popupNotifSummary.textContent =
        unread > 0
          ? `${unread} unread`
          : list.length > 0
            ? `${list.length} recent`
            : "No unread alerts";
    }

    popupNotifList.textContent = "";
    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.style.margin = "4px 0";
      empty.textContent =
        "Caption completions, failovers, and sync updates appear here.";
      popupNotifList.appendChild(empty);
      return;
    }

    for (const item of list.slice(0, 12)) {
      const row = document.createElement("div");
      row.className = "notif-row";
      row.dataset.unread = item.read ? "false" : "true";

      const logo = document.createElement("img");
      logo.src = "icons/icon32.png";
      logo.alt = "";
      logo.width = 20;
      logo.height = 20;
      logo.className = "notif-row-logo";

      const content = document.createElement("div");
      content.className = "notif-row-content";

      const head = document.createElement("div");
      head.className = "notif-row-head";

      const title = document.createElement("span");
      title.className = "notif-row-title";
      title.textContent = item.title || "LM Subs";

      const time = document.createElement("span");
      time.className = "hint";
      time.style.margin = "0";
      time.textContent = item.createdAt
        ? new Date(item.createdAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";

      head.append(title, time);
      content.appendChild(head);

      if (item.body) {
        const body = document.createElement("div");
        body.className = "notif-row-body";
        body.textContent = item.body;
        content.appendChild(body);
      }

      row.append(logo, content);
      popupNotifList.appendChild(row);
    }
  }

  enabledToggle.checked = settings.enabled;
  if (debugModeToggle) debugModeToggle.checked = Boolean(settings.debugMode);
  providerSelect.value = settings.primaryProvider || "groq";
  renderQueueSummary();
  renderSelectedProvider();
  renderSyncStatus();
  renderLastStatus();
  renderExportBar();
  renderNotifications();
  renderUpdateBanner();
  inspectGoogleHostPermissions();
  inspectActiveTab();

  if (popupSoundPreset) {
    popupSoundPreset.textContent = "";
    for (const preset of SOUND_PRESETS) {
      const option = document.createElement("option");
      option.value = preset.id;
      option.textContent = preset.label;
      popupSoundPreset.appendChild(option);
    }
    popupSoundPreset.value = settings.notificationSoundPreset || "chime";
  }

  // Trigger non-blocking background sync + release check when popup opens
  sendRuntime({
    type: RUNTIME_MESSAGE.BACKGROUND_SYNC_TICK,
    includeUpdateCheck: true,
  }).catch(() => {});

  enabledToggle.addEventListener("change", async () => {
    settings = await saveSettings({ enabled: enabledToggle.checked });
  });

  debugModeToggle?.addEventListener("change", async () => {
    settings = await saveSettings({ debugMode: debugModeToggle.checked });
  });

  grantGooglePermsBtn?.addEventListener("click", async () => {
    if (!chrome.permissions?.request || missingGoogleOrigins.length === 0) return;
    try {
      const granted = await chrome.permissions.request({
        origins: missingGoogleOrigins,
      });
      if (granted) {
        await inspectGoogleHostPermissions();
      }
    } catch {
      // Ignore
    }
  });

  copyDebugBtn?.addEventListener("click", async () => {
    copyDebugBtn.disabled = true;
    const report = await sendRuntime({
      type: RUNTIME_MESSAGE.GET_DEBUG_REPORT,
      tabContext: activeTabDiagnostics,
    });
    const text = report?.reportText || "No diagnostic data available.";
    try {
      await navigator.clipboard.writeText(text);
      copyDebugBtn.textContent = "Copied";
    } catch {
      copyDebugBtn.textContent = "Failed";
    }
    setTimeout(() => {
      copyDebugBtn.disabled = false;
      copyDebugBtn.textContent = "Report";
    }, 1600);
  });

  providerSelect.addEventListener("change", async () => {
    const nextProvider = providerSelect.value;
    settings = await saveSettings({ primaryProvider: nextProvider });
    renderQueueSummary();
    renderSelectedProvider();
  });

  saveKeyBtn.addEventListener("click", async () => {
    const providerId = providerSelect.value;
    const spec = getProviderSpec(providerId);
    const rawKey = apiKeyInput.value.trim();
    const customUrl = customUrlInput.value.trim();

    const granted = await requestProviderOrigin(providerId, customUrl);
    if (!granted) {
      keyFeedback.dataset.kind = "err";
      keyFeedback.textContent = `Host permission declined for ${spec.name}.`;
      return;
    }

    if (providerId === "custom") {
      settings = await saveSettings({
        customBaseUrl: customUrl || "http://localhost:8000/v1",
        customEnabled: true,
        primaryProvider: "custom",
      });
      if (rawKey) await setApiKey("custom", rawKey);
    } else {
      if (!rawKey) {
        keyFeedback.dataset.kind = "err";
        keyFeedback.textContent = `Paste a ${spec.name} API key first.`;
        return;
      }
      await setApiKey(providerId, rawKey);
      settings = await saveSettings({ primaryProvider: providerId });
    }

    apiKeyInput.value = "";
    presenceMap = await getSavedKeyPresenceMap();
    renderQueueSummary();
    renderSelectedProvider();
    if (providersDisclosure) providersDisclosure.open = false;
    keyFeedback.dataset.kind = "ok";
    keyFeedback.textContent = syncProfile?.connected
      ? `${spec.name} saved locally and syncing…`
      : `${spec.name} saved and active in queue.`;

    if (syncProfile?.connected) {
      const syncRes = await sendRuntime({ type: RUNTIME_MESSAGE.SYNC_NOW });
      if (syncRes?.ok && syncRes.profile) {
        syncProfile = syncRes.profile;
        renderSyncStatus();
        keyFeedback.textContent = `${spec.name} saved and encrypted in Neon Postgres.`;
      }
    }
  });

  testKeyBtn.addEventListener("click", async () => {
    const providerId = providerSelect.value;
    const customUrl = customUrlInput.value.trim();
    await requestProviderOrigin(providerId, customUrl);

    testKeyBtn.disabled = true;
    keyFeedback.dataset.kind = "";
    keyFeedback.textContent = "Testing connection…";

    const res = await sendRuntime({
      type: RUNTIME_MESSAGE.TEST_PROVIDER,
      providerId,
      unsavedApiKey: apiKeyInput.value.trim(),
      customBaseUrl: customUrl,
    });

    testKeyBtn.disabled = false;
    if (res?.ok) {
      keyFeedback.dataset.kind = "ok";
      keyFeedback.textContent = `Verified ${res.providerName} (${res.latencyMs} ms).`;
    } else {
      keyFeedback.dataset.kind = "err";
      keyFeedback.textContent = res?.error || "Connection test failed.";
    }
  });

  popupGetCodeBtn?.addEventListener("click", () => {
    const base = normalizeSyncServerUrl(syncProfile?.serverUrl);
    const url = `${base}/?view=library&ext_connect=1`;
    if (chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  });

  async function handlePopupConnectLocalCode() {
    const token = (popupLocalCodeInput?.value || "").trim();
    if (!token) {
      if (popupSyncFeedback) {
        popupSyncFeedback.dataset.kind = "err";
        popupSyncFeedback.textContent = "Paste your lms_ local code first.";
      }
      popupLocalCodeInput?.focus();
      return;
    }

    const base = normalizeSyncServerUrl(syncProfile?.serverUrl);
    const granted = await requestSyncServerOrigin(base);
    if (!granted) {
      if (popupSyncFeedback) {
        popupSyncFeedback.dataset.kind = "err";
        popupSyncFeedback.textContent = "Permission denied for sync service.";
      }
      return;
    }

    if (popupConnectCodeBtn) popupConnectCodeBtn.disabled = true;
    if (popupSyncFeedback) {
      popupSyncFeedback.dataset.kind = "";
      popupSyncFeedback.textContent = "Connecting local code…";
    }

    const res = await sendRuntime({
      type: RUNTIME_MESSAGE.SYNC_SIGNIN,
      token,
    });

    if (popupConnectCodeBtn) popupConnectCodeBtn.disabled = false;

    if (!res?.ok) {
      if (popupSyncFeedback) {
        popupSyncFeedback.dataset.kind = "err";
        popupSyncFeedback.textContent = res?.error || "Invalid or expired local code.";
      }
      return;
    }

    if (popupLocalCodeInput) popupLocalCodeInput.value = "";
    [settings, presenceMap, cacheList, syncProfile] = await Promise.all([
      getSettings(),
      getSavedKeyPresenceMap(),
      getSubtitleCacheList(),
      getCloudSyncProfile(),
    ]);
    renderQueueSummary();
    renderSelectedProvider();
    renderSyncStatus();
    renderLastStatus();
    renderExportBar();
    if (popupSyncFeedback) {
      popupSyncFeedback.dataset.kind = "ok";
      popupSyncFeedback.textContent = "Connected and synced.";
    }
  }

  popupConnectCodeBtn?.addEventListener("click", handlePopupConnectLocalCode);
  popupLocalCodeInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handlePopupConnectLocalCode();
    }
  });

  popupSyncNowBtn?.addEventListener("click", async () => {
    popupSyncNowBtn.disabled = true;
    popupSyncNowBtn.textContent = "Syncing…";
    const res = await sendRuntime({ type: RUNTIME_MESSAGE.SYNC_NOW });
    popupSyncNowBtn.disabled = false;
    popupSyncNowBtn.textContent = "Sync now";
    if (res?.ok && res.profile) {
      syncProfile = res.profile;
      [settings, presenceMap, cacheList] = await Promise.all([
        getSettings(),
        getSavedKeyPresenceMap(),
        getSubtitleCacheList(),
      ]);
      renderQueueSummary();
      renderSelectedProvider();
      renderSyncStatus();
      renderLastStatus();
      renderExportBar();
    } else if (res?.error) {
      popupSyncSummary.textContent = res.error;
    }
  });

  generateNowBtn.addEventListener("click", () => {
    if (setupTabConnected) {
      if (chrome.tabs?.create) {
        chrome.tabs.create({ url: "https://notebooklm.google.com/" });
      } else {
        window.open("https://notebooklm.google.com/", "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (!activeTabId) return;
    generateNowBtn.disabled = true;
    chrome.tabs.sendMessage(
      activeTabId,
      { type: RUNTIME_MESSAGE.TRIGGER_ACTIVE_VIDEO, force: true },
      (res) => {
        generateNowBtn.disabled = false;
        if (chrome.runtime.lastError || !res?.ok) {
          tabDescription.textContent =
            res?.error ||
            "Open a Video or Audio Overview in NotebookLM Studio and click again.";
          return;
        }
        tabDescription.textContent = `Transcribing "${res.title || "Video Overview"}"…`;
      }
    );
  });

  const bindExportButton = (btn, fmt) => {
    btn?.addEventListener("click", () => {
      const target = resolveExportTarget();
      if (!target) return;
      exportSubtitleEntry(target, fmt);
    });
  };
  bindExportButton(downloadLatestSrtBtn, "srt");
  bindExportButton(downloadLatestVttBtn, "vtt");
  bindExportButton(downloadLatestTxtBtn, "txt");
  bindExportButton(downloadLatestMdBtn, "md");
  bindExportButton(downloadLatestCsvBtn, "csv");
  bindExportButton(downloadLatestJsonBtn, "json");

  popupEnableOsNotifBtn?.addEventListener("click", async () => {
    settings = await saveSettings({ desktopNotifications: true });
    await sendRuntime({ type: RUNTIME_MESSAGE.TEST_DESKTOP_NOTIFICATION });
    notifications = await getNotifications();
    renderNotifications();
  });

  popupCheckUpdatesBtn?.addEventListener("click", async () => {
    popupCheckUpdatesBtn.disabled = true;
    popupCheckUpdatesBtn.textContent = "Checking…";
    const res = await sendRuntime({ type: RUNTIME_MESSAGE.CHECK_FOR_UPDATES });
    popupCheckUpdatesBtn.disabled = false;
    popupCheckUpdatesBtn.textContent = "Check updates";
    updateStatus = res?.status || (await getUpdateStatus());
    notifications = await getNotifications();
    renderNotifications();
    await renderUpdateBanner();
  });

  popupApplyUpdateBtn?.addEventListener("click", async () => {
    popupApplyUpdateBtn.disabled = true;
    try {
      let dirHandle = await loadLinkedExtensionDirHandle();
      if (!dirHandle && typeof window.showDirectoryPicker === "function") {
        dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
        await saveLinkedExtensionDirHandle(dirHandle);
        await saveUpdateStatus({ linkedFolderName: dirHandle.name || "lm-subs" });
      }
      if (dirHandle?.requestPermission) {
        await dirHandle.requestPermission({ mode: "readwrite" });
      }
      popupApplyUpdateBtn.textContent = "Updating…";
      const res = await sendRuntime({
        type: RUNTIME_MESSAGE.APPLY_UNPACKED_UPDATE,
      });
      if (!res?.ok && popupUpdateDetail) {
        popupUpdateDetail.textContent =
          res?.error || "Could not apply update automatically. Use Download .zip.";
      }
    } catch (err) {
      if (popupUpdateDetail && err?.name !== "AbortError") {
        popupUpdateDetail.textContent =
          err?.message || "Folder selection canceled.";
      }
    } finally {
      popupApplyUpdateBtn.disabled = false;
      updateStatus = await getUpdateStatus();
      await renderUpdateBanner();
    }
  });

  popupMarkReadBtn?.addEventListener("click", async () => {
    const res = await sendRuntime({
      type: RUNTIME_MESSAGE.MARK_NOTIFICATIONS_READ,
    });
    notifications = res?.notifications || (await getNotifications());
    renderNotifications();
  });

  popupClearNotifBtn?.addEventListener("click", async () => {
    await sendRuntime({ type: RUNTIME_MESSAGE.CLEAR_NOTIFICATIONS });
    notifications = [];
    renderNotifications();
  });

  copyLatestTxtBtn?.addEventListener("click", async () => {
    const target = resolveExportTarget();
    if (!target) return;
    const txt = formatTxt(target.cues, {
      includeTimestamps: true,
      title: target.title,
    });
    try {
      await navigator.clipboard.writeText(txt);
      copyLatestTxtBtn.textContent = "Copied";
    } catch {
      exportSubtitleEntry(target, "txt");
      copyLatestTxtBtn.textContent = "Saved";
    }
    setTimeout(() => {
      copyLatestTxtBtn.textContent = "Copy";
    }, 1200);
  });

  try {
    chrome.storage?.onChanged?.addListener(async (changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.subtitleCache || changes.lastStatus) {
        [lastStatus, cacheList] = await Promise.all([
          getLastStatus(),
          getSubtitleCacheList(),
        ]);
        renderLastStatus();
        renderExportBar();
      }
      if (changes.notifications) {
        notifications = await getNotifications();
        renderNotifications();
      }
      if (changes.updateStatus) {
        updateStatus = await getUpdateStatus();
        await renderUpdateBanner();
      }
      if (changes.settings?.newValue) {
        settings = { ...settings, ...changes.settings.newValue };
      }
    });
    chrome.runtime?.onMessage?.addListener((msg) => {
      if (msg?.type === RUNTIME_MESSAGE.SUBTITLES_READY && settings.soundAlerts) {
        playCompletionChimeSound({
          win: window,
          preset: settings.notificationSoundPreset || "chime",
          volume: Number(settings.notificationSoundVolume) || 75,
        }).catch(() => {});
      }
      if (msg?.type === RUNTIME_MESSAGE.PLAY_NOTIFICATION_SOUND) {
        playCompletionChimeSound({
          win: window,
          preset: msg.preset || settings.notificationSoundPreset || "chime",
          volume: Number(msg.volume ?? settings.notificationSoundVolume) || 75,
          force: true,
        }).catch(() => {});
      }
      return false;
    });
  } catch {
    // Ignore
  }

  const openOptions = () => chrome.runtime.openOptionsPage();
  openQueueBtn.addEventListener("click", openOptions);
  openOptionsBtn.addEventListener("click", openOptions);
  popupOpenSyncBtn?.addEventListener("click", openOptions);

  popupOpenStatsBtn?.addEventListener("click", () => {
    const url = "https://lm-subs.vercel.app/stats";
    if (chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  });

  popupRefreshStatsBtn?.addEventListener("click", () => {
    renderPopupStats();
  });

  popupSoundPreset?.addEventListener("change", async () => {
    unlockChimeAudio(window);
    settings = await saveSettings({
      notificationSoundPreset: popupSoundPreset.value || "chime",
    });
    await playCompletionChimeSound({
      win: window,
      preset: popupSoundPreset.value,
      volume: Number(settings.notificationSoundVolume) || 75,
      force: true,
    });
  });

  popupPreviewSoundBtn?.addEventListener("click", async () => {
    unlockChimeAudio(window);
    await playCompletionChimeSound({
      win: window,
      preset: popupSoundPreset?.value || settings.notificationSoundPreset || "chime",
      volume: Number(settings.notificationSoundVolume) || 75,
      force: true,
    });
  });

  await renderPopupStats();
}

document.addEventListener("DOMContentLoaded", initPopup);
