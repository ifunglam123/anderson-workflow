/**
 * Rule-based input classification engine replicating Anderson Manager behavior.
 * Zero AI calls. Handles text lines, mixed inputs, PDF text layers, and OCR fallback.
 */

import { getHktDateParts, parseYyyymmdd, sanitizeFilename } from '../core/config.js';

/**
 * Expand a reference number expression like "15645", "15645-15646", or "15645, 15647-15649"
 * into an ordered array of numeric strings.
 * Returns { ok: boolean, numbers: string[], error?: string }.
 */
export function expandRefNumbers(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, numbers: [], error: 'No reference number entered.' };
  if (!/^\d{4,6}(?:\s*[-,]\s*\d{4,6})*$/.test(raw)) {
    return { ok: false, numbers: [], error: `Invalid reference format: "${raw}".` };
  }

  const numbers = [];
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (part.includes('-')) {
      const bounds = part.split('-').map((b) => b.trim());
      if (bounds.length !== 2) {
        return { ok: false, numbers: [], error: `Invalid range: "${part}".` };
      }
      const start = Number(bounds[0]);
      const end = Number(bounds[1]);
      if (end < start) {
        return { ok: false, numbers: [], error: `Descending range is not allowed: "${part}".` };
      }
      if (end - start > 100) {
        return { ok: false, numbers: [], error: `Range too large (${end - start + 1} numbers): "${part}".` };
      }
      for (let n = start; n <= end; n++) {
        numbers.push(String(n));
      }
    } else {
      numbers.push(part);
    }
  }
  return { ok: true, numbers };
}

/**
 * Classify a single pasted text line.
 * Supports:
 *  - Stage 2 ref number or range: "15645", "15645-15646", "15647, 15648"
 *  - Combined Stage 1 + Stage 2 (Q6): "20261217 Updated Piazza Details | 15645"
 *    or "20261217 Updated Piazza Details (WC15645/CS24020/eh)"
 *  - Stage 1 dated title: "20261217 Updated Piazza Details"
 *  - Stage 1 undated title: "Method statement for Installation of Internal Glazing"
 */
export function classifyTextLine(line, projectConfig = null, now = new Date()) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return null;

  const hkt = getHktDateParts(now);
  const allowCombined = projectConfig?.coverLetter?.allowCombinedTitleAndRef !== false;

  // 1. Bare reference number / range -> Stage 2
  const refRe = new RegExp(projectConfig?.classification?.stage2RefRegex || '^\\d{4,6}(?:\\s*[-,]\\s*\\d{4,6})*$');
  if (refRe.test(trimmed)) {
    const expanded = expandRefNumbers(trimmed);
    if (expanded.ok) {
      return {
        source: 'text',
        rawInput: trimmed,
        detectedType: 'coverLetterStage2',
        refInput: trimmed,
        refNumbers: expanded.numbers,
        reason: `Matches reference number${expanded.numbers.length > 1 ? ` range (${expanded.numbers.length} numbers)` : ''}`,
      };
    }
    return {
      source: 'text',
      rawInput: trimmed,
      detectedType: 'unsure',
      reason: expanded.error,
    };
  }

  // 2. Combined title + reference number (Q6 convenience)
  if (allowCombined) {
    // Pattern A: "title | 15645" or "title | WC15645/CS24020/eh"
    const pipeMatch = trimmed.match(/^(.+?)\s*\|\s*(?:WC)?(\d{4,6})(?:\/CS\d+\/\w+)?$/i);
    if (pipeMatch) {
      const parsed = extractDateAndTitle(pipeMatch[1].trim(), hkt);
      if (parsed.title) {
        return {
          source: 'text',
          rawInput: trimmed,
          detectedType: 'coverLetterCombined',
          issueDate: parsed.issueDate,
          issueDateDisplay: parsed.issueDateDisplay,
          title: parsed.title,
          refNumber: pipeMatch[2],
          outputFilename: `${sanitizeFilename(`${parsed.issueDate} ${parsed.title}`)}.docx`,
          reason: `Combined title + reference #${pipeMatch[2]} (runs Stage 1 → Stage 2)`,
        };
      }
    }
  }

  // 3. Dated Stage 1 title: "YYYYMMDD Title"
  const datedMatch = trimmed.match(/^(\d{8})\s+(\S.*)$/);
  if (datedMatch) {
    const dateParts = parseYyyymmdd(datedMatch[1]);
    if (dateParts) {
      const title = datedMatch[2].trim();
      return {
        source: 'text',
        rawInput: trimmed,
        detectedType: 'coverLetterStage1',
        issueDate: dateParts.yyyymmdd,
        issueDateDisplay: dateParts.display,
        title,
        outputFilename: `${sanitizeFilename(`${dateParts.yyyymmdd} ${title}`)}.docx`,
        reason: `Dated submission title (${dateParts.display})`,
      };
    }
    return {
      source: 'text',
      rawInput: trimmed,
      detectedType: 'unsure',
      reason: `Date prefix "${datedMatch[1]}" is not a valid calendar date.`,
    };
  }

  // 4. Undated short numeric/ambiguous string -> Unsure (never guess)
  if (/^\d[\d\s\-_,/]*$/.test(trimmed)) {
    return {
      source: 'text',
      rawInput: trimmed,
      detectedType: 'unsure',
      reason: 'Numeric input did not match reference number pattern (4–6 digits).',
    };
  }

  // 5. Undated submission title (today's date HKT)
  if (trimmed.length >= 6 && /[a-zA-Z]/.test(trimmed)) {
    return {
      source: 'text',
      rawInput: trimmed,
      detectedType: 'coverLetterStage1',
      issueDate: hkt.yyyymmdd,
      issueDateDisplay: hkt.display,
      title: trimmed,
      outputFilename: `${sanitizeFilename(`${hkt.yyyymmdd} ${trimmed}`)}.docx`,
      reason: `Submission title without date (uses today HKT: ${hkt.display})`,
    };
  }

  return {
    source: 'text',
    rawInput: trimmed,
    detectedType: 'unsure',
    reason: 'Too short or ambiguous to classify automatically.',
  };
}

function extractDateAndTitle(text, hkt) {
  const m = text.match(/^(\d{8})\s+(\S.*)$/);
  if (m) {
    const dp = parseYyyymmdd(m[1]);
    if (dp) return { issueDate: dp.yyyymmdd, issueDateDisplay: dp.display, title: m[2].trim() };
  }
  return { issueDate: hkt.yyyymmdd, issueDateDisplay: hkt.display, title: text.trim() };
}

/**
 * Split multi-line pasted text into classified items.
 */
export function classifyTextBatch(text, projectConfig = null, now = new Date()) {
  const lines = String(text ?? '').split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const classified = classifyTextLine(line, projectConfig, now);
    if (classified) items.push(classified);
  }
  return items;
}

/**
 * Classify a PDF purely from extracted text (+ page metadata).
 * Case-insensitive keyword matching per Section 5.2.
 * Returns { detectedType, reason, usedOcr }.
 */
export function classifyPdfFromText(text, pageCount = 1, firstPageSizePt = null) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  const lower = normalized.toLowerCase();

  if (!normalized || normalized.length < 15) {
    return {
      detectedType: 'unsure',
      reason: 'No readable text detected (even after OCR). Please choose type manually.',
    };
  }

  const matches = [];

  // ICE certificate
  if (lower.includes('independent check of construction temporary works')) {
    matches.push({
      type: 'iceCert',
      reason: 'Contains "Independent Check of Construction Temporary Works"',
    });
  }

  // Appendix 9A Check Certificate
  if (
    lower.includes('appendix 9a') ||
    lower.includes("design checker's certification") ||
    lower.includes('design checker’s certification') ||
    lower.includes('design checker certification')
  ) {
    matches.push({
      type: 'checkCert',
      reason: 'Contains "Appendix 9A" / "Design Checker\'s certification"',
    });
  }

  // Design drawing
  if (
    lower.includes('structural design checker') ||
    (lower.includes('cheung yiu sun') && lower.includes('rse 38/06'))
  ) {
    matches.push({
      type: 'designDrawing',
      reason: 'Contains "STRUCTURAL DESIGN CHECKER" title block',
    });
  }

  // Cover letter PDF (output, not an input)
  const isSingleA4 =
    pageCount === 1 &&
    firstPageSizePt &&
    Math.min(firstPageSizePt.width, firstPageSizePt.height) > 550 &&
    Math.min(firstPageSizePt.width, firstPageSizePt.height) < 630 &&
    Math.max(firstPageSizePt.width, firstPageSizePt.height) > 800 &&
    Math.max(firstPageSizePt.width, firstPageSizePt.height) < 880;

  if (
    matches.length === 0 &&
    lower.includes('our ref no') &&
    lower.includes('wilson & associates') &&
    (isSingleA4 || pageCount === 1)
  ) {
    return {
      detectedType: 'notInputCoverLetter',
      reason: 'Looks like a finished cover letter PDF ("Our Ref No." + "Wilson & Associates").',
    };
  }

  if (matches.length === 1) {
    return {
      detectedType: matches[0].type,
      reason: matches[0].reason,
    };
  }

  if (matches.length > 1) {
    return {
      detectedType: 'unsure',
      reason: `Matched multiple types (${matches.map((m) => m.type).join(', ')}). Please pick the correct type.`,
    };
  }

  return {
    detectedType: 'unsure',
    reason: 'No known Anderson document keywords found. Please pick the type manually.',
  };
}
