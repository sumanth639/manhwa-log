// Handles persisted reading list, settings, and deletion tombstones.
import { canonicalTitle } from "./matcher.js";

export const STORAGE_KEY = "manhwa_tracker_list";
export const SETTINGS_KEY = "manhwa_tracker_settings";
export const TOMBSTONES_KEY = "manhwa_deleted_tombstones";
export const TOMBSTONE_OVERFLOW_KEY = "manhwa_tombstone_overflow";

export const MAX_TOMBSTONES = 500;
const MAX_EVICTED_HASHES = 5000;

export async function getList() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return result[STORAGE_KEY] || [];
}

export async function saveList(list) {
  await chrome.storage.local.set({ [STORAGE_KEY]: list });
}

export async function getSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  return result[SETTINGS_KEY] || {};
}

export function tombstoneKey(title, id) {
  const canon = canonicalTitle(title);
  if (canon) return canon;
  return id ? `id:${id}` : "";
}

export function shortTombstoneHash(value) {
  const str = String(value || "");
  if (!str) return "";
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `h_${(hash >>> 0).toString(36)}`;
}

function normalizeOverflow(raw) {
  const watermark = typeof raw?.watermark === "number" ? raw.watermark : 0;
  const evicted =
    raw?.evicted && typeof raw.evicted === "object" && !Array.isArray(raw.evicted)
      ? { ...raw.evicted }
      : {};
  return { watermark, evicted };
}

export async function getTombstones() {
  const result = await chrome.storage.local.get(TOMBSTONES_KEY);
  const raw = result[TOMBSTONES_KEY];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export async function getTombstoneOverflow() {
  const result = await chrome.storage.local.get(TOMBSTONE_OVERFLOW_KEY);
  return normalizeOverflow(result[TOMBSTONE_OVERFLOW_KEY]);
}

export function pruneTombstonesWithOverflow(tombstones, prevOverflow = null) {
  const overflow = normalizeOverflow(prevOverflow);
  const entries = Object.entries(tombstones || {}).filter(
    ([, t]) => t && typeof t.deletedAt === "number",
  );

  let keptEntries = entries;
  if (entries.length > MAX_TOMBSTONES) {
    entries.sort((a, b) => b[1].deletedAt - a[1].deletedAt);
    keptEntries = entries.slice(0, MAX_TOMBSTONES);
    const evictedEntries = entries.slice(MAX_TOMBSTONES);

    for (const [k, t] of evictedEntries) {
      overflow.watermark = Math.max(overflow.watermark, t.deletedAt);
      const canon = t.canonicalTitle || canonicalTitle(t.title || "");
      const keyHash = shortTombstoneHash(canon || k);
      if (keyHash) {
        overflow.evicted[keyHash] = Math.max(overflow.evicted[keyHash] || 0, t.deletedAt);
      }
      if (t.id) {
        const idHash = shortTombstoneHash(`id:${t.id}`);
        if (idHash) {
          overflow.evicted[idHash] = Math.max(overflow.evicted[idHash] || 0, t.deletedAt);
        }
      }
    }
  }

  // Bound compact hash map if an extreme volume of deletions occurs.
  const evictedList = Object.entries(overflow.evicted).filter(
    ([, ts]) => typeof ts === "number",
  );
  if (evictedList.length > MAX_EVICTED_HASHES) {
    evictedList.sort((a, b) => b[1] - a[1]);
    for (const [, ts] of evictedList.slice(MAX_EVICTED_HASHES)) {
      overflow.watermark = Math.max(overflow.watermark, ts);
    }
    overflow.evicted = Object.fromEntries(evictedList.slice(0, MAX_EVICTED_HASHES));
  }

  return {
    tombstones: Object.fromEntries(keptEntries),
    overflow,
  };
}

export function pruneTombstones(tombstones) {
  return pruneTombstonesWithOverflow(tombstones).tombstones;
}

export async function saveTombstones(tombstones, overflow = null) {
  const currentOverflow = overflow ?? (await getTombstoneOverflow());
  const pruned = pruneTombstonesWithOverflow(tombstones, currentOverflow);
  await chrome.storage.local.set({
    [TOMBSTONES_KEY]: pruned.tombstones,
    [TOMBSTONE_OVERFLOW_KEY]: pruned.overflow,
  });
  return pruned;
}

export function findTombstone(item, tombstones, overflow = null) {
  if (!item) return null;
  if (tombstones) {
    const key = tombstoneKey(item.title, item.id);
    if (key && tombstones[key]) return { key, tombstone: tombstones[key], source: "recent" };
    if (item.id) {
      for (const [k, t] of Object.entries(tombstones)) {
        if (t && t.id && t.id === item.id) return { key: k, tombstone: t, source: "recent" };
      }
    }
  }

  if (overflow?.evicted) {
    const canon = canonicalTitle(item.title);
    const keyHash = canon ? shortTombstoneHash(canon) : "";
    if (keyHash && typeof overflow.evicted[keyHash] === "number") {
      return {
        key: keyHash,
        tombstone: { deletedAt: overflow.evicted[keyHash] },
        source: "overflow",
      };
    }
    if (item.id) {
      const idHash = shortTombstoneHash(`id:${item.id}`);
      if (idHash && typeof overflow.evicted[idHash] === "number") {
        return {
          key: idHash,
          tombstone: { deletedAt: overflow.evicted[idHash] },
          source: "overflow",
        };
      }
    }
  }

  return null;
}

export function isTombstoned(item, tombstones, overflow = null) {
  const match = findTombstone(item, tombstones, overflow);
  if (!match) return false;
  const itemUpdatedAt = typeof item.updatedAt === "number" ? item.updatedAt : 0;
  return match.tombstone.deletedAt >= itemUpdatedAt;
}

export async function recordTombstone(entry, deletedAt = Date.now()) {
  if (!entry) return null;
  const key = tombstoneKey(entry.title, entry.id);
  if (!key) return null;
  const [tombstones, overflow] = await Promise.all([getTombstones(), getTombstoneOverflow()]);
  const safeDeletedAt = Math.max(deletedAt, (entry.updatedAt || 0) + 1);
  const prev = tombstones[key];
  tombstones[key] = {
    id: entry.id || prev?.id || null,
    title: entry.title || prev?.title || "",
    canonicalTitle: canonicalTitle(entry.title || prev?.title || ""),
    deletedAt: Math.max(safeDeletedAt, prev?.deletedAt || 0),
  };
  await saveTombstones(tombstones, overflow);
  return tombstones[key];
}

export async function clearTombstone(title, id, activityAt = Date.now()) {
  const [tombstones, overflow] = await Promise.all([getTombstones(), getTombstoneOverflow()]);
  const key = tombstoneKey(title, id);
  let changed = false;

  if (key && tombstones[key] && activityAt > tombstones[key].deletedAt) {
    delete tombstones[key];
    changed = true;
  }
  if (id) {
    for (const [k, t] of Object.entries(tombstones)) {
      if (t && t.id === id && activityAt > t.deletedAt) {
        delete tombstones[k];
        changed = true;
      }
    }
  }

  const canon = canonicalTitle(title);
  const keyHash = canon ? shortTombstoneHash(canon) : "";
  if (keyHash && typeof overflow.evicted[keyHash] === "number" && activityAt > overflow.evicted[keyHash]) {
    delete overflow.evicted[keyHash];
    changed = true;
  }
  if (id) {
    const idHash = shortTombstoneHash(`id:${id}`);
    if (idHash && typeof overflow.evicted[idHash] === "number" && activityAt > overflow.evicted[idHash]) {
      delete overflow.evicted[idHash];
      changed = true;
    }
  }

  if (changed) {
    await saveTombstones(tombstones, overflow);
  }
  return changed;
}

export function mergeTombstones(
  localTombstones = {},
  remoteTombstones = {},
  localOverflow = null,
  remoteOverflow = null,
) {
  const merged = {};
  const addEntry = (key, t) => {
    if (!t || typeof t.deletedAt !== "number") return;
    const normKey = tombstoneKey(t.title || t.canonicalTitle, t.id) || key;
    if (!normKey) return;
    const existing = merged[normKey];
    if (!existing || t.deletedAt > existing.deletedAt) {
      merged[normKey] = {
        id: t.id || existing?.id || null,
        title: t.title || existing?.title || "",
        canonicalTitle: t.canonicalTitle || canonicalTitle(t.title || ""),
        deletedAt: t.deletedAt,
      };
    }
  };

  for (const [k, t] of Object.entries(localTombstones || {})) addEntry(k, t);
  for (const [k, t] of Object.entries(remoteTombstones || {})) addEntry(k, t);

  const lOv = normalizeOverflow(localOverflow);
  const rOv = normalizeOverflow(remoteOverflow);
  const combinedOverflow = {
    watermark: Math.max(lOv.watermark, rOv.watermark),
    evicted: { ...lOv.evicted },
  };
  for (const [hash, ts] of Object.entries(rOv.evicted)) {
    if (typeof ts === "number") {
      combinedOverflow.evicted[hash] = Math.max(combinedOverflow.evicted[hash] || 0, ts);
    }
  }

  // If a full tombstone exists in recent map and is newer than an evicted hash,
  // keep the full tombstone; if an evicted hash is newer, ensure it wins too.
  return pruneTombstonesWithOverflow(merged, combinedOverflow);
}
