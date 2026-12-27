/**
 * Lazy-loaded local Tesseract.js English OCR worker.
 * Strictly zero external network calls: uses locally bundled worker/core/traineddata.
 */

let workerPromise = null;

async function getOcrWorker() {
  if (workerPromise) return workerPromise;
  workerPromise = (async () => {
    const { createWorker } = await import('tesseract.js');
    const base = new URL('./vendor/tesseract/', window.location.href).href;
    const worker = await createWorker('eng', 1, {
      workerPath: `${base}worker.min.js`,
      corePath: `${base}core/`,
      langPath: `${base}lang/`,
      gzip: true,
      cacheMethod: 'none',
    });
    return worker;
  })();
  return workerPromise;
}

/**
 * Run OCR on a canvas or image blob/data URL.
 * Returns { text, words: [{ text, bbox: { x0, y0, x1, y1 }, confidence }] }.
 */
export async function runOcrOnCanvas(canvas) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(canvas);
  const words = (data.words || []).map((w) => ({
    text: w.text,
    bbox: w.bbox,
    confidence: w.confidence,
  }));
  return {
    text: data.text || '',
    words,
  };
}

// Keep OCR coordinates in the same top-left point space as PDF.js text.
export function ocrItems(result, scale) {
  return result.words.filter(w => w.bbox && w.confidence >= 45 && w.text.trim()).map(w => {
    const { x0, x1, y0, y1 } = w.bbox;
    const height = (y1 - y0) / scale;
    return {
      str: w.text, x: x0 / scale, x1: x1 / scale, y: y0 / scale, y1: y1 / scale,
      baselineY: y1 / scale, width: (x1 - x0) / scale, height, source: 'ocr',
    };
  });
}

export async function terminateOcrWorker() {
  if (workerPromise) {
    try {
      const worker = await workerPromise;
      await worker.terminate();
    } catch {
      // Ignore termination errors
    }
    workerPromise = null;
  }
}
