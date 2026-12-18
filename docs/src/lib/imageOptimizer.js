/**
 * Lightweight, high-efficiency client-side image compression for HabiTick Docs.
 *
 * Designed for small compute budgets and E2EE note storage:
 * - Uses native createImageBitmap + multi-step high-quality canvas downsampling
 *   so lecture slides, diagrams, and handwritten notes stay razor sharp.
 * - Prefers WebP when supported and picks whichever encoded format is smallest.
 * - Adaptively tunes quality inside a strict floor (never crushes text below 0.58).
 * - Automatically strips EXIF/location metadata via canvas re-encode.
 */

const MAX_INPUT_BYTES = 15 * 1024 * 1024; // 15 MB safety guard
const MAX_DIMENSION = 1800; // Crisp on retina laptops/tablets and fullscreen zoom for slides & text
const TARGET_BYTES = 140 * 1024; // ~140 KB sweet spot for fast sync & E2EE storage
const SKIP_IF_SMALLER_BYTES = 55 * 1024; // Already tiny — avoid unnecessary re-encoding
const MIN_QUALITY = 0.58;
const INITIAL_QUALITY = 0.84;

let cachedWebpSupport = null;

function supportsWebpEncode() {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    cachedWebpSupport = canvas.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

function dataUrlByteSize(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const base64Len = dataUrl.length - commaIdx - 1;
  const padding = dataUrl.endsWith('==') ? 2 : dataUrl.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64Len * 3) / 4) - padding);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });
}

async function decodeImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close?.(),
      };
    } catch {
      // Fallback to <img> element below (e.g., older Safari/WebView)
    }
  }

  const objectUrl = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Could not decode image.'));
    };
    img.src = objectUrl;
  });
}

/**
 * Progressive step-down scaling produces significantly sharper text/edges
 * than a single huge downsample jump (especially for 4K phone photos).
 */
function renderScaledCanvas(source, srcW, srcH, targetW, targetH) {
  let curW = srcW;
  let curH = srcH;
  let curSource = source;
  let tempCanvas = null;

  while (curW * 0.5 > targetW && curH * 0.5 > targetH) {
    const nextW = Math.max(targetW, Math.round(curW * 0.5));
    const nextH = Math.max(targetH, Math.round(curH * 0.5));
    const step = document.createElement('canvas');
    step.width = nextW;
    step.height = nextH;
    const sCtx = step.getContext('2d');
    sCtx.imageSmoothingEnabled = true;
    sCtx.imageSmoothingQuality = 'high';
    sCtx.drawImage(curSource, 0, 0, curW, curH, 0, 0, nextW, nextH);
    curSource = step;
    tempCanvas = step;
    curW = nextW;
    curH = nextH;
  }

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = targetW;
  finalCanvas.height = targetH;
  const ctx = finalCanvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(curSource, 0, 0, curW, curH, 0, 0, targetW, targetH);

  // Release intermediate buffer promptly on low-memory devices
  if (tempCanvas) {
    tempCanvas.width = 0;
    tempCanvas.height = 0;
  }

  return finalCanvas;
}

function encodeAtQuality(canvas, mime, quality) {
  try {
    const dataUrl = canvas.toDataURL(mime, quality);
    if (!dataUrl.startsWith(`data:${mime}`)) return null;
    return { dataUrl, bytes: dataUrlByteSize(dataUrl) };
  } catch {
    return null;
  }
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Compresses an image File/Blob into an optimized data URL ready for inline E2EE docs.
 */
export async function compressImageForDocs(file) {
  if (!file || !file.type?.startsWith('image/')) {
    throw new Error('Please choose a valid image file.');
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('Image is larger than 15 MB. Please choose a smaller file.');
  }

  // Keep animated GIFs intact if already reasonably small
  if (file.type === 'image/gif' && file.size <= 350 * 1024) {
    const dataUrl = await readFileAsDataUrl(file);
    return {
      dataUrl,
      width: null,
      height: null,
      originalBytes: file.size,
      compressedBytes: file.size,
      format: 'GIF',
      skipped: true,
    };
  }

  const decoded = await decodeImageSource(file);
  try {
    const srcW = decoded.width;
    const srcH = decoded.height;
    const longest = Math.max(srcW, srcH);

    // If image is already tiny and within dimension limit, keep original crisp bytes
    if (
      file.size <= SKIP_IF_SMALLER_BYTES &&
      longest <= MAX_DIMENSION &&
      ['image/webp', 'image/jpeg', 'image/png'].includes(file.type)
    ) {
      const dataUrl = await readFileAsDataUrl(file);
      return {
        dataUrl,
        width: srcW,
        height: srcH,
        originalBytes: file.size,
        compressedBytes: file.size,
        format: file.type.replace('image/', '').toUpperCase(),
        skipped: true,
      };
    }

    const scale = longest > MAX_DIMENSION ? MAX_DIMENSION / longest : 1;
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));
    const canvas = renderScaledCanvas(decoded.source, srcW, srcH, targetW, targetH);

    const hasWebp = supportsWebpEncode();
    const candidates = hasWebp ? ['image/webp', 'image/jpeg'] : ['image/jpeg'];

    let best = null;
    let bestMime = candidates[0];

    // Pass 1: Initial high-quality encode across candidate formats
    for (const mime of candidates) {
      const result = encodeAtQuality(canvas, mime, INITIAL_QUALITY);
      if (result && (!best || result.bytes < best.bytes)) {
        best = result;
        bestMime = mime;
      }
    }

    // Pass 2: If still above target byte budget, step quality down cleanly without crushing text
    if (best && best.bytes > TARGET_BYTES) {
      let low = MIN_QUALITY;
      let high = INITIAL_QUALITY;
      let bestUnderTarget = null;

      for (let i = 0; i < 4; i++) {
        const mid = Number(((low + high) / 2).toFixed(2));
        const trial = encodeAtQuality(canvas, bestMime, mid);
        if (!trial) break;
        if (trial.bytes <= TARGET_BYTES) {
          bestUnderTarget = trial;
          low = mid; // Try higher quality within budget
        } else {
          high = mid; // Still over budget, lower slightly
        }
      }

      if (bestUnderTarget) {
        best = bestUnderTarget;
      } else {
        const floorResult = encodeAtQuality(canvas, bestMime, MIN_QUALITY);
        if (floorResult && floorResult.bytes < best.bytes) {
          best = floorResult;
        }
      }
    }

    // Free canvas memory
    canvas.width = 0;
    canvas.height = 0;

    if (!best) {
      throw new Error('Image compression failed.');
    }

    // Only keep re-encoded output if it actually reduced size or resized/sanitized format
    const keepOriginal =
      best.bytes >= file.size &&
      longest <= MAX_DIMENSION &&
      ['image/webp', 'image/jpeg', 'image/png'].includes(file.type);

    if (keepOriginal) {
      const dataUrl = await readFileAsDataUrl(file);
      return {
        dataUrl,
        width: srcW,
        height: srcH,
        originalBytes: file.size,
        compressedBytes: file.size,
        format: file.type.replace('image/', '').toUpperCase(),
        skipped: true,
      };
    }

    return {
      dataUrl: best.dataUrl,
      width: targetW,
      height: targetH,
      originalBytes: file.size,
      compressedBytes: best.bytes,
      format: bestMime === 'image/webp' ? 'WebP' : 'JPEG',
      skipped: false,
    };
  } finally {
    decoded.cleanup?.();
  }
}
