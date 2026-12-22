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
