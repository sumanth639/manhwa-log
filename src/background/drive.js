// Google Drive cloud backup (hidden app-data folder, so it never clutters the
// user's visible Drive). Works with chrome.identity + the drive.appdata scope.
import {
  STORAGE_KEY,
  SETTINGS_KEY,
  TOMBSTONES_KEY,
  TOMBSTONE_OVERFLOW_KEY,
  getList,
  getTombstones,
  getTombstoneOverflow,
  findTombstone,
  mergeTombstones,
  pruneTombstonesWithOverflow,
} from "./storage.js";
import { ANALYTICS_KEY } from "./analytics.js";
import { fuzzyTitleMatch } from "./matcher.js";

export const AUTO_ALARM = "manhwa-drive-auto-backup";
export const META_KEY = "manhwa_drive_meta";
const BACKUP_NAME = "manhwa-log-backup.json";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FETCH_TIMEOUT_MS = 15000;
const MAX_CONFLICT_RETRIES = 3;

let mutationSeq = 0;
let suppressStorageDepth = 0;
let activeBackupPromise = null;
let queuedBackup = null;
let queuedPromise = null;
let activeRestorePromise = null;
let metaQueue = Promise.resolve();
let bootstrapPromise = null;
let debounceSyncTimer = null;

export function isStorageSyncSuppressed() {
  return suppressStorageDepth > 0;
}

export async function runWithSuppressedStorageSync(fn) {
  suppressStorageDepth++;
  try {
    return await fn();
  } finally {
    // Allow any async storage.onChanged microtasks/callbacks from this write
    // to observe the suppressed flag before clearing it.
    await new Promise((r) => setTimeout(r, 0));
    suppressStorageDepth = Math.max(0, suppressStorageDepth - 1);
  }
}

/* ---------------- meta (small local flags) ---------------- */

const DEFAULT_META = {
  autoBackup: false,
  autoBackupExplicitlyOff: false,
  onboardingChoice: null, // null | "connected" | "later" | "disconnected"
  lastSyncAt: null,
  pendingSync: false,
  syncing: false,
  lastSyncError: null,
  needsReauth: false,
  lastRemoteModifiedTime: null,
  lastRemoteEtag: null,
  lastHeadRevisionId: null,
  lastSyncedRevision: 0,
};

export async function getMeta() {
  const res = await chrome.storage.local.get(META_KEY);
  return { ...DEFAULT_META, ...(res[META_KEY] || {}) };
}

function setMeta(patchOrFn) {
  metaQueue = metaQueue
    .catch(() => {})
    .then(async () => {
      const current = await getMeta();
      const patch = typeof patchOrFn === "function" ? patchOrFn(current) : patchOrFn;
      const next = { ...current, ...patch };
      await chrome.storage.local.set({ [META_KEY]: next });
      return next;
    });
  return metaQueue;
}

/* ---------------- auth + fetch ---------------- */

function getAuthToken(interactive) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (result) => {
      const token = typeof result === "string" ? result : result?.token;
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError?.message || "Not signed in to Google."));
      } else {
        resolve(token);
      }
    });
  });
}

function isAuthError(err) {
  const msg = (err && err.message) || String(err);
  return /not signed in|oauth2 not granted|did not approve|canceled|cancelled|closed|revoked|invalid_grant|unauthorized|401/i.test(msg);
}

function isOfflineError(err) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  const msg = (err && err.message) || String(err);
  return /failed to fetch|networkerror|network request failed|offline|aborted|timeout/i.test(msg);
}

export function describeError(err) {
  const msg = (err && err.message) || String(err);
  if (/did not approve|canceled|cancelled|closed/i.test(msg)) {
    return "Google sign-in was cancelled.";
  }
  if (/bad client id|invalid_client|YOUR_CLIENT_ID|client_id/i.test(msg)) {
    return "Google sign-in is not set up: check the OAuth client ID in manifest.json.";
  }
  if (/not signed in|OAuth2 not granted|revoked|invalid_grant|sign in/i.test(msg)) {
    return "Google authorization expired or was revoked. Reconnect in Settings.";
  }
  if (isOfflineError(err)) {
    return "Offline or network unreachable. Will retry when back online.";
  }
  return msg;
}

async function authedFetch(url, options = {}, interactive = true, canRetry = true) {
  const token = await getAuthToken(interactive);
  const res = await fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` },
  });
  // Cached tokens expire; drop it and try once more with a fresh one.
  if (res.status === 401 && canRetry) {
    await new Promise((r) => chrome.identity.removeCachedAuthToken({ token }, r));
    return authedFetch(url, options, interactive, false);
  }
  if (!res.ok) {
    const err = new Error(`Google Drive error (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res;
}

/* ---------------- Drive file helpers ---------------- */

async function findBackupFiles(interactive) {
  const params = new URLSearchParams({
    spaces: "appDataFolder",
    q: `name='${BACKUP_NAME}' and trashed=false`,
    fields: "files(id,modifiedTime,headRevisionId)",
    orderBy: "modifiedTime desc",
    pageSize: "10",
  });
  const res = await authedFetch(`${DRIVE_API}/files?${params}`, {}, interactive);
  const data = await res.json();
  const files = Array.isArray(data.files) ? data.files : [];
  return {
    primary: files[0] || null,
    duplicates: files.slice(1),
  };
}

async function downloadBackup(fileId, interactive) {
  const res = await authedFetch(`${DRIVE_API}/files/${fileId}?alt=media`, {}, interactive);
  const etag = res.headers?.get?.("etag") || null;
  const data = await res.json();
  return { data, etag };
}

async function uploadBackup(fileId, payload, interactive, ifMatchEtag = null) {
  const boundary = "manhwa_log_" + Math.random().toString(36).slice(2);
  const metadata = fileId ? { name: BACKUP_NAME } : { name: BACKUP_NAME, parents: ["appDataFolder"] };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(payload)}\r\n` +
    `--${boundary}--`;

  const url = fileId
    ? `${UPLOAD_API}/files/${fileId}?uploadType=multipart&fields=id,modifiedTime,headRevisionId`
    : `${UPLOAD_API}/files?uploadType=multipart&fields=id,modifiedTime,headRevisionId`;

  const headers = { "Content-Type": `multipart/related; boundary=${boundary}` };
  if (fileId && ifMatchEtag) {
    headers["If-Match"] = ifMatchEtag;
  }

  const res = await authedFetch(
    url,
    {
      method: fileId ? "PATCH" : "POST",
      headers,
      body,
    },
    interactive,
  );
  const etag = res.headers?.get?.("etag") || null;
  const json = await res.json();
  return { ...json, etag };
}

async function deleteDriveFile(fileId, interactive) {
  try {
    await authedFetch(`${DRIVE_API}/files/${fileId}`, { method: "DELETE" }, interactive);
  } catch (err) {
    console.warn("[Manhwa Log] Failed to remove duplicate backup file:", err.message);
  }
}

/* ---------------- local data <-> backup payload ---------------- */

async function collectLocal(revision = 0) {
  const all = await chrome.storage.local.get(null);
  const scroll = {};
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith("scroll::")) scroll[key] = value;
  }
  const { tombstones, overflow } = pruneTombstonesWithOverflow(
    all[TOMBSTONES_KEY] || {},
    all[TOMBSTONE_OVERFLOW_KEY],
  );
  return {
    app: "manhwa-log",
    schema: 2,
    revision,
    exportedAt: Date.now(),
    list: all[STORAGE_KEY] || [],
    tombstones,
    tombstoneOverflow: overflow,
    settings: all[SETTINGS_KEY] || {},
    analytics: all[ANALYTICS_KEY] || null,
    scroll,
  };
}

// Filters out items superseded by deletion tombstones (including overflow
// hashes), clears tombstones when an item is re-read strictly after deletion,
// and merges remaining items by fuzzy title keeping the higher chapter.
export function mergeLists(existingList, incomingList, tombstones = {}, overflow = null) {
  const nextTombstones = { ...tombstones };
  const nextOverflow = {
    watermark: typeof overflow?.watermark === "number" ? overflow.watermark : 0,
    evicted: { ...(overflow?.evicted || {}) },
  };

  const filterAlive = (items) => {
    const alive = [];
    for (const item of items || []) {
      if (!item || !item.title) continue;
      const match = findTombstone(item, nextTombstones, nextOverflow);
      if (match) {
        const itemUpdatedAt = typeof item.updatedAt === "number" ? item.updatedAt : 0;
        if (match.tombstone.deletedAt >= itemUpdatedAt) {
          continue;
        }
        if (match.source === "recent") {
          delete nextTombstones[match.key];
        } else {
          delete nextOverflow.evicted[match.key];
        }
      }
      alive.push(item);
    }
    return alive;
  };

  const aliveLocal = filterAlive(existingList);
  const aliveIncoming = filterAlive(incomingList);
  const merged = aliveLocal.map((item) => ({ ...item }));

  aliveIncoming.forEach((item) => {
    const match = fuzzyTitleMatch(item.title, merged);
    const idx = match ? merged.indexOf(match) : -1;
    if (idx >= 0) {
      const incomingCh = item.lastChapter || 0;
      const existingCh = merged[idx].lastChapter || 0;
      if (
        incomingCh > existingCh ||
        (incomingCh === existingCh && (item.updatedAt || 0) > (merged[idx].updatedAt || 0))
      ) {
        merged[idx] = { ...item };
      }
    } else {
      merged.unshift({ ...item });
    }
  });

  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const pruned = pruneTombstonesWithOverflow(nextTombstones, nextOverflow);
  return { merged, tombstones: pruned.tombstones, overflow: pruned.overflow };
}

function collectEntryUrls(list) {
  const urls = new Set();
  for (const item of list || []) {
    if (item?.lastURL) urls.add(item.lastURL);
    for (const s of item?.sources || []) {
      if (s?.url) urls.add(s.url);
    }
  }
  return urls;
}

function mapUpdatedAtByUrl(list) {
  const map = new Map();
  for (const item of list || []) {
    const ts = item?.updatedAt || 0;
    if (item?.lastURL) map.set(item.lastURL, Math.max(map.get(item.lastURL) || 0, ts));
    for (const s of item?.sources || []) {
      if (s?.url) map.set(s.url, Math.max(map.get(s.url) || 0, ts));
    }
  }
  return map;
}

async function applyRemote(remote) {
  if (!remote || !Array.isArray(remote.list)) {
    throw new Error("Backup file in Drive is not valid.");
  }

  const [localList, localTombstones, localOverflow] = await Promise.all([
    getList(),
    getTombstones(),
    getTombstoneOverflow(),
  ]);
  const mergedTombstoneState = mergeTombstones(
    localTombstones,
    remote.tombstones || {},
    localOverflow,
    remote.tombstoneOverflow || null,
  );
  const {
    merged,
    tombstones: finalTombstones,
    overflow: finalOverflow,
  } = mergeLists(
    localList,
    remote.list,
    mergedTombstoneState.tombstones,
    mergedTombstoneState.overflow,
  );

  const local = await chrome.storage.local.get(null);
  const localSettings = local[SETTINGS_KEY] || {};
  const localSettingsTs = localSettings.updatedAt || 0;
  const remoteSettingsTs = remote.settings?.updatedAt || 0;

  const toSet = {
    [STORAGE_KEY]: merged,
    [TOMBSTONES_KEY]: finalTombstones,
    [TOMBSTONE_OVERFLOW_KEY]: finalOverflow,
  };

  if (
    remote.settings &&
    Object.keys(remote.settings).length > 0 &&
    (Object.keys(localSettings).length === 0 || remoteSettingsTs > localSettingsTs)
  ) {
    toSet[SETTINGS_KEY] = remote.settings;
  }

  const localTotal = local[ANALYTICS_KEY]?.totalChapters || 0;
  if (remote.analytics && (remote.analytics.totalChapters || 0) > localTotal) {
    toSet[ANALYTICS_KEY] = remote.analytics;
  }

  // Merge scroll positions safely: restore missing ones and accept newer remote
  // scroll positions when the remote series entry is newer than local, while
  // never restoring scroll positions for deleted/tombstoned titles.
  const activeUrls = collectEntryUrls(merged);
  const localUrlTs = mapUpdatedAtByUrl(localList);
  const remoteUrlTs = mapUpdatedAtByUrl(remote.list);
  const remoteDeletedUrls = new Set();
  for (const item of remote.list) {
    if (!activeUrls.has(item.lastURL)) {
      if (item.lastURL) remoteDeletedUrls.add(item.lastURL);
      for (const s of item.sources || []) {
        if (s?.url && !activeUrls.has(s.url)) remoteDeletedUrls.add(s.url);
      }
    }
  }

  let localHasNewerScroll = false;
  for (const [key, value] of Object.entries(remote.scroll || {})) {
    if (!key.startsWith("scroll::")) continue;
    const url = key.slice(8);
    if (remoteDeletedUrls.has(url)) continue;
    const rTs = remoteUrlTs.get(url) || remote.exportedAt || 0;
    const lTs = localUrlTs.get(url) || 0;
    if (local[key] === undefined || rTs > lTs) {
      toSet[key] = value;
    } else if (local[key] !== value && lTs > rTs) {
      localHasNewerScroll = true;
    }
  }
  for (const key of Object.keys(local)) {
    if (key.startsWith("scroll::") && activeUrls.has(key.slice(8)) && remote.scroll?.[key] === undefined) {
      localHasNewerScroll = true;
      break;
    }
  }

  await runWithSuppressedStorageSync(async () => {
    await chrome.storage.local.set(toSet);
  });

  // Determine whether local contains additions/progress/deletions/settings not yet in remote.
  const remoteAlive = remote.list.filter((item) => {
    const match = findTombstone(item, finalTombstones, finalOverflow);
    return !match || (item.updatedAt || 0) > match.tombstone.deletedAt;
  });

  let localHasNewerEntries = merged.length !== remoteAlive.length;
  if (!localHasNewerEntries) {
    for (const item of merged) {
      const rMatch = fuzzyTitleMatch(item.title, remoteAlive);
      if (!rMatch || (item.lastChapter || 0) > (rMatch.lastChapter || 0) || (item.updatedAt || 0) > (rMatch.updatedAt || 0)) {
        localHasNewerEntries = true;
        break;
      }
    }
  }

  const localNeedsPush =
    localHasNewerEntries ||
    localHasNewerScroll ||
    localSettingsTs > remoteSettingsTs ||
    Object.keys(finalTombstones).length !== Object.keys(remote.tombstones || {}).length ||
    Object.keys(finalOverflow.evicted).length !== Object.keys(remote.tombstoneOverflow?.evicted || {}).length;

  return {
    total: merged.length,
    fromCloud: remote.list.length,
    localNeedsPush,
    remoteRevision: typeof remote.revision === "number" ? remote.revision : 0,
  };
}

/* ---------------- public API (used by background.js) ---------------- */

async function _driveBackupOnce(interactive = true) {
  await setMeta({ syncing: true });

  try {
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const { primary, duplicates } = await findBackupFiles(interactive);
      const meta = await getMeta();
      let restoredFirst = false;
      let mergeResult = null;
      let knownEtag = meta.lastRemoteEtag || null;
      let remoteRevision = meta.lastSyncedRevision || 0;

      // Consolidate any duplicate backup files first so simultaneous initial
      // uploads never split user state across multiple files.
      for (const dup of duplicates) {
        try {
          const { data: dupData } = await downloadBackup(dup.id, interactive);
          const dupMerge = await applyRemote(dupData);
          remoteRevision = Math.max(remoteRevision, dupMerge.remoteRevision || 0);
        } catch (dupErr) {
          console.warn("[Manhwa Log] Duplicate backup merge skipped:", dupErr.message);
        }
      }

      // Pull & merge remote first when:
      // 1. Fresh install / first connect (!meta.lastSyncAt),
      // 2. Retrying after an optimistic-lock conflict (attempt > 0),
      // 3. Duplicate files were present, or
      // 4. Remote metadata indicates changes outside this browser.
      const remoteMetaChanged =
        primary &&
        (attempt > 0 ||
          duplicates.length > 0 ||
          !meta.lastSyncAt ||
          (primary.modifiedTime && primary.modifiedTime !== meta.lastRemoteModifiedTime) ||
          (primary.headRevisionId && primary.headRevisionId !== meta.lastHeadRevisionId));

      if (remoteMetaChanged) {
        const { data: remoteData, etag } = await downloadBackup(primary.id, interactive);
        knownEtag = etag;
        remoteRevision = Math.max(
          remoteRevision,
          typeof remoteData?.revision === "number" ? remoteData.revision : 0,
        );
        mergeResult = await applyRemote(remoteData);
        restoredFirst = !meta.lastSyncAt;
      }

      const snapshotSeq = mutationSeq;
      const nextRevision = Math.max(remoteRevision, meta.lastSyncedRevision || 0) + 1;
      const payload = await collectLocal(nextRevision);
      const hasTombstones =
        Object.keys(payload.tombstones || {}).length > 0 ||
        Object.keys(payload.tombstoneOverflow?.evicted || {}).length > 0;
      const hasLocalSettings = Object.keys(payload.settings || {}).length > 0;
      const hasLocalScroll = Object.keys(payload.scroll || {}).length > 0;

      // Protect an existing cloud backup from being wiped by a brand-new empty
      // browser that has never synced and has no explicit deletion tombstones.
      if (
        primary &&
        duplicates.length === 0 &&
        payload.list.length === 0 &&
        !hasTombstones &&
        !hasLocalSettings &&
        !hasLocalScroll &&
        !meta.lastSyncAt
      ) {
        await setMeta({ syncing: false, needsReauth: false });
        return { skipped: true, count: 0, restoredFirst };
      }

      // On a clean reinstall/first sync where local had nothing new to add,
      // restoring from Drive is enough — no redundant upload needed.
      if (
        restoredFirst &&
        duplicates.length === 0 &&
        mergeResult &&
        !mergeResult.localNeedsPush &&
        mutationSeq === snapshotSeq
      ) {
        const updated = await setMeta((cur) => ({
          syncing: false,
          pendingSync: false,
          needsReauth: false,
          onboardingChoice: "connected",
          autoBackup: cur.autoBackupExplicitlyOff ? false : true,
          lastSyncAt: Date.now(),
          lastSyncError: null,
          lastRemoteModifiedTime: primary.modifiedTime || null,
          lastRemoteEtag: knownEtag,
          lastHeadRevisionId: primary.headRevisionId || null,
          lastSyncedRevision: remoteRevision,
        }));
        return {
          count: payload.list.length,
          restoredFirst: true,
          lastSyncAt: updated.lastSyncAt,
          pendingSync: false,
        };
      }

      let uploaded;
      try {
        uploaded = await uploadBackup(
          primary ? primary.id : null,
          payload,
          interactive,
          knownEtag,
        );
      } catch (uploadErr) {
        // Optimistic-concurrency conflict: another device uploaded between our
        // read and write. Re-fetch, merge, and retry with updated ETag/revision.
        if ((uploadErr.status === 412 || uploadErr.status === 409) && attempt < MAX_CONFLICT_RETRIES - 1) {
          continue;
        }
        if (uploadErr.status === 412 || uploadErr.status === 409) {
          throw new Error("Sync conflict with another device. Will retry shortly.");
        }
        throw uploadErr;
      }

      if (!uploaded || !uploaded.id) {
        throw new Error("Google Drive did not confirm the backup upload.");
      }

      for (const dup of duplicates) {
        await deleteDriveFile(dup.id, interactive);
      }

      // Only clear pendingSync if no newer local mutations happened while uploading.
      const stillDirty = mutationSeq !== snapshotSeq;
      const updated = await setMeta((cur) => ({
        syncing: false,
        pendingSync: stillDirty,
        needsReauth: false,
        onboardingChoice: "connected",
        autoBackup: cur.autoBackupExplicitlyOff ? false : true,
        lastSyncAt: Date.now(),
        lastSyncError: null,
        lastRemoteModifiedTime: uploaded.modifiedTime || primary?.modifiedTime || null,
        lastRemoteEtag: uploaded.etag || knownEtag,
        lastHeadRevisionId: uploaded.headRevisionId || primary?.headRevisionId || null,
        lastSyncedRevision: nextRevision,
      }));

      if (!stillDirty) {
        await chrome.alarms.clear(AUTO_ALARM);
      }

      return {
        count: payload.list.length,
        restoredFirst,
        lastSyncAt: updated.lastSyncAt,
        pendingSync: updated.pendingSync,
      };
    }
  } catch (err) {
    const authErr = isAuthError(err);
    await setMeta((current) => ({
      syncing: false,
      pendingSync: current.pendingSync,
      needsReauth: authErr ? true : current.needsReauth,
      lastSyncError: describeError(err),
    }));
    throw err;
  }
}

// Serializes concurrent backup calls and coalesces queued requests so rapid
// deletions or progress updates never upload stale snapshots out of order.
export function driveBackup(interactive = true) {
  if (!bootstrapPromise) bootstrapPromise = Promise.resolve();
  if (activeRestorePromise) {
    return activeRestorePromise.catch(() => {}).then(() => driveBackup(interactive));
  }
  if (activeBackupPromise) {
    queuedBackup = { interactive: (queuedBackup?.interactive || false) || interactive };
    if (!queuedPromise) {
      queuedPromise = activeBackupPromise.catch(() => {}).then(() => {
        const next = queuedBackup;
        queuedBackup = null;
        queuedPromise = null;
        return next ? driveBackup(next.interactive) : undefined;
      });
    }
    return queuedPromise;
  }

  activeBackupPromise = _driveBackupOnce(interactive).finally(() => {
    activeBackupPromise = null;
  });
  return activeBackupPromise;
}

export function driveRestore() {
  if (!bootstrapPromise) bootstrapPromise = Promise.resolve();
  if (activeBackupPromise) {
    return activeBackupPromise.catch(() => {}).then(() => driveRestore());
  }
  if (activeRestorePromise) {
    return activeRestorePromise;
  }

  activeRestorePromise = (async () => {
    await setMeta({ syncing: true });
    try {
      const { primary, duplicates } = await findBackupFiles(true);
      if (!primary) throw new Error("No backup found in your Google Drive yet.");

      for (const dup of duplicates) {
        try {
          const { data: dupData } = await downloadBackup(dup.id, true);
          await applyRemote(dupData);
        } catch (dupErr) {
          console.warn("[Manhwa Log] Duplicate backup merge skipped on restore:", dupErr.message);
        }
      }

      const { data: remote, etag } = await downloadBackup(primary.id, true);
      const result = await applyRemote(remote);
      const updated = await setMeta((cur) => ({
        syncing: false,
        pendingSync: result.localNeedsPush || duplicates.length > 0,
        needsReauth: false,
        onboardingChoice: "connected",
        autoBackup: cur.autoBackupExplicitlyOff ? false : true,
        lastSyncAt: Date.now(),
        lastSyncError: null,
        lastRemoteModifiedTime: primary.modifiedTime || null,
        lastRemoteEtag: etag,
        lastHeadRevisionId: primary.headRevisionId || null,
        lastSyncedRevision: result.remoteRevision || 0,
      }));
      if ((result.localNeedsPush || duplicates.length > 0) && updated.autoBackup) {
        scheduleAutoBackup();
      }
      return {
        total: result.total,
        fromCloud: result.fromCloud,
        lastSyncAt: updated.lastSyncAt,
        pendingSync: updated.pendingSync,
      };
    } catch (err) {
      const authErr = isAuthError(err);
      await setMeta((cur) => ({
        syncing: false,
        needsReauth: authErr ? true : cur.needsReauth,
        lastSyncError: describeError(err),
      }));
      throw err;
    }
  })().finally(() => {
    activeRestorePromise = null;
  });

  return activeRestorePromise;
}

export async function driveConnectOnboarding() {
  bootstrapPromise = Promise.resolve();
  await getAuthToken(true);
  await setMeta({
    onboardingChoice: "connected",
    autoBackup: true,
    autoBackupExplicitlyOff: false,
    needsReauth: false,
    lastSyncError: null,
  });
  return driveBackup(true);
}

export async function driveDismissOnboarding() {
  await setMeta({
    onboardingChoice: "later",
    autoBackup: false,
  });
  return { onboardingChoice: "later" };
}

async function recoverInterruptedSyncState() {
  if (activeBackupPromise || activeRestorePromise) return false;
  const meta = await getMeta();
  if (!meta.syncing) return false;
  await setMeta({ syncing: false });
  return true;
}

async function _bootstrapOnce({ flushPending = true } = {}) {
  await recoverInterruptedSyncState();
  const meta = await getMeta();
  if (
    meta.onboardingChoice === "later" ||
    meta.onboardingChoice === "disconnected" ||
    meta.autoBackupExplicitlyOff
  ) {
    return { optedOut: true };
  }

  try {
    await getAuthToken(false);
  } catch (err) {
    if (meta.onboardingChoice === "connected" || meta.autoBackup || meta.lastSyncAt) {
      await setMeta((cur) => ({
        syncing: false,
        needsReauth: isAuthError(err),
        lastSyncError: describeError(err),
        pendingSync: cur.pendingSync,
      }));
    }
    return { authorized: false };
  }

  // Existing authorization found silently: enable auto-sync by default and
  // restore/merge on reinstall or pending sync.
  await setMeta({
    onboardingChoice: "connected",
    autoBackup: true,
    needsReauth: false,
  });

  try {
    if (activeBackupPromise) {
      await activeBackupPromise.catch(() => {});
    }
    const latest = await getMeta();
    if ((!latest.lastSyncAt && !latest.lastSyncError) || (flushPending && latest.pendingSync)) {
      await driveBackup(false);
    } else {
      const { primary, duplicates } = await findBackupFiles(false);
      if (
        duplicates.length > 0 ||
        (primary &&
          ((primary.modifiedTime && primary.modifiedTime !== latest.lastRemoteModifiedTime) ||
            (primary.headRevisionId && primary.headRevisionId !== latest.lastHeadRevisionId)))
      ) {
        await driveBackup(false);
      }
    }
  } catch (err) {
    console.warn("[Manhwa Log] Startup Drive sync failed:", err.message);
  }

  return { authorized: true };
}

export function _resetForTests() {
  mutationSeq = 0;
  suppressStorageDepth = 0;
  activeBackupPromise = null;
  activeRestorePromise = null;
  queuedBackup = null;
  queuedPromise = null;
  metaQueue = Promise.resolve();
  clearTimeout(debounceSyncTimer);
  debounceSyncTimer = null;
  bootstrapPromise = null;
}

export function ensureAutoSyncBootstrapped(options = { flushPending: true }) {
  if (!bootstrapPromise) {
    bootstrapPromise = _bootstrapOnce(options).catch((err) => {
      console.warn("[Manhwa Log] Startup sync check failed:", err.message);
    });
  }
  return bootstrapPromise;
}

export async function driveStatus() {
  await ensureAutoSyncBootstrapped({ flushPending: false });
  const recovered = await recoverInterruptedSyncState();
  let meta = await getMeta();
  let connected = false;
  try {
    await getAuthToken(false);
    connected = true;
    if (meta.needsReauth) {
      meta = await setMeta({ needsReauth: false });
    }
  } catch (_) {
    connected = false;
  }

  // If the service worker was suspended mid-sync and just woke up via popup,
  // ensure an auto-backup retry is scheduled/triggered.
  if (recovered && connected && meta.autoBackup && meta.pendingSync && !meta.needsReauth) {
    scheduleAutoBackup(500);
  }

  const shouldShowOnboarding =
    !meta.onboardingChoice &&
    !meta.lastSyncAt &&
    !meta.autoBackup &&
    !connected;

  return {
    connected,
    autoBackup: !!meta.autoBackup && connected,
    lastSyncAt: meta.lastSyncAt,
    pendingSync: !!meta.pendingSync,
    syncing: !!meta.syncing,
    lastSyncError: meta.lastSyncError || null,
    needsReauth: !!meta.needsReauth && !connected,
    onboardingChoice: meta.onboardingChoice,
    shouldShowOnboarding,
  };
}

export async function driveSetAuto(value) {
  if (value) await getAuthToken(true); // make sure the user has granted access
  const meta = await setMeta((cur) => ({
    autoBackup: !!value,
    autoBackupExplicitlyOff: !value,
    onboardingChoice: value ? "connected" : cur.onboardingChoice,
    needsReauth: value ? false : cur.needsReauth,
    lastSyncError: value ? null : cur.lastSyncError,
  }));
  if (!value) {
    clearTimeout(debounceSyncTimer);
    debounceSyncTimer = null;
    await chrome.alarms.clear(AUTO_ALARM);
  } else if (meta.pendingSync || !meta.lastSyncAt) {
    await scheduleAutoBackup();
  }
  return {};
}

export async function driveDisconnect() {
  try {
    const token = await getAuthToken(false);
    await new Promise((r) => chrome.identity.removeCachedAuthToken({ token }, r));
    await fetch(`https://oauth2.googleapis.com/revoke?token=${token}`, { method: "POST" });
  } catch (_) {
    // Already signed out; nothing to revoke.
  }
  clearTimeout(debounceSyncTimer);
  debounceSyncTimer = null;
  await chrome.alarms.clear(AUTO_ALARM);
  await setMeta({
    autoBackup: false,
    autoBackupExplicitlyOff: false,
    onboardingChoice: "disconnected",
    lastSyncAt: null,
    pendingSync: false,
    syncing: false,
    lastSyncError: null,
    needsReauth: false,
    lastRemoteModifiedTime: null,
    lastRemoteEtag: null,
    lastHeadRevisionId: null,
    lastSyncedRevision: 0,
  });
  return {};
}

/* ---------------- pending state + auto backup ---------------- */

export async function preparePendingChange({ immediate = false } = {}) {
  mutationSeq++;
  const meta = await setMeta((current) => ({
    pendingSync: true,
    syncing: immediate && current.autoBackup && !current.needsReauth ? true : current.syncing,
    lastSyncError: null,
  }));

  if (!meta.autoBackup) return { syncPromise: Promise.resolve({ queued: false, pendingSync: true }) };

  if (immediate) {
    clearTimeout(debounceSyncTimer);
    debounceSyncTimer = null;
    await chrome.alarms.clear(AUTO_ALARM);
    return { syncPromise: runAutoBackup() };
  }
  return { syncPromise: scheduleAutoBackup() };
}

export async function markPendingChange({ immediate = false } = {}) {
  const { syncPromise } = await preparePendingChange({ immediate });
  return syncPromise;
}

export async function scheduleAutoBackup(delayMs = 3000) {
  const meta = await getMeta();
  if (!meta.autoBackup || meta.needsReauth) return;
  // Re-creating the alarm provides a durable fallback if the service worker
  // suspends, while the short timer syncs normal reading/setting edits fast.
  chrome.alarms.create(AUTO_ALARM, { delayInMinutes: 1 });
  clearTimeout(debounceSyncTimer);
  debounceSyncTimer = setTimeout(() => {
    debounceSyncTimer = null;
    runAutoBackup();
  }, delayMs);
}

export async function runAutoBackup() {
  clearTimeout(debounceSyncTimer);
  debounceSyncTimer = null;
  const meta = await getMeta();
  if (!meta.autoBackup) return;
  try {
    return await driveBackup(false); // silent: never pops up a sign-in window
  } catch (err) {
    console.warn("[Manhwa Log] Auto backup failed:", err.message);
    const latest = await getMeta();
    // Retry on transient/offline errors, but avoid alarm loops when user
    // interaction is required to re-authorize an expired grant.
    if (latest.autoBackup && latest.pendingSync && !latest.needsReauth) {
      chrome.alarms.create(AUTO_ALARM, { delayInMinutes: 1 });
    }
    return null;
  }
}
