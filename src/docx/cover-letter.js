/**
 * Two-stage Anderson Cover Letter generator (Stage 1 draft, Stage 2 final).
 * Edits the saved template .docx directly via JSZip + cross-run XML replacement.
 * Never rebuilds letters from scratch — preserves letterhead, images, numbering, and styles.
 */

import JSZip from 'jszip';
import { getHktDateParts, parseYyyymmdd, sanitizeFilename } from '../core/config.js';
import {
  W_NS,
  XML_NS,
  findParagraph,
  getParagraphText,
  getParagraphTextNodes,
  replaceInParagraph,
  replaceParagraphRange,
  setParagraphRunStyle,
} from './xml-utils.js';

function getDomParser() {
  if (typeof DOMParser !== 'undefined') return new DOMParser();
  throw new Error('DOMParser is not available in this environment.');
}

function getXmlSerializer() {
  if (typeof XMLSerializer !== 'undefined') return new XMLSerializer();
  throw new Error('XMLSerializer is not available in this environment.');
}

/**
 * Optional spacing normalization (only runs if projectConfig.coverLetter.fixTitleSpacing === true).
 */
export function normalizeTitleIfConfigured(title, projectConfig) {
  let result = String(title ?? '').trim();
  if (projectConfig?.coverLetter?.fixTitleSpacing) {
    result = result.replace(/\b(at|of|for|in|to|and)([A-Z]{2,})/g, '$1 $2');
  }
  return result;
}

/**
 * Build the Stage 1 draft .docx from the project template.
 * Returns { bytes: Uint8Array, filename: string, meta: { ourRef, dateDisplay, issueDate, reTitle, itemTitle } }.
 */
export async function createStage1Draft({
  templateBytes,
  title,
  issueDate = null,
  projectConfig,
}) {
  const hkt = getHktDateParts();
  const dateParts = issueDate ? parseYyyymmdd(issueDate) || hkt : hkt;
  const finalTitle = normalizeTitleIfConfigured(title, projectConfig);
  const cl = projectConfig.coverLetter;
  const refPlaceholder = cl.refPlaceholder || 'WC/CS24020/eh';
  const refPattern = new RegExp(cl.refPattern || '^WC(\\d*)/CS24020/eh$');

  const zip = await JSZip.loadAsync(templateBytes);
  const docXmlEntry = zip.file('word/document.xml');
  if (!docXmlEntry) throw new Error('Invalid template .docx: missing word/document.xml.');

  const xmlStr = await docXmlEntry.async('string');
  const parser = getDomParser();
  const doc = parser.parseFromString(xmlStr, 'application/xml');
  const parseError = doc.getElementsByTagName('parsererror')[0];
  if (parseError) throw new Error(`Template XML parse error: ${parseError.textContent}`);

  // 1. Reset Our Ref No. : to placeholder
  const refP = findParagraph(doc, (txt) => /our\s*ref\s*no\.?\s*:/i.test(txt));
  if (!refP) throw new Error('Could not locate "Our Ref No. :" paragraph in template.');
  const refFull = getParagraphText(refP);
  const refColonIdx = refFull.indexOf(':');
  const afterColon = refFull.slice(refColonIdx + 1);
  const valueOffset = afterColon.search(/\S/);
  if (valueOffset !== -1) {
    const start = refColonIdx + 1 + valueOffset;
    replaceParagraphRange(refP, start, refFull.length, refPlaceholder);
  } else if (!replaceInParagraph(refP, refPattern, refPlaceholder)) {
    replaceParagraphRange(refP, refColonIdx + 1, refFull.length, ` ${refPlaceholder}`);
  }

  // 2. Update Date : line to "D Month YYYY" (no leading zero)
  const dateP = findParagraph(doc, (txt) => /^\s*Date\s*:/i.test(txt));
  if (!dateP) throw new Error('Could not locate "Date :" paragraph in template.');
  const dateFull = getParagraphText(dateP);
  const dateColonIdx = dateFull.indexOf(':');
  replaceParagraphRange(dateP, dateColonIdx + 1, dateFull.length, dateParts.display);

  // 3. Update Re: line — keep "Re:" bold, title bold + underlined
  const reP = findParagraph(doc, (txt) => /^\s*Re\s*:/i.test(txt));
  if (!reP) throw new Error('Could not locate "Re:" paragraph in template.');
  const reFull = getParagraphText(reP);
  const reColonIdx = reFull.indexOf(':');
  const reTitleStart = reColonIdx + 1;
  // Preserve single space after "Re:" in its own formatting (bold, NOT underlined)
  const reTitleNodes = getParagraphTextNodes(reP);
  const afterRePrefix = reFull.slice(reTitleStart);
  const leadingSpaceMatch = afterRePrefix.match(/^(\s*)/);
  const leadingSpaces = leadingSpaceMatch ? leadingSpaceMatch[1] : ' ';
  const actualTitleStart = reTitleStart + leadingSpaces.length;

  // Find whether there is already a separate bold+underlined run after "Re: "
  if (actualTitleStart < reFull.length) {
    replaceParagraphRange(reP, actualTitleStart, reFull.length, finalTitle);
  } else {
    replaceParagraphRange(reP, reTitleStart, reFull.length, ` ${finalTitle}`);
  }
  // Ensure "Re:" stays bold (not underlined) and title is bold + underlined
  setParagraphRunStyle(doc, reP, {
    bold: cl.reTitleStyle?.bold !== false,
    underline: cl.reTitleStyle?.underline !== false,
    fromCharIndex: reTitleStart + (leadingSpaces.length || 1),
  });
  // Ensure if a trailing run had text merged into the space run, split cleanly
  void reTitleNodes;

  // 4. Normalize extra spacing in contract line (e.g. "Anderson Road Quarry  Site")
  if (Array.isArray(cl.normalizeSpacing)) {
    const body = doc.getElementsByTagNameNS(W_NS, 'body')[0];
    const allPs = Array.from(body.getElementsByTagNameNS(W_NS, 'p'));
    for (const rule of cl.normalizeSpacing) {
      const re = new RegExp(rule.pattern, 'g');
      for (const p of allPs) {
        replaceInParagraph(p, re, rule.replacement);
      }
    }
  }

  // 5. Update item "1)" paragraph (plain text: not bold, not underlined)
  const itemP = findItem1Paragraph(doc);
  if (!itemP) throw new Error('Could not locate item "1)" enclosure paragraph in template.');
  const itemFull = getParagraphText(itemP);
  replaceParagraphRange(itemP, 0, itemFull.length, finalTitle);
  setParagraphRunStyle(doc, itemP, {
    bold: Boolean(cl.itemTitleStyle?.bold),
    underline: Boolean(cl.itemTitleStyle?.underline),
    fromCharIndex: 0,
  });

  // Preserve leading/trailing whitespace safely
  for (const t of getParagraphTextNodes(itemP)) {
    if (/^\s|\s$/.test(t.textContent || '')) {
      t.setAttributeNS(XML_NS, 'xml:space', 'preserve');
    }
  }

  const outXml = getXmlSerializer().serializeToString(doc);
  zip.file('word/document.xml', outXml);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const baseName = sanitizeFilename(`${dateParts.yyyymmdd} ${finalTitle}`);
  const filename = `${baseName}.docx`;

  return {
    bytes,
    filename,
    meta: {
      ourRef: refPlaceholder,
      dateDisplay: dateParts.display,
      issueDate: dateParts.yyyymmdd,
      reTitle: finalTitle,
      itemTitle: finalTitle,
    },
  };
}

/**
 * Locate the numbered item "1)" paragraph right after the "enclose the following documents" line.
 * Falls back to searching for a paragraph with w:numPr.
 */
function findItem1Paragraph(doc) {
  const body = doc.getElementsByTagNameNS(W_NS, 'body')[0];
  if (!body) return null;
  const paragraphs = Array.from(body.getElementsByTagNameNS(W_NS, 'p'));

  // Strategy 1: paragraph with w:numPr after "enclose" line
  const encloseIdx = paragraphs.findIndex((p) => /enclose\s+the\s+following/i.test(getParagraphText(p)));
  if (encloseIdx !== -1) {
    for (let i = encloseIdx + 1; i < Math.min(encloseIdx + 6, paragraphs.length); i++) {
      const p = paragraphs[i];
      const hasNumPr = p.getElementsByTagNameNS(W_NS, 'numPr').length > 0;
      const txt = getParagraphText(p).trim();
      if (hasNumPr || (txt && !/^should you require/i.test(txt))) {
        return p;
      }
    }
  }

  // Strategy 2: any paragraph with w:numPr and non-empty text
  return paragraphs.find(
    (p) => p.getElementsByTagNameNS(W_NS, 'numPr').length > 0 && getParagraphText(p).trim().length > 0
  ) || null;
}

/**
 * Apply Stage 2 reference number to an existing Stage 1 draft .docx.
 * Changes ONLY the Our Ref value (placeholder -> final ref).
 */
export async function applyStage2Ref({
  draftBytes,
  refNumber,
  draftFilename,
  projectConfig,
}) {
  const cl = projectConfig.coverLetter;
  const cleanNum = String(refNumber ?? '').trim();
  if (!/^\d{4,6}$/.test(cleanNum)) {
    throw new Error(`Invalid reference number "${refNumber}". Expected 4–6 digits.`);
  }
  const finalRef = (cl.refFinalFormat || 'WC{number}/CS24020/eh').replace('{number}', cleanNum);

  const zip = await JSZip.loadAsync(draftBytes);
  const docXmlEntry = zip.file('word/document.xml');
  if (!docXmlEntry) throw new Error('Invalid draft .docx: missing word/document.xml.');

  const xmlStr = await docXmlEntry.async('string');
  const doc = getDomParser().parseFromString(xmlStr, 'application/xml');

  const refP = findParagraph(doc, (txt) => /our\s*ref\s*no\.?\s*:/i.test(txt));
  if (!refP) throw new Error('Could not locate "Our Ref No. :" paragraph in draft.');

  const replacedPlaceholder = replaceInParagraph(refP, cl.refPlaceholder, finalRef);
  if (!replacedPlaceholder) {
    // Fallback: replace by refPattern
    const pat = new RegExp((cl.refPattern || '^WC(\\d*)/CS24020/eh$').replace(/^\^|\$$/g, ''));
    if (!replaceInParagraph(refP, pat, finalRef)) {
      throw new Error(`Could not find placeholder "${cl.refPlaceholder}" in draft.`);
    }
  }

  const outXml = getXmlSerializer().serializeToString(doc);
  zip.file('word/document.xml', outXml);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  return {
    bytes,
    filename: draftFilename,
    meta: {
      ourRef: finalRef,
      refNumber: cleanNum,
    },
  };
}

/**
 * Extract key metadata fields from any cover letter .docx for checklist & quality checks.
 */
export async function inspectCoverLetterDocx(docxBytes) {
  const zip = await JSZip.loadAsync(docxBytes);
  const xmlStr = await zip.file('word/document.xml').async('string');
  const doc = getDomParser().parseFromString(xmlStr, 'application/xml');

  const refP = findParagraph(doc, (txt) => /our\s*ref\s*no\.?\s*:/i.test(txt));
  const dateP = findParagraph(doc, (txt) => /^\s*Date\s*:/i.test(txt));
  const reP = findParagraph(doc, (txt) => /^\s*Re\s*:/i.test(txt));
  const itemP = findItem1Paragraph(doc);

  const afterColon = (p) => {
    if (!p) return '';
    const t = getParagraphText(p);
    const i = t.indexOf(':');
    return i >= 0 ? t.slice(i + 1).trim() : t.trim();
  };

  return {
    ourRef: afterColon(refP),
    date: afterColon(dateP),
    reTitle: afterColon(reP),
    itemTitle: itemP ? getParagraphText(itemP).trim() : '',
    mediaFiles: Object.keys(zip.files).filter((n) => n.startsWith('word/media/')),
  };
}
