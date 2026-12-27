/**
 * PDF signing & flattening pipeline.
 * Renders pages one at a time at target DPI (144 drawings, 300 certs),
 * composites cropped RGBA signature onto selected pages, encodes as JPEG,
 * and assembles a flattened image-only PDF preserving exact original page sizes.
 */

import { runOcrOnCanvas, ocrItems } from '../classify/ocr.js';
import { PDFDocument } from 'pdf-lib';
import {
  loadPdfDocument,
  extractPageTextItems,
  renderPageToCanvas,
  releaseCanvas,
} from './renderer.js';
import {
  detectDesignDrawingAnchor,
  detectCheckCertAnchor,
  detectIceCertAnchor,
} from './anchors.js';

function hasTarget(jobType, text) {
  const normalized = text.replace(/[_\s]+/g, ' ').replace(/’/g, "'");
  if (jobType === 'designDrawing') {
    return /structural\s*design\s*checker/i.test(normalized) ||
      (/cheung\s*yiu\s*sun/i.test(normalized) && /rse\s*38\s*\/\s*06/i.test(normalized));
  }
  const firm = /wilson\s*&?\s*associates/i.test(normalized);
  if (jobType === 'checkCert') {
    return /design\s*checker(?:'s)?\s*certification/i.test(normalized) ||
      (firm && /signed\s*for|i\/we certify/i.test(normalized));
  }
  return /signed\s*:/i.test(normalized) && (firm || /cheung\s*yiu\s*sun/i.test(normalized));
}

async function analyzePage(pdfDoc, pageNumber, jobType, sigInfo, projectConfig, cachedOcr) {
  const textInfo = await extractPageTextItems(pdfDoc, pageNumber);
  const { widthPt, heightPt } = textInfo;
  const needsOcr = (Boolean(cachedOcr) || textInfo.fullText.trim().length < 40) && !hasTarget(jobType, textInfo.fullText);
  if (needsOcr) {
    try {
      let words = cachedOcr;
      if (!words) {
        const dpi = Math.min(180, 72 * 3800 / Math.max(widthPt, heightPt));
        const scan = await renderPageToCanvas(pdfDoc, pageNumber, dpi);
        try {
          words = ocrItems(await runOcrOnCanvas(scan.canvas), scan.scale);
        } finally {
          releaseCanvas(scan.canvas);
        }
      }
      textInfo.items = [...textInfo.items, ...words];
      textInfo.fullText = textInfo.items.map(i => i.str).join(' ');
    } catch {
      return { shouldSign: false, needsManualCheck: true, reason: 'Local OCR could not read this page. Select the signing field.' };
    }
  }
  if (!hasTarget(jobType, textInfo.fullText)) {
    return { shouldSign: false, needsManualCheck: needsOcr, reason: needsOcr
      ? 'No reliable signing label in this scan. Review the page.'
      : 'No matching signing section on this page.' };
  }

  const dpi = Math.min(jobType === 'designDrawing' ? 108 : 144, 72 * 4096 / Math.max(widthPt, heightPt));
  const rendered = await renderPageToCanvas(pdfDoc, pageNumber, dpi);
  try {
    const detect = {
      designDrawing: detectDesignDrawingAnchor,
      checkCert: detectCheckCertAnchor,
      iceCert: detectIceCertAnchor,
    }[jobType];
    const placement = detect({
      textInfo, widthPt, heightPt, sigAspect: sigInfo.aspectRatio,
      ctx: rendered.ctx, scale: rendered.scale, cfg: projectConfig?.signing?.[jobType],
    });
    if (needsOcr && placement.shouldSign) {
      placement.confidence = 'medium';
      placement.reason = 'Local OCR: ' + placement.reason;
    }
    if (placement.shouldSign && (placement.yPt < 0 || placement.xPt < 0 ||
        placement.xPt + placement.widthPt > widthPt || placement.yPt + placement.heightPt > heightPt)) {
      return { shouldSign: false, needsManualCheck: true, reason: 'The field extends outside this page.' };
    }
    return placement;
  } finally {
    releaseCanvas(rendered.canvas);
  }
}

export function requiresPlacementReview(pages) {
  return !pages.some(p => p.placement.shouldSign) ||
    pages.some(({ placement: p }) => p.needsManualCheck || (p.shouldSign && p.confidence !== 'high'));
}

/**
 * Analyze a PDF for a signing job without flattening yet.
 * Returns per-page metadata and detected signature placements so the user can preview/adjust.
 */
export async function analyzePdfForSigning({ pdfBytes, jobType, sigInfo, projectConfig, ocrPages = {} }) {
  const pdfDoc = await loadPdfDocument(pdfBytes);
  const pageCount = pdfDoc.numPages;
  const dpi =
    jobType === 'designDrawing'
      ? projectConfig?.signing?.designDrawing?.flattenDpi ?? 144
      : jobType === 'checkCert'
        ? projectConfig?.signing?.checkCert?.flattenDpi ?? 300
        : projectConfig?.signing?.iceCert?.flattenDpi ?? 300;

  const pages = [];
  const threshold = projectConfig?.signing?.alreadySignedWarningThreshold ?? 0.015;
  try {
    for (let p = 1; p <= pageCount; p++) {
      const page = await pdfDoc.getPage(p);
      const { width, height } = page.getViewport({ scale: 1 });
      const placement = await analyzePage(pdfDoc, p, jobType, sigInfo, projectConfig, ocrPages[p]);
      pages.push({
        pageNumber: p, widthPt: width, heightPt: height,
        annotationCount: (await page.getAnnotations({ intent: 'display' }).catch(() => [])).length,
        placement: {
          ...placement,
          likelyAlreadySigned: Boolean(placement.shouldSign && placement.inkDensity >= threshold),
        },
      });
    }
    return { pageCount, dpi, pages };
  } finally {
    await pdfDoc.destroy();
  }
}

/**
 * Flatten and sign a PDF using the analyzed (and optionally user-adjusted) placements.
 * Processes ONE page at a time to keep memory bounded on large A1 drawing sets.
 */
export async function signAndFlattenPdf({
  pdfBytes,
  sigInfo,
  placements,
  dpi = 144,
  jpegQuality = 0.90,
  onProgress = null,
}) {
  const srcDoc = await loadPdfDocument(pdfBytes);
  const outDoc = await PDFDocument.create();
  const pageCount = srcDoc.numPages;
  if (!placements.some(p => p.shouldSign && p.pageNumber >= 1 && p.pageNumber <= pageCount)) {
    await srcDoc.destroy();
    throw new Error('No matching page for the signature.');
  }

  for (let p = 1; p <= pageCount; p++) {
    if (onProgress) onProgress({ page: p, total: pageCount });
    const rendered = await renderPageToCanvas(srcDoc, p, dpi);
    const { canvas, ctx, widthPt, heightPt, scale } = rendered;

    const pagePlan = placements.find((pl) => pl.pageNumber === p);
    if (pagePlan?.shouldSign) {
      const { xPt, yPt, widthPt: w, heightPt: h } = pagePlan;
      if (![xPt, yPt, w, h].every(Number.isFinite) || xPt < 0 || yPt < 0 || w <= 0 || h <= 0 ||
          xPt + w > widthPt + 0.01 || yPt + h > heightPt + 0.01) {
        releaseCanvas(canvas);
        await srcDoc.destroy();
        throw new Error('Signature falls outside page ' + p + '. Review its position.');
      }
      const xPx = pagePlan.xPt * scale;
      const yPx = pagePlan.yPt * scale;
      const wPx = pagePlan.widthPt * scale;
      const hPx = pagePlan.heightPt * scale;
      ctx.drawImage(sigInfo.canvas, xPx, yPx, wPx, hPx);
    }

    const jpegBlob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', jpegQuality)
    );
    const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
    releaseCanvas(canvas);

    const embedded = await outDoc.embedJpg(jpegBytes);
    const outPage = outDoc.addPage([widthPt, heightPt]);
    outPage.drawImage(embedded, {
      x: 0,
      y: 0,
      width: widthPt,
      height: heightPt,
    });
  }

  await srcDoc.destroy();
  const outBytes = await outDoc.save({ useObjectStreams: false });
  return {
    bytes: outBytes,
    pageCount,
    dpi,
  };
}
