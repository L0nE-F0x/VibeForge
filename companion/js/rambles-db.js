// @ts-check
// Local offline storage for RambleVibes recordings and text notes using IndexedDB (with a safe
// in-memory fallback when storage is unavailable). Each ramble lives as its own record holding
// compressed 16 kHz mono Int16 PCM bytes so large offline recordings never hit localStorage's cap.

const DB_NAME = "vibeforge-rambles-v1";
const STORE_NAME = "rambles";

/**
 * @typedef {"offline" | "transcribing" | "distilling" | "sent" | "error"} RambleStatus
 * @typedef {{ id: string, title: string, targetKind: "existing" | "new" | "general", targetName: string }} RambleResultSummary
 * @typedef {object} RambleRecord
 * @property {string} id
 * @property {"voice" | "text"} kind
 * @property {string} createdAt
 * @property {number} durationSec
 * @property {string} note
 * @property {string} workspaceHint
 * @property {ArrayBuffer | null} pcm
 * @property {number} byteLength
 * @property {string} transcript
 * @property {RambleStatus} status
 * @property {string} error
 * @property {RambleResultSummary[]} items
 * @property {string | null} sentAt
 */

/** @type {Promise<IDBDatabase | null> | null} */
let dbPromise = null;
/** In-memory fallback if IndexedDB is blocked (private mode / restricted WebView). @type {Map<string, RambleRecord>} */
const memory = new Map();

/** @returns {Promise<IDBDatabase | null>} */
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/** @returns {Promise<RambleRecord[]>} */
export async function listRambles() {
  const db = await openDb();
  if (!db) {
    return [...memory.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? /** @type {RambleRecord[]} */ (req.result) : [];
        rows.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/** @param {RambleRecord} record */
export async function putRamble(record) {
  memory.set(record.id, record);
  const db = await openDb();
  if (!db) return record;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  return record;
}

/**
 * @param {string} id
 * @param {Partial<RambleRecord>} patch
 * @returns {Promise<RambleRecord | null>}
 */
export async function patchRamble(id, patch) {
  const rows = await listRambles();
  const current = rows.find((item) => item.id === id);
  if (!current) return null;
  const next = { ...current, ...patch };
  await putRamble(next);
  return next;
}

/** @param {string} id */
export async function deleteRamble(id) {
  memory.delete(id);
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * Wraps raw 16 kHz mono signed 16-bit PCM bytes into a playable/exportable RIFF WAVE Blob.
 * @param {ArrayBuffer | Uint8Array} pcmBytes
 * @param {number} [sampleRate]
 */
export function pcmToWavBlob(pcmBytes, sampleRate = 16000) {
  const data = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes);
  const buffer = new ArrayBuffer(44 + data.byteLength);
  const view = new DataView(buffer);
  const writeStr = (/** @type {number} */ offset, /** @type {string} */ str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + data.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, data.byteLength, true);
  new Uint8Array(buffer, 44).set(data);
  return new Blob([buffer], { type: "audio/wav" });
}

/** @param {number} seconds */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
