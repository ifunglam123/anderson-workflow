/**
 * Automated pre-save quality checks per Section 5.9 of the specification.
 */

import { PDFDocument } from 'pdf-lib';

/**
 * Verify a signed/flattened PDF output against the input dimensions and page count.
 */
export async function checkSignedPdf({
  inputFilename,
  outputFilename,
  expectedPages,
  outputBytes,
}) {
  const checks = [];
  checks.push({
    label: 'Original filename preserved',
    ok: outputFilename === inputFilename,
    detail: outputFilename,
  });

  const outDoc = await PDFDocument.load(outputBytes);
  const outCount = outDoc.getPageCount();
  checks.push({
    label: 'Page count matches input',
    ok: outCount === expectedPages.length,
    detail: `${outCount} / ${expectedPages.length} pages`,
  });

  let sizesMatch = true;
  let annotCount = 0;
  for (let i = 0; i < Math.min(outCount, expectedPages.length); i++) {
    const p = outDoc.getPage(i);
    const { width, height } = p.getSize();
    const exp = expectedPages[i];
    if (Math.abs(width - exp.widthPt) > 1.5 || Math.abs(height - exp.heightPt) > 1.5) {
      sizesMatch = false;
    }
    const annots = p.node.Annots();
    if (annots) annotCount += annots.size();
  }

  checks.push({
    label: 'Physical page sizes preserved',
    ok: sizesMatch,
    detail: sizesMatch ? 'All pages within 1.5 pt' : 'Dimension mismatch detected',
  });
  checks.push({
    label: 'Flattened (no annotations remaining)',
    ok: annotCount === 0,
    detail: annotCount === 0 ? 'Image-only, 0 annotations' : `${annotCount} annotations left`,
  });

  return {
    passed: checks.every((c) => c.ok),
    checks,
  };
}

/**
 * Verify a Stage 1 or Stage 2 cover letter .docx output.
 */
export function checkCoverLetter({ stage, filename, inspected, expectedRef }) {
  const checks = [];
  checks.push({
    label: 'Filename format YYYYMMDD <Title>.docx',
    ok: /^\d{8}\s+.+\.docx$/i.test(filename),
    detail: filename,
  });
  checks.push({
    label: stage === 1 ? 'Our Ref reset to placeholder' : 'Our Ref updated to final number',
    ok: inspected.ourRef === expectedRef,
    detail: inspected.ourRef,
  });
  checks.push({
    label: 'Re: title matches item 1)',
    ok: Boolean(inspected.reTitle) && inspected.reTitle === inspected.itemTitle,
    detail: inspected.reTitle ? 'Matched' : 'Empty title',
  });
  checks.push({
    label: 'Embedded letterhead/signature media preserved',
    ok: inspected.mediaFiles.length > 0,
    detail: `${inspected.mediaFiles.length} image(s)`,
  });
  return {
    passed: checks.every((c) => c.ok),
    checks,
  };
}
