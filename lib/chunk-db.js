/**
 * Video DownloadHelper - Persistent Chunk Cache (IndexedDB)
 * 
 * Stores downloaded video/audio segments persistently on disk.
 * If a download is paused, interrupted, or the browser is closed,
 * already-downloaded chunks are preserved so resuming starts exactly
 * where it left off without wasting data or bandwidth.
 */

const DB_NAME = 'VDH_Chunk_Cache';
const DB_VERSION = 2;
const STORE_NAME = 'segments';
const FINAL_STORE_NAME = 'finalBlobs';

let dbInstance = null;

function openDB() {
  if (dbInstance) return Promise.resolve(dbInstance);

  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('taskId', 'taskId', { unique: false });
      }
      if (!db.objectStoreNames.contains(FINAL_STORE_NAME)) {
        db.createObjectStore(FINAL_STORE_NAME, { keyPath: 'taskId' });
      }
    };

    req.onsuccess = (e) => {
      dbInstance = e.target.result;
      dbInstance.onclose = () => { dbInstance = null; };
      resolve(dbInstance);
    };

    req.onerror = (e) => {
      reject(new Error('IndexedDB open error: ' + (e.target.error ? e.target.error.message : 'Unknown')));
    };
  });
}

/**
 * Save a single downloaded segment into IndexedDB
 */
async function saveSegment(taskId, index, arrayBuffer) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const item = {
        key: `${taskId}_${index}`,
        taskId,
        index,
        data: arrayBuffer,
        size: arrayBuffer.byteLength,
        timestamp: Date.now()
      };
      store.put(item);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    console.warn('[ChunkDB] saveSegment error:', err);
    return false;
  }
}

/**
 * Get a set of all segment indices that have already been saved for this task
 */
async function getCachedIndices(taskId) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('taskId');
      const req = index.getAllKeys(IDBKeyRange.only(taskId));

      req.onsuccess = () => {
        // req.result is array of keys: `${taskId}_${index}`
        const indices = new Set();
        if (req.result && Array.isArray(req.result)) {
          for (const key of req.result) {
            const idxStr = key.split('_').pop();
            const idx = parseInt(idxStr, 10);
            if (!isNaN(idx)) indices.add(idx);
          }
        }
        resolve(indices);
      };

      req.onerror = () => resolve(new Set());
    });
  } catch (err) {
    console.warn('[ChunkDB] getCachedIndices error:', err);
    return new Set();
  }
}

/**
 * Retrieve a specific segment's ArrayBuffer
 */
async function getSegment(taskId, index) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(`${taskId}_${index}`);

      req.onsuccess = () => {
        if (req.result && req.result.data) {
          resolve(req.result.data);
        } else {
          resolve(null);
        }
      };

      req.onerror = () => resolve(null);
    });
  } catch (err) {
    return null;
  }
}

/**
 * Retrieve all segments for a task as an ordered array of Uint8Arrays
 */
async function getAllSegments(taskId, totalSegments) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('taskId');
      const req = index.getAll(IDBKeyRange.only(taskId));

      req.onsuccess = () => {
        const items = req.result || [];
        const result = new Array(totalSegments);

        for (const it of items) {
          if (it.index < totalSegments && it.data) {
            result[it.index] = new Uint8Array(it.data);
          }
        }
        resolve(result);
      };

      req.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    console.warn('[ChunkDB] getAllSegments error:', err);
    return new Array(totalSegments);
  }
}

/**
 * Remove all cached chunks for a completed or cancelled task
 */
async function clearTaskChunks(taskId) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('taskId');
      const req = index.getAllKeys(IDBKeyRange.only(taskId));

      req.onsuccess = () => {
        const keys = req.result || [];
        for (const k of keys) {
          store.delete(k);
        }
      };

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch (err) {
    return false;
  }
}

/**
 * Save an assembled final video Blob into IndexedDB
 */
async function saveFinalBlob(taskId, blob) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(FINAL_STORE_NAME, 'readwrite');
      const store = tx.objectStore(FINAL_STORE_NAME);
      store.put({ taskId, blob, timestamp: Date.now() });
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    console.warn('[ChunkDB] saveFinalBlob error:', err);
    return false;
  }
}

/**
 * Retrieve the assembled final video Blob from IndexedDB
 */
async function getFinalBlob(taskId) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(FINAL_STORE_NAME, 'readonly');
      const store = tx.objectStore(FINAL_STORE_NAME);
      const req = store.get(taskId);
      req.onsuccess = () => {
        if (req.result && req.result.blob) {
          resolve(req.result.blob);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
  } catch (err) {
    console.warn('[ChunkDB] getFinalBlob error:', err);
    return null;
  }
}

/**
 * Delete the assembled final video Blob from IndexedDB
 */
async function deleteFinalBlob(taskId) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(FINAL_STORE_NAME, 'readwrite');
      const store = tx.objectStore(FINAL_STORE_NAME);
      store.delete(taskId);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  } catch (err) {
    return false;
  }
}

const ChunkDB = {
  saveSegment,
  getCachedIndices,
  getSegment,
  getAllSegments,
  clearTaskChunks,
  saveFinalBlob,
  getFinalBlob,
  deleteFinalBlob
};

if (typeof window !== 'undefined') window.ChunkDB = ChunkDB;
if (typeof self !== 'undefined') self.ChunkDB = ChunkDB;
if (typeof globalThis !== 'undefined') globalThis.ChunkDB = ChunkDB;

try {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ChunkDB;
  }
} catch (e) {}
