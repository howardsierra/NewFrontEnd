// Persistent storage for the app store in IndexedDB.
//
// localStorage holds only ~5 MB per site, and long text chats alone can fill
// it ("Couldn't save to browser storage"). IndexedDB gets a share of the
// device's disk instead — typically hundreds of MB or more.
//
// - The first load moves an existing localStorage copy over, then frees it.
// - A change is saved immediately. During bursts (the store saves on every
//   streamed token) only the latest snapshot is written, at most every
//   WRITE_DELAY_MS, and anything pending is flushed when the page is hidden.
// - If IndexedDB is unavailable, it falls back to the localStorage wrapper.

import type { StateStorage } from "zustand/middleware";
import { safeLocalStorage, stripSavedImages, STORAGE_EVENT, type StorageNotice } from "./safeStorage";

const DB_NAME = "flux-ai";
const STORE = "kv";
const WRITE_DELAY_MS = 400;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("IndexedDB is blocked by another tab."));
    });
    dbPromise.catch(() => (dbPromise = null));
  }
  return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error ?? req.error);
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted."));
      })
  );
}

export const idbGet = (key: string) => run<string | undefined>("readonly", (s) => s.get(key));
export const idbSet = (key: string, value: string) => run("readwrite", (s) => s.put(value, key));
const idbDel = (key: string) => run("readwrite", (s) => s.delete(key));

const available = () => typeof indexedDB !== "undefined";

let failed = false;
/** False after a save failed, until a later save succeeds. */
export function storageHealthy(): boolean {
  return !failed;
}

let lastNotice: StorageNotice | null = null;
function notify(kind: StorageNotice) {
  if (lastNotice === kind) return; // one toast per problem, not one per keystroke
  lastNotice = kind;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(STORAGE_EVENT, { detail: kind }));
}

const isQuota = (e: unknown) => /quota/i.test(`${(e as Error)?.name} ${(e as Error)?.message}`);

// ---------- coalesced writes ----------

const pending = new Map<string, string>();
/** Values handed to IndexedDB but not yet confirmed written. */
const unconfirmed = new Map<string, string>();
/** localStorage key for a snapshot taken while the page closed mid-save. */
const rescueKey = (name: string) => `${name}:unsaved`;
let timer: ReturnType<typeof setTimeout> | undefined;
let writing: Promise<void> | null = null;
let lastWriteAt = 0;

async function writeOne(key: string, value: string) {
  try {
    await idbSet(key, value);
  } catch (e) {
    if (!isQuota(e)) throw e;
    // Out of disk quota: keep text, drop image bytes (they're in the synced vault).
    const data = JSON.parse(value);
    if (!stripSavedImages(data.state, 0)) throw e;
    await idbSet(key, JSON.stringify(data));
    notify("pruned");
  }
  // The data is safe in IndexedDB now; free the localStorage copies.
  safeLocalStorage.removeItem(key);
  if (unconfirmed.get(key) === value) {
    unconfirmed.delete(key);
    safeLocalStorage.removeItem(rescueKey(key));
  }
}

async function flush() {
  clearTimeout(timer);
  timer = undefined;
  if (writing) await writing;
  if (!pending.size) return;
  const batch = [...pending];
  pending.clear();
  for (const [key, value] of batch) unconfirmed.set(key, value);
  writing = (async () => {
    for (const [key, value] of batch) {
      try {
        await writeOne(key, value);
        failed = false;
        if (lastNotice === "full") lastNotice = null;
      } catch {
        failed = true;
        notify("full");
      }
    }
  })();
  await writing;
  writing = null;
}

/**
 * The page is closing or being hidden. Start the IndexedDB write, and since
 * browsers may not finish it during unload, also keep a synchronous
 * localStorage copy of anything not yet confirmed (if it fits).
 */
function rescue() {
  const latest = new Map([...unconfirmed, ...pending]);
  for (const [key, value] of latest) {
    try {
      localStorage.setItem(rescueKey(key), value);
    } catch {
      /* too big for localStorage; the IndexedDB write is still under way */
    }
  }
  void flush();
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", rescue);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") rescue();
  });
}

/** Resolves once every queued save has been written. */
export function flushStorage(): Promise<void> {
  return flush();
}

export const idbStorage: StateStorage = {
  async getItem(name) {
    if (!available()) return safeLocalStorage.getItem(name);
    try {
      // A snapshot saved while the page closed mid-write is the newest copy.
      const rescued = safeLocalStorage.getItem(rescueKey(name));
      if (rescued != null) {
        unconfirmed.set(name, rescued);
        pending.set(name, rescued); // write it to IndexedDB, then drop the rescue copy
        if (!timer) timer = setTimeout(() => void flush(), 0);
        return rescued;
      }
      const stored = await idbGet(name);
      if (stored != null) {
        safeLocalStorage.removeItem(name); // leftover from before the move
        return stored;
      }
      // First run after the move: start from the localStorage copy. It's
      // removed only after the first successful IndexedDB write.
      return safeLocalStorage.getItem(name);
    } catch {
      return safeLocalStorage.getItem(name);
    }
  },
  setItem(name, value) {
    if (!available()) return safeLocalStorage.setItem(name, value);
    pending.set(name, value);
    if (timer) return;
    // Save right away unless saves are arriving in a burst (a streaming
    // reply): then write the latest snapshot at most every WRITE_DELAY_MS.
    const sinceLast = Date.now() - lastWriteAt;
    lastWriteAt = Date.now();
    timer = setTimeout(() => void flush(), sinceLast > WRITE_DELAY_MS ? 0 : WRITE_DELAY_MS);
  },
  async removeItem(name) {
    pending.delete(name);
    safeLocalStorage.removeItem(name);
    if (available()) await idbDel(name).catch(() => {});
  },
};
