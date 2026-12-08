// Handles theme persistence and dynamic local storage usage display.
import { state } from "./state.js";

const DEFAULT_STORAGE_HINT =
  "Your reading list and settings currently use this amount of local storage.";

let storageDebounceTimer = null;
let activeStoragePromise = null;

export function setTheme(dark, persist = true) {
  state.isDark = dark;
  const app = document.getElementById("app");
  app.classList.toggle("dark", dark);
  app.classList.toggle("light", !dark);
  document.getElementById("lightOpt").classList.toggle("selected", !dark);
  document.getElementById("darkOpt").classList.toggle("selected", dark);

  if (persist) {
    chrome.runtime.sendMessage({
      type: "SAVE_SETTINGS",
      settings: { isDark: dark, sortType: state.sortType },
    });
  }
}

export function formatStorageBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "Unavailable";
  }
  if (bytes === 0) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) {
    const safeKb = kb < 0.1 ? 0.1 : kb;
    return `${safeKb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

function readExtensionStorageBytes() {
  if (typeof chrome === "undefined" || !chrome.storage?.local?.getBytesInUse) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null);
    };
    try {
      const maybePromise = chrome.storage.local.getBytesInUse(null, (bytes) => {
        if (chrome.runtime?.lastError) {
          finish(null);
        } else {
          finish(bytes);
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(finish, () => finish(null));
      }
    } catch {
      finish(null);
    }
  });
}

export async function getStorageUsageInfo() {
  const extensionBytes = await readExtensionStorageBytes();

  if (extensionBytes === null) {
    return {
      extensionBytes: null,
      formattedUsage: "Unavailable",
      hint: "Storage usage is currently unavailable.",
    };
  }

  return {
    extensionBytes,
    formattedUsage: formatStorageBytes(extensionBytes),
    hint: DEFAULT_STORAGE_HINT,
  };
}

async function refreshStorageDOM() {
  if (activeStoragePromise) return activeStoragePromise;
  activeStoragePromise = (async () => {
    const usedEl = document.getElementById("storageUsed");
    const hintEl = document.getElementById("storageHint");
    if (!usedEl && !hintEl) return null;

    const info = await getStorageUsageInfo();
    if (usedEl) usedEl.textContent = info.formattedUsage;
    if (hintEl) hintEl.textContent = info.hint;
    return info;
  })().finally(() => {
    activeStoragePromise = null;
  });
  return activeStoragePromise;
}

export function updateStorageMeter({ immediate = false } = {}) {
  if (typeof document === "undefined") return Promise.resolve(null);
  if (immediate) {
    clearTimeout(storageDebounceTimer);
    storageDebounceTimer = null;
    return refreshStorageDOM();
  }
  clearTimeout(storageDebounceTimer);
  return new Promise((resolve) => {
    storageDebounceTimer = setTimeout(() => {
      storageDebounceTimer = null;
      refreshStorageDOM().then(resolve);
    }, 80);
  });
}
