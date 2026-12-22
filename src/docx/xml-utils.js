/**
 * Cross-run XML paragraph search & replacement helpers for OOXML (.docx).
 * Handles text split across multiple <w:r>/<w:t> runs (e.g. "interim ", "2", "7"),
 * preserving <w:rPr> formatting, namespaces, images, numbering, and headers.
 */

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/**
 * Return all direct or descendant <w:t> nodes inside a paragraph element.
 */
export function getParagraphTextNodes(pEl) {
  return Array.from(pEl.getElementsByTagNameNS(W_NS, 't'));
}

/**
 * Return full visible text of a paragraph element by concatenating all <w:t> nodes.
 */
export function getParagraphText(pEl) {
  return getParagraphTextNodes(pEl).map((t) => t.textContent || '').join('');
}

function ensurePreserveSpace(tEl) {
  const val = tEl.textContent || '';
  if (/^\s|\s$|\s{2,}/.test(val)) {
    tEl.setAttributeNS(XML_NS, 'xml:space', 'preserve');
  }
}

/**
 * Replace a character range [start, end) across <w:t> runs inside a paragraph.
 * Puts replacement text in the first affected <w:t> and clears spanned portions of the rest,
 * keeping existing run properties intact.
 */
export function replaceParagraphRange(pEl, start, end, replacement) {
  const tNodes = getParagraphTextNodes(pEl);
  let cursor = 0;
  let placed = false;

  for (const t of tNodes) {
    const text = t.textContent || '';
    const nodeStart = cursor;
    const nodeEnd = cursor + text.length;
    cursor = nodeEnd;

    if (nodeEnd <= start || nodeStart >= end) continue;

    const before = nodeStart < start ? text.slice(0, start - nodeStart) : '';
    const after = nodeEnd > end ? text.slice(end - nodeStart) : '';

    if (!placed) {
      t.textContent = before + replacement + after;
      ensurePreserveSpace(t);
      placed = true;
    } else {
      t.textContent = before + after;
      ensurePreserveSpace(t);
    }
  }
  return placed;
}

/**
 * Replace first match of a string or RegExp in a paragraph across runs.
 * Returns true if a replacement was made.
 */
export function replaceInParagraph(pEl, pattern, replacement) {
  const fullText = getParagraphText(pEl);
  if (typeof pattern === 'string') {
    const idx = fullText.indexOf(pattern);
    if (idx === -1) return false;
    return replaceParagraphRange(pEl, idx, idx + pattern.length, replacement);
  }
  const re = new RegExp(pattern.source, pattern.flags.replace('g', ''));
  const match = fullText.match(re);
  if (!match || match.index === undefined) return false;
  const newText =
    typeof replacement === 'function'
      ? replacement(...match)
      : match[0].replace(re, replacement);
  return replaceParagraphRange(pEl, match.index, match.index + match[0].length, newText);
}

/**
 * Set bold and underline flags on all <w:r> elements containing text inside a paragraph,
 * optionally starting at a given character offset (e.g. after "Re: ").
 */
export function setParagraphRunStyle(doc, pEl, { bold, underline, fromCharIndex = 0 }) {
  const tNodes = getParagraphTextNodes(pEl);
  let cursor = 0;
  for (const t of tNodes) {
    const len = (t.textContent || '').length;
    const nodeStart = cursor;
    const nodeEnd = cursor + len;
    cursor = nodeEnd;

    if (len === 0 || nodeEnd <= fromCharIndex) continue;
    const rEl = t.parentNode;
    if (!rEl || rEl.localName !== 'r') continue;

    let rPr = Array.from(rEl.childNodes).find((n) => n.localName === 'rPr');
    if (!rPr) {
      rPr = doc.createElementNS(W_NS, 'w:rPr');
      rEl.insertBefore(rPr, rEl.firstChild);
    }

    // Bold
    const existingB = Array.from(rPr.childNodes).filter((n) => n.localName === 'b' || n.localName === 'bCs');
    if (bold === true) {
      if (existingB.length === 0) {
        rPr.appendChild(doc.createElementNS(W_NS, 'w:b'));
      }
    } else if (bold === false) {
      for (const el of existingB) rPr.removeChild(el);
    }

    // Underline
    const existingU = Array.from(rPr.childNodes).filter((n) => n.localName === 'u');
    if (underline === true) {
      if (existingU.length === 0) {
        const u = doc.createElementNS(W_NS, 'w:u');
        u.setAttributeNS(W_NS, 'w:val', 'single');
        rPr.appendChild(u);
      } else {
        existingU[0].setAttributeNS(W_NS, 'w:val', 'single');
      }
    } else if (underline === false) {
      for (const el of existingU) rPr.removeChild(el);
    }
  }
}

/**
 * Find the first paragraph matching a predicate on its visible combined text.
 */
export function findParagraph(doc, predicate) {
  const body = doc.getElementsByTagNameNS(W_NS, 'body')[0];
  if (!body) return null;
  const paragraphs = Array.from(body.getElementsByTagNameNS(W_NS, 'p'));
  return paragraphs.find((p) => predicate(getParagraphText(p), p)) || null;
}
