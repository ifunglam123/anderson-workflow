/**
 * IndexedDB storage layer for Anderson Workflow System.
 * Stores project configs, template/signature binary assets, FIFO cover-letter queues,
 * interim counters (for future N516), and lean metadata-only history (Q13).
 */

import { generateId } from './hash.js';

const DB_NAME = 'anderson-workflow-db';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) {
        db.createObjectStore('projects', { keyPath: 'projectId' });
      }
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('queue')) {
        const qs = db.createObjectStore('queue', { keyPath: 'id' });
        qs.createIndex('byProject', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('counters')) {
        db.createObjectStore('counters', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('history')) {
        const hs = db.createObjectStore('history', { keyPath: 'id' });
        hs.createIndex('byProject', 'projectId', { unique: false });
        hs.createIndex('byHash', 'inputHash', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore unsupported browsers
  }
  return false;
}

export async function getMeta(key) {
  const db = await openDb();
  const tx = db.transaction('meta', 'readonly');
  const rec = await reqToPromise(tx.objectStore('meta').get(key));
  return rec ? rec.value : undefined;
}

export async function setMeta(key, value) {
  const db = await openDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key, value });
  await txDone(tx);
}

// Projects
export async function listProjects() {
  const db = await openDb();
  const tx = db.transaction('projects', 'readonly');
  return reqToPromise(tx.objectStore('projects').getAll());
}

export async function getProject(projectId) {
  const db = await openDb();
  const tx = db.transaction('projects', 'readonly');
  return reqToPromise(tx.objectStore('projects').get(projectId));
}

export async function saveProject(projectConfig) {
  const db = await openDb();
  const tx = db.transaction('projects', 'readwrite');
  tx.objectStore('projects').put(projectConfig);
  await txDone(tx);
}

export async function deleteProject(projectId) {
  const db = await openDb();
  const tx = db.transaction(['projects', 'files'], 'readwrite');
  tx.objectStore('projects').delete(projectId);
  const fileStore = tx.objectStore('files');
  const allFiles = await reqToPromise(fileStore.getAll());
  const prefix = `${projectId}:`;
  for (const f of allFiles) {
    if (f.key.startsWith(prefix)) fileStore.delete(f.key);
  }
  await txDone(tx);
}

// Project binary files (templates, signature)
export async function saveProjectFile(projectId, relativePath, bytes, mimeType = 'application/octet-stream') {
  const db = await openDb();
  const tx = db.transaction('files', 'readwrite');
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  tx.objectStore('files').put({
    key: `${projectId}:${relativePath}`,
    projectId,
    relativePath,
    mimeType,
    data,
    size: data.byteLength,
  });
  await txDone(tx);
}

export async function getProjectFile(projectId, relativePath) {
  const db = await openDb();
  const tx = db.transaction('files', 'readonly');
  return reqToPromise(tx.objectStore('files').get(`${projectId}:${relativePath}`));
}

export async function listProjectFiles(projectId) {
  const db = await openDb();
  const tx = db.transaction('files', 'readonly');
  const all = await reqToPromise(tx.objectStore('files').getAll());
  return projectId ? all.filter((f) => f.projectId === projectId) : all;
}

// FIFO Cover Letter Queue
export async function listQueue(projectId) {
  const db = await openDb();
  const tx = db.transaction('queue', 'readonly');
  const index = tx.objectStore('queue').index('byProject');
  const items = await reqToPromise(index.getAll(projectId));
  return items.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt));
}

export async function listAllQueue() {
  const db = await openDb();
  const tx = db.transaction('queue', 'readonly');
  const items = await reqToPromise(tx.objectStore('queue').getAll());
  return items.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt));
}

export async function addQueueItem(item) {
  const existing = await listQueue(item.projectId);
  const maxOrder = existing.reduce((m, i) => Math.max(m, i.order ?? 0), 0);
  const entry = {
    id: item.id || generateId(),
    projectId: item.projectId,
    title: item.title,
    issueDate: item.issueDate, // YYYYMMDD
    issueDateDisplay: item.issueDateDisplay, // D Month YYYY
    filename: item.filename, // YYYYMMDD <Title>.docx
    docxBytes: item.docxBytes instanceof Uint8Array ? item.docxBytes : new Uint8Array(item.docxBytes),
    createdAt: item.createdAt || new Date().toISOString(),
    order: item.order ?? maxOrder + 1,
  };
  const db = await openDb();
  const tx = db.transaction('queue', 'readwrite');
  tx.objectStore('queue').put(entry);
  await txDone(tx);
  return entry;
}

export async function updateQueueItemsOrder(items) {
  const db = await openDb();
  const tx = db.transaction('queue', 'readwrite');
  const store = tx.objectStore('queue');
  items.forEach((item, idx) => {
    store.put({ ...item, order: idx + 1 });
  });
  await txDone(tx);
}

export async function deleteQueueItem(id) {
  const db = await openDb();
  const tx = db.transaction('queue', 'readwrite');
  tx.objectStore('queue').delete(id);
  await txDone(tx);
}

// Counters (for future N516)
export async function listCounters() {
  const db = await openDb();
  const tx = db.transaction('counters', 'readonly');
  return reqToPromise(tx.objectStore('counters').getAll());
}

export async function saveCounter(key, value) {
  const db = await openDb();
  const tx = db.transaction('counters', 'readwrite');
  tx.objectStore('counters').put({ key, value });
  await txDone(tx);
}

// History (Q13: metadata + SHA-256 hash only)
export async function addHistoryEntry(entry) {
  const record = {
    id: entry.id || generateId(),
    timestampHkt: entry.timestampHkt,
    projectId: entry.projectId,
    jobType: entry.jobType,
    inputName: entry.inputName,
    inputHash: entry.inputHash || '',
    outputName: entry.outputName,
    refUsed: entry.refUsed || '',
    manualOverride: Boolean(entry.manualOverride),
    notes: entry.notes || '',
  };
  const db = await openDb();
  const tx = db.transaction('history', 'readwrite');
  tx.objectStore('history').put(record);
  await txDone(tx);
  return record;
}

export async function listHistory(projectId = null) {
  const db = await openDb();
  const tx = db.transaction('history', 'readonly');
  const all = await reqToPromise(tx.objectStore('history').getAll());
  const filtered = projectId ? all.filter((r) => r.projectId === projectId) : all;
  return filtered.sort((a, b) => (b.timestampHkt || '').localeCompare(a.timestampHkt || ''));
}

export async function findHistoryByHash(inputHash, projectId = null) {
  if (!inputHash) return [];
  const db = await openDb();
  const tx = db.transaction('history', 'readonly');
  const index = tx.objectStore('history').index('byHash');
  const matches = await reqToPromise(index.getAll(inputHash));
  const filtered = projectId ? matches.filter((m) => m.projectId === projectId) : matches;
  return filtered.sort((a, b) => (b.timestampHkt || '').localeCompare(a.timestampHkt || ''));
}

export async function clearAllData() {
  const db = await openDb();
  const names = ['projects', 'files', 'queue', 'counters', 'history', 'meta'];
  const tx = db.transaction(names, 'readwrite');
  for (const name of names) tx.objectStore(name).clear();
  await txDone(tx);
}
