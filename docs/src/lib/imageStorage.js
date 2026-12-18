import { supabase } from './supabase.js';
import { getV3Key } from './crypto.js';

export const IMAGE_BUCKET = 'doc-images';
export const PLACEHOLDER_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

// In-memory cache mapping storage path -> decrypted blob: object URL
const resolvedUrlCache = new Map();
// Track if the bucket is confirmed missing during this session to avoid repeated 404s
let bucketUnavailable = false;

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

/**
 * Encrypts compressed image bytes client-side (AES-256-GCM) and uploads to
 * the private Supabase Storage bucket `doc-images`.
 * Returns `{ path, mime, objectUrl, bytes }` on success, or `null` if unavailable
 * (offline, guest, or bucket not yet created) so the caller can fall back cleanly.
 */
export async function uploadEncryptedImage(dataUrl, userId, docId) {
  if (!userId || !docId || !navigator.onLine || bucketUnavailable) {
    return null;
  }

  try {
    const { bytes, mime } = dataUrlToBytes(dataUrl);
    const encrypted = await encryptBinary(bytes, userId);
    const imgId = crypto.randomUUID();
    const path = `${userId}/${docId}/${imgId}.bin`;

    const { error } = await supabase.storage
      .from(IMAGE_BUCKET)
      .upload(path, new Blob([encrypted], { type: 'application/octet-stream' }), {
        contentType: 'application/octet-stream',
        cacheControl: '31536000',
        upsert: false,
      });

    if (error) {
      const msg = String(error.message || '').toLowerCase();
      if (msg.includes('bucket not found') || error.statusCode === '404') {
        bucketUnavailable = true;
      }
      console.warn('Image storage upload skipped (falling back to inline):', error.message);
      return null;
    }

    const objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    resolvedUrlCache.set(path, objectUrl);

    return { path, mime, objectUrl, bytes: encrypted.byteLength };
  } catch (err) {
    console.warn('Encrypted image upload failed (falling back to inline):', err);
    return null;
  }
}

/**
 * Downloads and decrypts an image blob from Supabase Storage, returning a cached object URL.
 */
export async function resolveEncryptedImageUrl(path, mime, userId) {
  if (!path || !userId) return null;
  if (resolvedUrlCache.has(path)) {
    return resolvedUrlCache.get(path);
  }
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
 * Best-effort cleanup of a deleted image blob from Supabase Storage.
 */
export async function deleteEncryptedImage(path) {
  if (!path) return;
  const cached = resolvedUrlCache.get(path);
  if (cached) {
    URL.revokeObjectURL(cached);
    resolvedUrlCache.delete(path);
  }
  if (!navigator.onLine) return;
  try {
    await supabase.storage.from(IMAGE_BUCKET).remove([path]);
  } catch (err) {
    console.warn('Failed to remove image blob:', err);
  }
}
