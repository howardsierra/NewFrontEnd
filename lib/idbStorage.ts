// Persistent storage for the app store in IndexedDB.
//
// localStorage holds only ~5 MB per site, and long text chats alone can fill
// it. IndexedDB gets a share of the device's disk instead.
//
// Layout: the store's settings live under its name, and each conversation in
// its own record (`<name>:conv:<id>`). A save writes only the conversations
// that changed (zustand never mutates, so "changed" is just a new object),
// all in one transaction. Serializing happens at save time, not on every
// store update, so a reply streaming into a long chat stays smooth.
//
// - Older saves (one big record, or the localStorage copy) load as before and
//   are converted on the first save.
// - A change is saved right away; bursts are batched (longer while a reply
//   streams). If the page closes mid-save, a synchronous rescue copy goes to
//   localStorage and wins on the next load.
// - Without IndexedDB it falls back to the localStorage wrapper.

import type { PersistStorage, StorageValue } from "zustand/middleware";
import { safeLocalStorage, stripSavedImages, STORAGE_EVENT, type StorageNotice } from "./safeStorage";

const DB_NAME = "flux-ai";
const STORE = "kv";
const WRITE_DELAY_MS = 400;
const STREAMING_DELAY_MS = 1500;

type Snapshot = StorageValue<any>;
interface Conv {
  id: string;
  messages?: Array<{ streaming?: boolean }>;
}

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

/** Run several operations in one transaction; resolves with each request's result. */
function tx<T = unknown>(mode: IDBTransactionMode, ops: (s: IDBObjectStore) => IDBRequest[]): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise<T[]>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        let reqs: IDBRequest[];
        try {
          reqs = ops(t.objectStore(STORE));
        } catch (e) {
          try {
            t.abort();
          } catch {}
          reject(e);
          return;
        }
        t.oncomplete = () => resolve(reqs.map((r) => r.result as T));
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error ?? new Error("IndexedDB write aborted."));
      })
  );
}

export const idbGet = async (key: string) => (await tx<string | undefined>("readonly", (s) => [s.get(key)]))[0];

const available = () => typeof indexedDB !== "undefined";
const convKey = (name: string, id: string) => `${name}:conv:${id}`;
/** localStorage key for a snapshot taken while the page closed mid-save. */
const rescueKey = (name: string) => `${name}:unsaved`;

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

// ---------- saving ----------

let pending: { name: string; value: Snapshot } | null = null;
/** The newest snapshot handed to IndexedDB but not yet confirmed written. */
let unconfirmed: { name: string; value: Snapshot } | null = null;
/** Conversation objects as last written (identity tells us what changed). */
const written = new Map<string, Conv>();
/** Record keys for conversations that exist in IndexedDB. */
let storedConvIds: Set<string> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let writing: Promise<void> | null = null;
let lastWriteAt = 0;

function stripImagesFrom(json: string): string | null {
  const conv = JSON.parse(json);
  return stripSavedImages({ conversations: [conv] }, 0) ? JSON.stringify(conv) : null;
}

async function writeSnapshot(name: string, value: Snapshot) {
  const { conversations = [], ...rest } = value.state ?? {};
  const convs = conversations as Conv[];
  const main = JSON.stringify({ version: value.version, state: { ...rest, convIds: convs.map((c) => c.id) } });
  const changed = convs.filter((c) => written.get(c.id) !== c);
  const keep = new Set(convs.map((c) => c.id));
  const removed = [...(storedConvIds ?? [])].filter((id) => !keep.has(id));
  let records = changed.map((c) => [convKey(name, c.id), JSON.stringify(c)] as const);

  const put = (recs: ReadonlyArray<readonly [string, string]>) =>
    tx("readwrite", (s) => [
      s.put(main, name),
      ...recs.map(([k, v]) => s.put(v, k)),
      ...removed.map((id) => s.delete(convKey(name, id))),
    ]);
  try {
    await put(records);
  } catch (e) {
    if (!isQuota(e)) throw e;
    // Out of disk quota: keep text, drop image bytes (they're in the synced vault).
    const stripped = records.map(([k, v]) => [k, stripImagesFrom(v) ?? v] as const);
    if (stripped.every(([, v], i) => v === records[i][1])) throw e;
    records = stripped;
    await put(records);
    notify("pruned");
  }
  for (const c of changed) written.set(c.id, c);
  for (const id of removed) written.delete(id);
  storedConvIds = keep;
  // The data is safe in IndexedDB now; free the localStorage copies.
  safeLocalStorage.removeItem(name);
  if (unconfirmed?.value === value) {
    unconfirmed = null;
    safeLocalStorage.removeItem(rescueKey(name));
  }
}

async function flush() {
  clearTimeout(timer);
  timer = undefined;
  if (writing) await writing;
  if (!pending) return;
  const { name, value } = pending;
  pending = null;
  unconfirmed = { name, value };
  writing = (async () => {
    try {
      await writeSnapshot(name, value);
      failed = false;
      if (lastNotice === "full") lastNotice = null;
    } catch {
      failed = true;
      notify("full");
    }
  })();
  await writing;
  writing = null;
}

const isStreaming = (value: Snapshot) =>
  (value.state?.conversations as Conv[] | undefined)?.some((c) => c.messages?.some((m) => m.streaming));

function schedule(value: Snapshot) {
  if (timer) return;
  // Save right away unless saves are arriving in a burst; while a reply
  // streams, save its progress every STREAMING_DELAY_MS.
  const sinceLast = Date.now() - lastWriteAt;
  lastWriteAt = Date.now();
  const delay = isStreaming(value) ? STREAMING_DELAY_MS : sinceLast > WRITE_DELAY_MS ? 0 : WRITE_DELAY_MS;
  // Saving a long chat takes a moment of main-thread work; do it when the
  // browser is idle (within a second) so it never lands on a tap or keystroke.
  timer = setTimeout(() => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => void flush(), { timeout: 1000 });
    else void flush();
  }, delay);
}

/**
 * The page is closing or being hidden. Start the IndexedDB write, and since
 * browsers may not finish it during unload, also keep a synchronous
 * localStorage copy of anything not yet confirmed (if it fits).
 */
function rescue() {
  const latest = pending ?? unconfirmed;
  if (latest) {
    try {
      localStorage.setItem(rescueKey(latest.name), JSON.stringify(latest.value));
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

// ---------- loading ----------

async function load(name: string): Promise<Snapshot | null> {
  // A snapshot saved while the page closed mid-write is the newest copy.
  const rescued = safeLocalStorage.getItem(rescueKey(name));
  if (rescued != null) {
    const value = JSON.parse(rescued) as Snapshot;
    await loadStoredIds(name);
    unconfirmed = { name, value };
    pending = { name, value }; // write it to IndexedDB, then drop the rescue copy
    schedule(value);
    return value;
  }
  const main = await idbGet(name);
  if (main == null) {
    // First run after the move from localStorage.
    const legacy = safeLocalStorage.getItem(name);
    storedConvIds = new Set();
    return legacy ? (JSON.parse(legacy) as Snapshot) : null;
  }
  safeLocalStorage.removeItem(name); // leftover from before the move
  const parsed = JSON.parse(main) as { version?: number; state: any };
  const ids: string[] | undefined = parsed.state?.convIds;
  if (!ids) {
    // One big record from the first IndexedDB version; split on next save.
    storedConvIds = new Set();
    return parsed as Snapshot;
  }
  const raw = await tx<string | undefined>("readonly", (s) => ids.map((id) => s.get(convKey(name, id))));
  const conversations = raw.filter((r): r is string => typeof r === "string").map((r) => JSON.parse(r) as Conv);
  for (const c of conversations) written.set(c.id, c);
  storedConvIds = new Set(ids);
  const { convIds: _ids, ...rest } = parsed.state;
  return { version: parsed.version, state: { ...rest, conversations } };
}

async function loadStoredIds(name: string) {
  try {
    const main = await idbGet(name);
    const ids = main ? (JSON.parse(main).state?.convIds as string[] | undefined) : undefined;
    storedConvIds = new Set(ids ?? []);
  } catch {
    storedConvIds = new Set();
  }
}

export const idbStorage: PersistStorage<any> = {
  async getItem(name) {
    if (!available()) {
      const raw = safeLocalStorage.getItem(name);
      return raw ? (JSON.parse(raw) as Snapshot) : null;
    }
    try {
      return await load(name);
    } catch {
      const raw = safeLocalStorage.getItem(name);
      return raw ? (JSON.parse(raw) as Snapshot) : null;
    }
  },
  setItem(name, value) {
    if (!available()) return safeLocalStorage.setItem(name, JSON.stringify(value));
    pending = { name, value };
    schedule(value);
  },
  async removeItem(name) {
    pending = null;
    safeLocalStorage.removeItem(name);
    if (!available()) return;
    const ids = [...(storedConvIds ?? [])];
    await tx("readwrite", (s) => [s.delete(name), ...ids.map((id) => s.delete(convKey(name, id)))]).catch(() => {});
    written.clear();
    storedConvIds = new Set();
  },
};
