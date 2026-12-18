import { supabase } from './supabase.js';
import { getV3Key } from './crypto.js';

export const IMAGE_BUCKET = 'doc-images';
export const PLACEHOLDER_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const IDB_NAME = 'ht_docs_images';
const IDB_VERSION = 1;
const STORE_BLOBS = 'blobs';
const STORE_DELETES = 'pendingDeletes';

// In-memory cache mapping storage path -> decrypted blob: object URL
const resolvedUrlCache = new Map();
// Track if the bucket is confirmed missing during this session to avoid repeated 404s
let bucketUnavailable = false;
let idbPromise = null;
let flushing = false;

function openImageDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(STORE_DELETES)) {
          db.createObjectStore(STORE_DELETES, { keyPath: 'path' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return idbPromise;
}

async function idbGet(storeName, key) {
  const db = await openImageDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(storeName, value) {
  const db = await openImageDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbDelete(storeName, key) {
  const db = await openImageDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbGetAll(storeName) {
  const db = await openImageDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function dataUrlToBytes(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = header.match(/data:([^;]+)/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/webp';
  const binary = atob(dataUrl.slice(commaIdx + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, mime };
}

async function encryptBinary(bytes, userId) {
  const key = await getV3Key(userId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    bytes
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return combined;
}

async function decryptBinary(encryptedBuffer, userId) {
  const key = await getV3Key(userId);
  const combined = new Uint8Array(encryptedBuffer);
  if (combined.byteLength <= 12) {
    throw new Error('Encrypted image payload is truncated.');
  }
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
}

async function uploadBlobToBucket(path, encryptedBytes) {
  const { error } = await supabase.storage
    .from(IMAGE_BUCKET)
    .upload(path, new Blob([encryptedBytes], { type: 'application/octet-stream' }), {
      contentType: 'application/octet-stream',
      cacheControl: '31536000',
      upsert: true,
    });

  if (error) {
    const msg = String(error.message || '').toLowerCase();
    if (msg.includes('bucket not found') || error.statusCode === '404') {
      bucketUnavailable = true;
    }
    return { ok: false, error };
  }
  return { ok: true };
}

/**
 * Encrypts compressed image bytes client-side (AES-256-GCM), saves immediately
 * to IndexedDB for offline resilience, and uploads to Supabase Storage when online.
 */
export async function uploadEncryptedImage(dataUrl, userId, docId) {
  if (!userId || !docId || bucketUnavailable) {
    return null;
  }

  try {
    const { bytes, mime } = dataUrlToBytes(dataUrl);
    const encrypted = await encryptBinary(bytes, userId);
    const imgId = crypto.randomUUID();
    const path = `${userId}/${docId}/${imgId}.bin`;

    let synced = false;
    if (navigator.onLine) {
      const res = await uploadBlobToBucket(path, encrypted);
      if (res.ok) {
        synced = true;
      } else if (bucketUnavailable) {
        return null;
      }
    }

    // Always persist locally in IndexedDB (pending=true if offline/failed upload)
    await idbPut(STORE_BLOBS, {
      path,
      mime,
      data: encrypted.buffer,
      pending: !synced,
      userId,
    });

    const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    resolvedUrlCache.set(path, objectUrl);

    return { path, mime, objectUrl, bytes: encrypted.byteLength, offlineQueued: !synced };
  } catch (err) {
    console.warn('Encrypted image save failed (falling back to inline):', err);
    return null;
  }
}

/**
 * Resolves an image URL from memory cache -> IndexedDB -> Supabase Storage,
 * caching downloaded blobs into IndexedDB for future offline reads.
 */
export async function resolveEncryptedImageUrl(path, mime, userId) {
  if (!path || !userId) return null;
  if (resolvedUrlCache.has(path)) {
    return resolvedUrlCache.get(path);
  }

  // 1. Try local IndexedDB cache first (works offline, 0ms network)
  const cached = await idbGet(STORE_BLOBS, path);
  if (cached?.data) {
    try {
      const decrypted = await decryptBinary(cached.data, userId);
      const objectUrl = URL.createObjectURL(
        new Blob([decrypted], { type: cached.mime || mime || 'image/webp' })
      );
      resolvedUrlCache.set(path, objectUrl);
      return objectUrl;
    } catch (err) {
      console.warn('Failed to decrypt cached image:', err);
    }
  }

  // 2. Fallback to Supabase Storage if online
  if (!navigator.onLine) return null;

  try {
    const { data, error } = await supabase.storage
      .from(IMAGE_BUCKET)
      .download(path);

    if (error || !data) {
      console.warn('Failed to download encrypted image:', error?.message);
      return null;
    }

    const buffer = await data.arrayBuffer();
    // Persist encrypted blob to IndexedDB for future offline access
    await idbPut(STORE_BLOBS, {
      path,
      mime: mime || 'image/webp',
      data: buffer,
      pending: false,
      userId,
    });

    const decrypted = await decryptBinary(buffer, userId);
    const objectUrl = URL.createObjectURL(new Blob([decrypted], { type: mime || 'image/webp' }));
    resolvedUrlCache.set(path, objectUrl);
    return objectUrl;
  } catch (err) {
    console.warn('Failed to decrypt image:', err);
    return null;
  }
}

/**
 * Removes an image from memory cache, IndexedDB, and Supabase Storage
 * (or queues the delete in IndexedDB if currently offline).
 */
export async function deleteEncryptedImage(path) {
  if (!path) return;
  const cached = resolvedUrlCache.get(path);
  if (cached) {
    URL.revokeObjectURL(cached);
    resolvedUrlCache.delete(path);
  }
  await idbDelete(STORE_BLOBS, path);

  if (!navigator.onLine) {
    await idbPut(STORE_DELETES, { path });
    return;
  }
  try {
    await supabase.storage.from(IMAGE_BUCKET).remove([path]);
  } catch {
    await idbPut(STORE_DELETES, { path });
  }
}

/**
 * Replays any pending offline image uploads and deletes when back online.
 */
export async function flushPendingImageSync(userId) {
  if (!userId || !navigator.onLine || bucketUnavailable || flushing) return;
  flushing = true;
  try {
    // 1. Replay pending uploads
    const allBlobs = await idbGetAll(STORE_BLOBS);
    const pendingUploads = allBlobs.filter(b => b.pending && b.userId === userId && b.data);
    for (const item of pendingUploads) {
      const res = await uploadBlobToBucket(item.path, new Uint8Array(item.data));
      if (res.ok) {
        await idbPut(STORE_BLOBS, { ...item, pending: false });
      } else if (bucketUnavailable) {
        break;
      }
    }

    // 2. Replay pending deletes
    const pendingDeletes = await idbGetAll(STORE_DELETES);
    for (const del of pendingDeletes) {
      try {
        const { error } = await supabase.storage.from(IMAGE_BUCKET).remove([del.path]);
        if (!error) {
          await idbDelete(STORE_DELETES, del.path);
        }
      } catch {
        // Retry next reconnect
      }
    }
  } finally {
    flushing = false;
  }
}
