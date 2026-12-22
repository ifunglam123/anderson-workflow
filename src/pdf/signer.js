/**
 * PDF signing & flattening pipeline.
 * Renders pages one at a time at target DPI (144 drawings, 300 certs),
 * composites cropped RGBA signature onto selected pages, encodes as JPEG,
 * and assembles a flattened image-only PDF preserving exact original page sizes.
 */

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

/**
 * Analyze a PDF for a signing job without flattening yet.
 * Returns per-page metadata and detected signature placements so the user can preview/adjust.
 */
export async function analyzePdfForSigning({ pdfBytes, jobType, sigInfo, projectConfig }) {
  const pdfDoc = await loadPdfDocument(pdfBytes);
  const pageCount = pdfDoc.numPages;
  const dpi =
    jobType === 'designDrawing'
      ? projectConfig?.signing?.designDrawing?.flattenDpi ?? 144
      : jobType === 'checkCert'
        ? projectConfig?.signing?.checkCert?.flattenDpi ?? 300
        : projectConfig?.signing?.iceCert?.flattenDpi ?? 300;

  const pages = [];
  for (let p = 1; p <= pageCount; p++) {
    const textInfo = await extractPageTextItems(pdfDoc, p);
    const { widthPt, heightPt } = textInfo;
    let placement = { shouldSign: false, reason: 'Page does not match signing target.' };

    // For anchor underline pixel scan, render candidate pages at moderate scale (~108–144 DPI)
    let needsScan = false;
    if (jobType === 'designDrawing') {
      const lower = (textInfo.fullText || '').toLowerCase();
      needsScan = lower.includes('structural design checker') || lower.includes('cheung yiu sun');
    } else if (jobType === 'checkCert') {
      const lower = (textInfo.fullText || '').toLowerCase();
      needsScan =
        lower.includes("design checker's certification") ||
        lower.includes('design checker’s certification') ||
        (lower.includes('i/we certify') && lower.includes('wilson'));
    } else if (jobType === 'iceCert') {
      needsScan = p === 1;
    }

    if (needsScan) {
      const scanDpi = jobType === 'designDrawing' ? 72 : 144;
      const rendered = await renderPageToCanvas(pdfDoc, p, scanDpi);
      try {
        if (jobType === 'designDrawing') {
          placement = detectDesignDrawingAnchor({
            textInfo,
            widthPt,
            heightPt,
            sigAspect: sigInfo.aspectRatio,
            ctx: rendered.ctx,
            scale: rendered.scale,
            cfg: projectConfig?.signing?.designDrawing,
          });
        } else if (jobType === 'checkCert') {
          placement = detectCheckCertAnchor({
            textInfo,
            widthPt,
            heightPt,
            sigAspect: sigInfo.aspectRatio,
            ctx: rendered.ctx,
            scale: rendered.scale,
            cfg: projectConfig?.signing?.checkCert,
          });
        } else if (jobType === 'iceCert') {
          placement = detectIceCertAnchor({
            textInfo,
            widthPt,
            heightPt,
            sigAspect: sigInfo.aspectRatio,
            ctx: rendered.ctx,
            scale: rendered.scale,
            cfg: projectConfig?.signing?.iceCert,
          });
        }
      } finally {
        releaseCanvas(rendered.canvas);
      }
    }

    const threshold = projectConfig?.signing?.alreadySignedWarningThreshold ?? 0.015;
    pages.push({
      pageNumber: p,
      widthPt,
      heightPt,
      annotationCount: textInfo.annotationCount,
      placement: {
        ...placement,
        likelyAlreadySigned: Boolean(placement.shouldSign && (placement.inkDensity || 0) >= threshold),
      },
    });
  }

  await pdfDoc.destroy();
  return { pageCount, dpi, pages };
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

  for (let p = 1; p <= pageCount; p++) {
    if (onProgress) onProgress({ page: p, total: pageCount });
    const rendered = await renderPageToCanvas(srcDoc, p, dpi);
    const { canvas, ctx, widthPt, heightPt, scale } = rendered;

    const pagePlan = placements.find((pl) => pl.pageNumber === p);
    if (pagePlan?.shouldSign) {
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
