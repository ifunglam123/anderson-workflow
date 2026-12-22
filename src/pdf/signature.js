/**
 * Signature image preparation: RGBA alpha-preserving ink crop.
 * Transparent pixels in wil.png are stored as RGB=0, alpha=0 — NEVER run
 * luminance background removal on an image that already has transparency.
 */

/**
 * Compute tight ink bounding box from ImageData.
 * Returns { x, y, width, height, hasAlpha }.
 */
export function computeInkBounds(imageData, alphaThreshold = 10) {
  const { data, width, height } = imageData;
  let hasTransparency = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 245) {
      hasTransparency = true;
      break;
    }
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const a = data[idx + 3];

      const isInk = hasTransparency ? a > alphaThreshold : r < 235 || g < 235 || b < 235;
      if (isInk) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, width, height, hasTransparency };
  }
  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    hasTransparency,
  };
}

/**
 * Load and crop signature PNG bytes to a reusable offscreen canvas.
 * Returns { canvas, width, height, aspectRatio, bounds }.
 */
export async function prepareSignatureCanvas(pngBytes) {
  const blob = new Blob([pngBytes], { type: 'image/png' });
  const bitmap = await createImageBitmap(blob);

  const src = document.createElement('canvas');
  src.width = bitmap.width;
  src.height = bitmap.height;
  const sctx = src.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(bitmap, 0, 0);
  if (bitmap.close) bitmap.close();

  const imgData = sctx.getImageData(0, 0, src.width, src.height);
  const bounds = computeInkBounds(imgData);

  // Only apply white-background -> alpha conversion for opaque replacement signatures
  if (!bounds.hasTransparency) {
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (lum > 235) {
        d[i + 3] = 0;
      } else {
        d[i + 3] = Math.round(Math.max(0, Math.min(255, (245 - lum) * (255 / 180))));
      }
    }
    sctx.putImageData(imgData, 0, 0);
  }

  const cropped = document.createElement('canvas');
  cropped.width = bounds.width;
  cropped.height = bounds.height;
  const cctx = cropped.getContext('2d');
  cctx.drawImage(
    src,
    bounds.x, bounds.y, bounds.width, bounds.height,
    0, 0, bounds.width, bounds.height
  );

  src.width = 0;
  src.height = 0;

  return {
    canvas: cropped,
    width: bounds.width,
    height: bounds.height,
    aspectRatio: bounds.height / bounds.width,
    bounds,
  };
}
