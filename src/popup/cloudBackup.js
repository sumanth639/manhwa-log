// Wires the "Cloud backup (Google Drive)" controls and first-install onboarding.
const META_KEY = "manhwa_drive_meta";
const STORAGE_KEY = "manhwa_tracker_list";
const SETTINGS_KEY = "manhwa_tracker_settings";

export function formatDriveState(res) {
  const lastText = res.lastSyncAt
    ? new Date(res.lastSyncAt).toLocaleString()
    : null;
  const lastSyncedText = lastText ? `Last synced: ${lastText}` : "Last synced: Never";

  if (res.syncing) {
    return {
      pillVisible: true,
      pillState: "syncing",
      pillText: "Syncing…",
      pillTitle: "Syncing changes to Google Drive...",
      hint: "Status: Syncing changes to Google Drive...",
      lastSyncedText,
    };
  }

  if (res.lastSyncError || res.needsReauth) {
    const errText = res.lastSyncError || "Google authorization expired. Reconnect in Settings.";
    return {
      pillVisible: true,
      pillState: "failed",
      pillText: "Sync failed",
      pillTitle: `Sync failed: ${errText}`,
      hint: `Status: Sync failed — ${errText}`,
      lastSyncedText,
    };
  }

  if (res.pendingSync && (res.connected || res.autoBackup || res.lastSyncAt)) {
    return {
      pillVisible: true,
      pillState: "pending",
      pillText: "Pending",
      pillTitle: "Local changes waiting to sync to Google Drive",
      hint: res.autoBackup
        ? "Status: Pending sync to Google Drive..."
        : "Status: Local changes not yet backed up.",
      lastSyncedText,
    };
  }

  if (res.lastSyncAt && res.connected) {
    return {
      pillVisible: true,
      pillState: "synced",
      pillText: "Synced",
      pillTitle: `Synced · ${lastSyncedText}`,
      hint: "Status: Synced with Google Drive.",
      lastSyncedText,
    };
  }

  if (res.lastSyncAt) {
    return {
      pillVisible: false,
      pillState: "",
      pillText: "",
      pillTitle: "",
      hint: "Disconnected from Google Drive.",
      lastSyncedText,
    };
  }

  if (res.connected) {
    return {
      pillVisible: false,
      pillState: "",
      pillText: "",
      pillTitle: "",
      hint: "Connected. No backup made from this browser yet.",
      lastSyncedText,
    };
  }

  return {
    pillVisible: false,
    pillState: "",
    pillText: "",
    pillTitle: "",
    hint: "Not backed up yet. Your list only exists in this browser.",
    lastSyncedText,
  };
}

export function initCloudBackup(loadData) {
  const backupBtn = document.getElementById("driveBackupBtn");
  const restoreBtn = document.getElementById("driveRestoreBtn");
  const autoToggle = document.getElementById("driveAutoToggle");
  const disconnectBtn = document.getElementById("driveDisconnectBtn");
  const hintEl = document.getElementById("driveHint");
  const lastSyncedEl = document.getElementById("driveLastSynced");
  const statusEl = document.getElementById("driveStatus");
  const syncIndicator = document.getElementById("syncIndicator");
  const syncIndicatorText = document.getElementById("syncIndicatorText");

  const onboardingEl = document.getElementById("driveOnboarding");
  const onboardingConnectBtn = document.getElementById("onboardingConnectBtn");
  const onboardingConnectText = document.getElementById("onboardingConnectText");
  const onboardingLaterBtn = document.getElementById("onboardingLaterBtn");
  const onboardingErrorEl = document.getElementById("onboardingError");

  if (!backupBtn || !restoreBtn) return () => {};

  const send = (message) =>
    new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError || !res) {
          resolve({ success: false, error: chrome.runtime.lastError?.message || "No response." });
        } else {
          resolve(res);
        }
      });
    });

  let statusTimer = null;
  let hidePillTimer = null;
  let fadePillTimer = null;
  let hadActiveSync = false;
  let prevLastSyncAt = null;
  let hasInitialized = false;

  function showStatus(text, kind) {
    clearTimeout(statusTimer);
    statusEl.textContent = text;
    statusEl.classList.toggle("is-success", kind === "success");
    statusEl.classList.toggle("is-error", kind === "error");
    if (text) {
      statusTimer = setTimeout(() => {
        statusEl.textContent = "";
        statusEl.classList.remove("is-success", "is-error");
      }, 5000);
    }
  }

  function clearPillTimers() {
    clearTimeout(hidePillTimer);
    clearTimeout(fadePillTimer);
  }

  function hidePillNow() {
    clearPillTimers();
    if (!syncIndicator) return;
    syncIndicator.classList.remove("is-fading");
    syncIndicator.hidden = true;
  }

  function schedulePillDisappear() {
    clearPillTimers();
    if (!syncIndicator) return;
    hidePillTimer = setTimeout(() => {
      syncIndicator.classList.add("is-fading");
      fadePillTimer = setTimeout(() => {
        syncIndicator.classList.remove("is-fading");
        syncIndicator.hidden = true;
      }, 240);
    }, 1800);
  }

  function setBusy(busy) {
    backupBtn.disabled = busy;
    restoreBtn.disabled = busy;
  }

  function setOnboardingBusy(busy) {
    if (onboardingConnectBtn) onboardingConnectBtn.disabled = busy;
    if (onboardingLaterBtn) onboardingLaterBtn.disabled = busy;
  }

  function applyStatusUI(res) {
    autoToggle.checked = !!res.autoBackup;
    disconnectBtn.hidden = !res.connected && !res.needsReauth;
    const view = formatDriveState(res);
    hintEl.textContent = view.hint;
    if (lastSyncedEl) lastSyncedEl.textContent = view.lastSyncedText;

    if (syncIndicator && syncIndicatorText) {
      const justCompletedSync =
        view.pillState === "synced" &&
        (hadActiveSync || (hasInitialized && prevLastSyncAt !== null && res.lastSyncAt > prevLastSyncAt));

      if (view.pillState === "syncing") {
        clearPillTimers();
        hadActiveSync = true;
        syncIndicator.classList.remove("is-fading");
        syncIndicator.hidden = false;
        syncIndicator.dataset.state = "syncing";
        syncIndicatorText.textContent = view.pillText;
        syncIndicator.title = view.pillTitle;
      } else if (view.pillState === "pending") {
        // Keep waiting-for-debounce changes out of the floating bottom-right pill
        // so it only shows Syncing -> Synced -> disappear (or Sync failed).
        hadActiveSync = true;
        hidePillNow();
      } else if (view.pillState === "failed") {
        clearPillTimers();
        hadActiveSync = false;
        syncIndicator.classList.remove("is-fading");
        syncIndicator.hidden = false;
        syncIndicator.dataset.state = "failed";
        syncIndicatorText.textContent = view.pillText;
        syncIndicator.title = view.pillTitle;
      } else if (justCompletedSync) {
        hadActiveSync = false;
        syncIndicator.classList.remove("is-fading");
        syncIndicator.hidden = false;
        syncIndicator.dataset.state = "synced";
        syncIndicatorText.textContent = view.pillText;
        syncIndicator.title = view.pillTitle;
        schedulePillDisappear();
      } else if (view.pillState !== "synced") {
        hadActiveSync = false;
        hidePillNow();
      }
    }

    hasInitialized = true;
    prevLastSyncAt = res.lastSyncAt || prevLastSyncAt;

    if (onboardingEl) {
      onboardingEl.hidden = !res.shouldShowOnboarding;
    }
  }

  async function refresh() {
    const res = await send({ type: "DRIVE_STATUS" });
    if (!res.success) return;
    applyStatusUI(res);
  }

  if (onboardingConnectBtn) {
    onboardingConnectBtn.addEventListener("click", async () => {
      setOnboardingBusy(true);
      if (onboardingErrorEl) {
        onboardingErrorEl.hidden = true;
        onboardingErrorEl.textContent = "";
      }
      if (onboardingConnectText) {
        onboardingConnectText.textContent = "Connecting…";
      } else {
        onboardingConnectBtn.textContent = "Connecting…";
      }
      const res = await send({ type: "DRIVE_ONBOARDING_CONNECT" });
      setOnboardingBusy(false);
      if (onboardingConnectText) {
        onboardingConnectText.textContent = "Connect Google Drive";
      } else {
        onboardingConnectBtn.textContent = "Connect Google Drive";
      }

      if (res.success) {
        hadActiveSync = true;
        if (onboardingEl) onboardingEl.hidden = true;
        loadData();
        refresh();
      } else if (onboardingErrorEl) {
        onboardingErrorEl.textContent = res.error || "Could not connect Google Drive.";
        onboardingErrorEl.hidden = false;
      }
    });
  }

  if (onboardingLaterBtn) {
    onboardingLaterBtn.addEventListener("click", async () => {
      setOnboardingBusy(true);
      await send({ type: "DRIVE_ONBOARDING_DISMISS" });
      setOnboardingBusy(false);
      if (onboardingEl) onboardingEl.hidden = true;
      refresh();
    });
  }

  backupBtn.addEventListener("click", async () => {
    setBusy(true);
    hadActiveSync = true;
    showStatus("Backing up...");
    const res = await send({ type: "DRIVE_BACKUP" });
    setBusy(false);
    if (res.success) {
      if (res.skipped) {
        showStatus("Your list is empty here, so the cloud backup was left untouched.", "error");
      } else if (res.restoredFirst) {
        showStatus(`\u2713 Merged with your cloud copy and backed up (${res.count} titles).`, "success");
        loadData();
      } else {
        showStatus(`\u2713 Backed up ${res.count} titles to Google Drive.`, "success");
      }
    } else {
      showStatus(`\u2717 ${res.error}`, "error");
    }
    refresh();
  });

  restoreBtn.addEventListener("click", async () => {
    setBusy(true);
    showStatus("Restoring...");
    const res = await send({ type: "DRIVE_RESTORE" });
    setBusy(false);
    if (res.success) {
      showStatus(`\u2713 Restored. You now have ${res.total} titles.`, "success");
      loadData();
    } else {
      showStatus(`\u2717 ${res.error}`, "error");
    }
    refresh();
  });

  autoToggle.addEventListener("change", async () => {
    const wanted = autoToggle.checked;
    const res = await send({ type: "DRIVE_SET_AUTO", value: wanted });
    if (!res.success) {
      autoToggle.checked = !wanted;
      showStatus(`\u2717 ${res.error}`, "error");
    } else if (wanted) {
      showStatus("\u2713 Auto-backup on. Your list will sync to Drive after you read.", "success");
    }
    refresh();
  });

  disconnectBtn.addEventListener("click", async () => {
    await send({ type: "DRIVE_DISCONNECT" });
    showStatus("Disconnected from Google Drive. Your cloud backup is kept.", "success");
    refresh();
  });

  if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[META_KEY]) refresh();
      if (changes[STORAGE_KEY] || changes[SETTINGS_KEY]) loadData();
    });
  }

  document.getElementById("settingsToggle")?.addEventListener("click", refresh);
  refresh();
  return refresh;
}
