// Registers background listeners and routes extension messages.
import {
  STORAGE_KEY,
  SETTINGS_KEY,
  getList,
  saveList,
  getSettings,
  getTombstones,
  getTombstoneOverflow,
  isTombstoned,
  recordTombstone,
  clearTombstone,
} from "./storage.js";
import { getAnalytics } from "./analytics.js";
import { fuzzyTitleMatch } from "./matcher.js";
import { updateProgress } from "./progress.js";
import { searchAcrossSites } from "./search/index.js";
import {
  AUTO_ALARM,
  driveBackup,
  driveRestore,
  driveStatus,
  driveSetAuto,
  driveDisconnect,
  driveConnectOnboarding,
  driveDismissOnboarding,
  ensureAutoSyncBootstrapped,
  markPendingChange,
  preparePendingChange,
  isStorageSyncSuppressed,
  runWithSuppressedStorageSync,
  runAutoBackup,
  describeError,
} from "./drive.js";

// The content script cannot always observe SPA URL changes by itself, so the
// background worker relays browser-level updates back into the active tab.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    chrome.tabs.sendMessage(tabId, { type: "URL_CHANGED", url: changeInfo.url }).catch(() => {});
  }
});

// Google Drive auto-backup: sync reading list, settings, and meaningful scroll
// progress changes (debounced). Deletions bypass debounce inside DELETE_ENTRY.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || isStorageSyncSuppressed()) return;

  if (changes[STORAGE_KEY] || changes[SETTINGS_KEY]) {
    markPendingChange({ immediate: false });
    return;
  }

  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith("scroll::")) continue;
    const prev = typeof change.oldValue === "number" ? change.oldValue : -1;
    const next = typeof change.newValue === "number" ? change.newValue : -1;
    if (Math.abs(next - prev) >= 0.02 || (prev < 0 && next >= 0)) {
      markPendingChange({ immediate: false });
      break;
    }
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_ALARM) return runAutoBackup();
});

// Detect existing Google Drive authorization on startup or install/reinstall,
// auto-enable auto-sync, restore cloud backup if needed, and flush pending syncs.
chrome.runtime.onStartup?.addListener(() => {
  ensureAutoSyncBootstrapped();
});

chrome.runtime.onInstalled?.addListener(() => {
  ensureAutoSyncBootstrapped();
});

const driveHandlers = {
  DRIVE_STATUS: () => driveStatus(),
  DRIVE_BACKUP: () => driveBackup(true),
  DRIVE_RESTORE: () => driveRestore(),
  DRIVE_SET_AUTO: (message) => driveSetAuto(message.value),
  DRIVE_DISCONNECT: () => driveDisconnect(),
  DRIVE_ONBOARDING_CONNECT: () => driveConnectOnboarding(),
  DRIVE_ONBOARDING_DISMISS: () => driveDismissOnboarding(),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (driveHandlers[message.type]) {
    driveHandlers[message.type](message)
      .then((result) => sendResponse({ success: true, ...result }))
      .catch((err) => sendResponse({ success: false, error: describeError(err) }));
    return true;
  }

  if (message.type === "GET_MANTA_DATA") {
    if (!sender.tab || !sender.tab.id) {
      sendResponse(null);
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      func: () => window.MantaDataLayer,
      world: "MAIN"
    }).then(res => {
      sendResponse(res[0]?.result || null);
    }).catch(() => {
      sendResponse(null);
    });
    return true;
  }

  // Detection reports from the content script funnel through one update path
  // so deduplication, analytics, and badges stay in sync.
  if (message.type === "CHAPTER_DETECTED") {
    updateProgress(message.data).then(entry => {
      sendResponse({ success: true, entry });
    }).catch(err => {
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }

  if (message.type === "GET_LIST") {
    getList().then(list => sendResponse({ list }));
    return true;
  }

  if (message.type === "DELETE_ENTRY") {
    getList().then(async list => {
      const removed = list.find(item => item.id === message.id);
      const filtered = list.filter(item => item.id !== message.id);

      await runWithSuppressedStorageSync(async () => {
        await saveList(filtered);
        if (removed) {
          await recordTombstone(removed);
          // Remove orphaned scroll positions for the deleted entry so Drive
          // backups and storage stay clean.
          const activeUrls = new Set();
          for (const item of filtered) {
            if (item?.lastURL) activeUrls.add(item.lastURL);
            for (const s of item?.sources || []) {
              if (s?.url) activeUrls.add(s.url);
            }
          }
          const scrollKeysToRemove = [];
          if (removed.lastURL && !activeUrls.has(removed.lastURL)) {
            scrollKeysToRemove.push(`scroll::${removed.lastURL}`);
          }
          for (const s of removed.sources || []) {
            if (s?.url && !activeUrls.has(s.url)) {
              const k = `scroll::${s.url}`;
              if (!scrollKeysToRemove.includes(k)) scrollKeysToRemove.push(k);
            }
          }
          if (scrollKeysToRemove.length) {
            await chrome.storage.local.remove(scrollKeysToRemove);
          }
        }
      });

      // Commit pendingSync state before replying to the popup, then execute
      // immediate Drive sync in the background so deletion reaches Drive before
      // any uninstall/reinstall.
      const { syncPromise } = await preparePendingChange({ immediate: true });
      sendResponse({ success: true });
      await syncPromise;
    });
    return true;
  }

  if (message.type === "GET_SETTINGS") {
    getSettings().then(settings => sendResponse({ settings }));
    return true;
  }

  if (message.type === "SAVE_SETTINGS") {
    const settingsWithTs = { ...message.settings, updatedAt: Date.now() };
    chrome.storage.local.set({ [SETTINGS_KEY]: settingsWithTs }).then(() => {
      sendResponse({ success: true });
    });
    return true;
  }

  // Manual add reuses the same pipeline as automatic detection for consistency.
  if (message.type === "MANUAL_ADD") {
    updateProgress(message.data).then(entry => {
      sendResponse({ success: true, entry });
    });
    return true;
  }

  if (message.type === "EXPORT_LIST") {
    getList().then(list => {
      sendResponse({ list });
    });
    return true;
  }

  // Import merges by fuzzy title so mirror-site titles can collapse into the
  // same entry instead of duplicating the reading list, while blocking stale
  // backups from resurrecting titles deleted more recently.
  if (message.type === "IMPORT_LIST") {
    Promise.all([getList(), getTombstones(), getTombstoneOverflow()]).then(async ([existingList, tombstones, overflow]) => {
      const newList = message.list;
      const merged = [...existingList];

      for (const newItem of newList) {
        if (isTombstoned(newItem, tombstones, overflow)) continue;

        const existingMatch = fuzzyTitleMatch(newItem.title, merged);
        const idx = existingMatch ? merged.indexOf(existingMatch) : -1;

        if (idx >= 0) {
          if (newItem.lastChapter > merged[idx].lastChapter) {
            merged[idx] = { ...newItem };
          }
        } else {
          merged.unshift(newItem);
        }

        await clearTombstone(newItem.title, newItem.id, newItem.updatedAt || Date.now());
      }

      merged.sort((a, b) => b.updatedAt - a.updatedAt);
      await saveList(merged);
      sendResponse({ success: true });
    });
    return true;
  }

  if (message.type === "GET_ANALYTICS") {
    getAnalytics().then(analytics => sendResponse({ analytics }));
    return true;
  }

  if (message.type === "UPDATE_ENTRY_FIELD") {
    getList().then(async list => {
      const idx = list.findIndex(item => item.id === message.id);
      if (idx >= 0) {
        list[idx] = { ...list[idx], [message.field]: message.value };
        await saveList(list);
      }
      sendResponse({ success: true });
    });
    return true;
  }

  if (message.type === "SEARCH_SITES") {
    const q = (message.query || "").trim();
    if (!q) { sendResponse({ results: [] }); return true; }
    searchAcrossSites(q).then(results => sendResponse({ results }));
    return true;
  }
});
