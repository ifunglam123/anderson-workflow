/**
 * pdf.js loader and page renderer.
 * Always renders upright (applies /Rotate automatically) with annotationMode ENABLE
 * so /FreeText and /Stamp annotations are captured into the flattened output.
 */

import * as pdfjsLib from 'pdfjs-dist';

let workerConfigured = false;

export function ensurePdfJsWorker() {
  if (workerConfigured) return;
  if (typeof window !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      './vendor/pdfjs/pdf.worker.min.mjs',
      window.location.href
    ).href;
  }
  workerConfigured = true;
}

/**
 * Open a PDF document from Uint8Array or ArrayBuffer.
 */
export async function loadPdfDocument(bytes) {
  ensurePdfJsWorker();
  const data = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes.slice(0));
  const loadingTask = pdfjsLib.getDocument({
    data,
    // Disable any external font/cMap fetches to satisfy strict offline CSP
    useSystemFonts: true,
    isEvalSupported: false,
  });
  return loadingTask.promise;
}

/**
 * Return upright viewport dimensions in PDF points (1/72 inch) for a 1-based page number.
 */
export async function getPageSizePt(pdfDoc, pageNumber) {
  const page = await pdfDoc.getPage(pageNumber);
  const vp = page.getViewport({ scale: 1.0 });
  return { widthPt: vp.width, heightPt: vp.height, rotation: page.rotate || 0 };
}

/**
 * Extract positioned text items in top-left upright viewport coordinates (PDF points, scale=1).
 * Returns { fullText, items: [{ str, x, y, width, height, x1, y1 }] }.
 */
export async function extractPageTextItems(pdfDoc, pageNumber) {
  const page = await pdfDoc.getPage(pageNumber);
  const vp = page.getViewport({ scale: 1.0 });
  const textContent = await page.getTextContent({ includeMarkedContent: false });

  // Also read FreeText annotation contents so typed fields in Appendix 9A are discoverable
  const annotations = await page.getAnnotations({ intent: 'display' }).catch(() => []);

  const items = [];
  for (const item of textContent.items) {
    if (!item.str || !item.str.trim()) continue;
    // Transform from PDF user space -> upright viewport space (origin top-left)
    const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 10;
    const width = Math.abs(item.width * vp.scale) || fontHeight * item.str.length * 0.5;
    // tx[4], tx[5] is baseline-left in viewport coords (y downward)
    const x = tx[4];
    const baselineY = tx[5];
    const y = baselineY - fontHeight * 0.85;
    items.push({
      str: item.str,
      x,
      y,
      baselineY,
      width,
      height: fontHeight,
      x1: x + width,
      y1: baselineY + fontHeight * 0.15,
      source: 'text',
    });
  }

  for (const ann of annotations) {
    const content = (ann.contentsObj?.str || ann.contents || ann.fieldValue || '').trim();
    if (!content) continue;
    if (ann.rect && ann.rect.length === 4) {
      const rect = vp.convertToViewportRectangle(ann.rect);
      const x = Math.min(rect[0], rect[2]);
      const x1 = Math.max(rect[0], rect[2]);
      const y = Math.min(rect[1], rect[3]);
      const y1 = Math.max(rect[1], rect[3]);
      items.push({
        str: content,
        x,
        y,
        baselineY: y1,
        width: x1 - x,
        height: y1 - y,
        x1,
        y1,
        source: 'annotation',
      });
    }
  }

  const fullText = items.map((i) => i.str).join(' ');
  return {
    fullText,
    items,
    widthPt: vp.width,
    heightPt: vp.height,
    annotationCount: annotations.length,
  };
}

/**
 * Render a PDF page upright into an HTMLCanvasElement at the given DPI.
 * AnnotationMode.ENABLE ensures FreeText/Stamp annotations are painted onto the bitmap.
 */
export async function renderPageToCanvas(pdfDoc, pageNumber, dpi = 144) {
  const page = await pdfDoc.getPage(pageNumber);
  const scale = dpi / 72;
  const vp = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({
    canvasContext: ctx,
    viewport: vp,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  }).promise;

  return {
    canvas,
    ctx,
    widthPt: vp.width / scale,
    heightPt: vp.height / scale,
    scale,
  };
}

/**
 * Release canvas backing store immediately to keep memory low on large A1 sets.
 */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}
