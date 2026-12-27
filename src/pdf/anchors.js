/**
 * Dynamic signature anchor detection for Anderson PDF workflows:
 *  - designDrawing: checker title, nearby engineer and measured line
 *  - checkCert: Appendix 9A Section 4 "Signed for :" underline + "Wilson & Associates Ltd." midpoint
 *  - iceCert: Part 2 second "Signed:" underline + "Cheung Yiu Sun" midpoint
 * Also detects likely already-signed boxes via dark pixel density (Q5).
 */

/**
 * Scan a canvas region for horizontal dark line segments (signature underlines).
 * Returns array of { x0, x1, y, length } in canvas pixels, sorted top-to-bottom.
 */
export function findHorizontalLines(ctx, region, darkThreshold = 150, minLengthPx = 40) {
  const xStart = Math.max(0, Math.floor(region.x0));
  const yStart = Math.max(0, Math.floor(region.y0));
  const xEnd = Math.min(ctx.canvas.width, Math.ceil(region.x1));
  const yEnd = Math.min(ctx.canvas.height, Math.ceil(region.y1));
  const w = xEnd - xStart;
  const h = yEnd - yStart;
  if (w <= 0 || h <= 0) return [];

  const data = ctx.getImageData(xStart, yStart, w, h).data;
  const rawRuns = [];

  for (let row = 0; row < h; row++) {
    let runStart = -1;
    let gap = 0;
    for (let col = 0; col < w; col++) {
      const idx = (row * w + col) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      if (lum < darkThreshold) {
        if (runStart === -1) runStart = col;
        gap = 0;
      } else if (runStart !== -1) {
        gap++;
        if (gap > 2) {
          const endCol = col - gap;
          if (endCol - runStart + 1 >= minLengthPx) {
            rawRuns.push({
              x0: xStart + runStart,
              x1: xStart + endCol,
              y: yStart + row,
              length: endCol - runStart + 1,
            });
          }
          runStart = -1;
          gap = 0;
        }
      }
    }
    if (runStart !== -1) {
      const endCol = w - 1 - gap;
      if (endCol - runStart + 1 >= minLengthPx) {
        rawRuns.push({
          x0: xStart + runStart,
          x1: xStart + endCol,
          y: yStart + row,
          length: endCol - runStart + 1,
        });
      }
    }
  }

  // Merge adjacent rows that belong to the same thick horizontal rule
  const merged = [];
  for (const run of rawRuns) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      run.y - prev.yEnd <= 3 &&
      Math.abs(run.x0 - prev.x0) < 15 &&
      Math.abs(run.x1 - prev.x1) < 15
    ) {
      prev.x0 = Math.min(prev.x0, run.x0);
      prev.x1 = Math.max(prev.x1, run.x1);
      prev.yEnd = run.y;
      prev.y = (prev.yStart + prev.yEnd) / 2;
      prev.length = prev.x1 - prev.x0;
    } else {
      merged.push({ ...run, yStart: run.y, yEnd: run.y });
    }
  }
  return merged;
}

/**
 * Measure dark-pixel ratio in a candidate signature box (in PDF points).
 * Used to warn when a PDF looks already signed (Q5).
 */
export function measureInkDensity(ctx, scale, boxPt, darkThreshold = 175) {
  const x = Math.max(0, Math.floor(boxPt.xPt * scale));
  const y = Math.max(0, Math.floor(boxPt.yPt * scale));
  const w = Math.max(1, Math.min(ctx.canvas.width - x, Math.ceil(boxPt.widthPt * scale)));
  const h = Math.max(1, Math.min(ctx.canvas.height - y, Math.ceil(boxPt.heightPt * scale)));
  if (w <= 2 || h <= 2) return 0;

  const data = ctx.getImageData(x, y, w, h).data;
  let dark = 0;
  const total = w * h;
  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (lum < darkThreshold) dark++;
  }
  return dark / total;
}

/**
 * Group nearby text items into approximate horizontal lines (top-to-bottom).
 */
function groupTextLines(items, yTolPt = 5) {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const item of sorted) {
    const match = lines.find((l) => Math.abs(l.baselineY - item.baselineY) <= yTolPt);
    if (match) {
      match.items.push(item);
      match.x = Math.min(match.x, item.x);
      match.x1 = Math.max(match.x1, item.x1);
      match.y = Math.min(match.y, item.y);
      match.y1 = Math.max(match.y1, item.y1);
    } else {
      lines.push({
        baselineY: item.baselineY,
        x: item.x,
        x1: item.x1,
        y: item.y,
        y1: item.y1,
        items: [item],
      });
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
  }
  return lines;
}

/**
 * Locate the exact horizontal span (x, x1, y, y1) of a phrase inside a line's items.
 */
function findPhraseBoundsOnLine(line, phraseRegex) {
  // Check single item first
  for (const item of line.items) {
    const m = item.str.match(phraseRegex);
    if (m && m.index !== undefined) {
      const charW = item.width / Math.max(1, item.str.length);
      return {
        x: item.x + m.index * charW,
        x1: item.x + (m.index + m[0].length) * charW,
        y: item.y,
        y1: item.y1,
        baselineY: item.baselineY,
      };
    }
  }
  // Check full joined line text
  const joined = line.items.map(i => i.str).join(' ');
  const m = joined.match(phraseRegex);
  if (m && m.index !== undefined) {
    // Interpolate only within the matching items, preserving column gaps.
    let offset = 0;
    const hits = [];
    for (const item of line.items) {
      const start = Math.max(0, m.index - offset);
      const end = Math.min(item.str.length, m.index + m[0].length - offset);
      const unit = (item.x1 - item.x) / item.str.length;
      if (end > start) hits.push([item.x + start * unit, item.x + end * unit]);
      offset += item.str.length + 1;
    }
    if (!hits.length) return null;
    return {
      x: hits[0][0],
      x1: hits.at(-1)[1],
      y: line.y,
      y1: line.y1,
      baselineY: line.baselineY,
    };
  }
  return null;
}

function review(reason, suggestion = {}) {
  return { ...suggestion, shouldSign: false, needsManualCheck: true, confidence: 'low', reason };
}

// Find rules in document coordinates. Restrict the scan to the local block so
// adjacent columns and page borders cannot compete with the signing line.
function nearbyRules(ctx, scale, center, top, bottom, radius, minLength) {
  if (!ctx || !scale || bottom <= top) return [];
  const runs = findHorizontalLines(ctx, {
    x0: (center - radius) * scale, x1: (center + radius) * scale,
    y0: top * scale, y1: bottom * scale,
  }, 175, minLength * scale);
  return dedupeHorizontalLines(runs.filter(run =>
    run.x0 <= center * scale && run.x1 >= center * scale &&
    run.length < (radius * 2 - 3) * scale &&
    run.yEnd - run.yStart <= 4 * scale
  ), 3 * scale).map(run => ({
    left: run.x0 / scale, right: run.x1 / scale, y: run.y / scale,
    length: run.length / scale,
  }));
}

function linePlacement({ rule, center, width, gap, sigAspect, widthPt, heightPt, ctx, scale, reason }) {
  const box = {
    xPt: center - width / 2, yPt: rule.y - gap - width * sigAspect,
    widthPt: width, heightPt: width * sigAspect, lineYPt: rule.y,
  };
  if (box.xPt < Math.max(0, rule.left) || box.xPt + width > Math.min(widthPt, rule.right)
      || box.yPt < 0 || rule.y > heightPt) {
    return review('The signature would extend beyond the detected field. Adjust its position.');
  }
  return {
    ...box, shouldSign: true, confidence: 'high', reason,
    inkDensity: measureInkDensity(ctx, scale, box),
  };
}

export function detectDesignDrawingAnchor({ textInfo, widthPt, heightPt, sigAspect, ctx, scale, cfg }) {
  const lines = groupTextLines(textInfo.items, 4);
  const title = /structural\s*design\s*checker/i;
  const headings = lines.map(line => findPhraseBoundsOnLine(line, title)).filter(Boolean);
  const names = lines.map(line => findPhraseBoundsOnLine(line, /cheung\s*yiu\s*sun/i)).filter(Boolean);
  const matches = [];
  for (const heading of headings) {
    const cx = (heading.x + heading.x1) / 2;
    const unit = Math.max(0.4, Math.min(2, (heading.x1 - heading.x) / 155));
    const name = names.find(n => n.y > heading.y && n.y < heading.y + 145 * unit &&
      Math.abs((n.x + n.x1) / 2 - cx) < 92 * unit);
    const rules = nearbyRules(ctx, scale, cx, heading.y1 + 1,
      name?.y ?? heading.y1 + 95 * unit, 190 * unit, 65 * unit);
    for (const rule of rules) {
      const mid = (rule.left + rule.right) / 2;
      if (Math.abs(mid - cx) > rule.length * 0.42 || rule.length > 275 * unit) continue;
      const width = Math.min((cfg?.standardPlacement?.widthPt ?? 86) * unit, rule.length * 0.56);
      if (rule.y - heading.y1 < width * sigAspect + 1) continue;
      const named = name && name.x >= rule.left - 5 && name.x1 <= rule.right + 5;
      const score = Math.abs(mid - cx) / rule.length + Math.abs(rule.length / unit - 156) / 320
        + (named ? (name.y - rule.y) / (80 * unit) : 0.6);
      matches.push({ rule, width, named, score });
    }
  }
  matches.sort((a, b) => a.score - b.score);
  const best = matches[0];
  if (!best) return review('No clear signing line near the structural design checker. Select the field manually.');
  const { rule, width } = best;
  const result = linePlacement({
    rule, width, center: rule.left + (rule.length - width) * 0.25 + width / 2,
    gap: 2, sigAspect, widthPt, heightPt, ctx, scale,
    reason: 'Located the checker title and signature line' + (best.named ? ' above the engineer’s name.' : '.'),
  });
  if (matches[1] && matches[1].score - best.score < 0.2) {
    return review('Multiple checker lines match. Confirm the intended field.', result);
  }
  if (result.shouldSign && (!best.named || headings.length > 1)) result.confidence = 'medium';
  return result;
}

export function detectCheckCertAnchor({ textInfo, widthPt, heightPt, sigAspect, ctx, scale, cfg }) {
  const lines = groupTextLines(textInfo.items, 4);
  const header = lines.find(line => /design\s*checker|i\/we certify/i.test(line.text));
  const firms = lines.filter(line => !header || line.y > header.y)
    .map(line => findPhraseBoundsOnLine(line, /wilson\s*&?\s*associates\s*(?:ltd\.?|limited)?/i))
    .filter(Boolean);
  const candidates = [];
  for (const firm of firms) {
    const center = (firm.x + firm.x1) / 2;
    const label = lines.filter(line => line.y < firm.y && firm.y - line.y < 95)
      .map(line => findPhraseBoundsOnLine(line, /signed\s*for\s*:?/i))
      .filter(label => label && label.x < center && center - label.x < 285).at(-1);
    const rules = nearbyRules(ctx, scale, center, label ? label.y - 5 : firm.y - 50,
      firm.y, 210, 65);
    for (const rule of rules) {
      if (label && (rule.left < label.x1 - 12 || Math.abs(rule.y - label.baselineY) > 12)) continue;
      if (!label && firm.y - rule.y > 32) continue;
      candidates.push({ rule, center, label });
    }
  }
  const labeled = candidates.filter(c => c.label);
  const viable = labeled.length ? labeled : candidates;
  if (viable.length !== 1) return review('Check the Signed for line above Wilson & Associates. No unique field was found.');
  const { rule, center, label } = viable[0];
  const result = linePlacement({
    rule, center, width: Math.min(100, rule.length * (cfg?.widthRatioOfLine ?? 0.3125)),
    gap: cfg?.gapAboveLinePt ?? 2, sigAspect, ctx, scale, widthPt, heightPt,
    reason: 'Located the certification line above Wilson & Associates.',
  });
  if ((!label || !header) && result.shouldSign) result.confidence = 'medium';
  return result;
}

/**
 * Deduplicate horizontal line runs within `yTolPx` vertically, keeping the longest run per cluster.
 * Fixes 0.7 pt duplicate strokes (e.g. below the contractor's Name: line on ICE certificates).
 */
export function dedupeHorizontalLines(lines, yTolPx) {
  if (!lines || lines.length === 0) return [];
  const sorted = [...lines].sort((a, b) => a.y - b.y || b.length - a.length);
  const clusters = [];
  for (const line of sorted) {
    const existing = clusters.find((c) => Math.abs(c.refY - line.y) <= yTolPx);
    if (existing) {
      if (line.length > existing.best.length) {
        existing.best = line;
      }
      existing.refY = (existing.refY * existing.count + line.y) / (existing.count + 1);
      existing.count++;
    } else {
      clusters.push({ refY: line.y, count: 1, best: line });
    }
  }
  return clusters.map((c) => c.best).sort((a, b) => a.y - b.y);
}

/**
 * Strip leading/trailing underscores and whitespace from a text item and return letter-only bounds.
 */
function stripItemLetterBounds(item) {
  const raw = item.str || '';
  const leadLen = raw.search(/[^\s\u00a0_]/);
  if (leadLen === -1) return null;
  const trailMatch = raw.match(/[\s\u00a0_]*$/);
  const trailLen = trailMatch ? trailMatch[0].length : 0;
  const clean = raw.slice(leadLen, raw.length - trailLen);
  if (!clean) return null;
  const charW = (item.width ?? (item.x1 - item.x)) / Math.max(1, raw.length);
  return {
    text: clean,
    x: item.x + leadLen * charW,
    x1: item.x1 - trailLen * charW,
    y: item.y,
    y1: item.y1,
  };
}

/**
 * Extract letter-only bounds for "Cheung Yiu Sun" word-by-word from a line's items.
 * Handles split items like "_______Cheung", "Yiu", "Sun_______".
 */
function findCheungYiuSunBounds(items, maxRightPt) {
  const wordParts = [];
  for (const item of items) {
    if (item.x >= maxRightPt) continue;
    const stripped = stripItemLetterBounds(item);
    if (!stripped) continue;

    // Combined phrase inside a single item (possibly surrounded by underscores)
    const fullMatch = stripped.text.match(/cheung[\s\u00a0_]*yiu[\s\u00a0_]*sun/i);
    if (fullMatch && fullMatch.index !== undefined) {
      const charW = (stripped.x1 - stripped.x) / Math.max(1, stripped.text.length);
      wordParts.push({
        word: 'cheung yiu sun',
        x: stripped.x + fullMatch.index * charW,
        x1: stripped.x + (fullMatch.index + fullMatch[0].length) * charW,
        y: stripped.y,
        y1: stripped.y1,
      });
      continue;
    }

    // Individual word items (e.g. "_______Cheung", "Yiu", "Sun_______")
    const tokenRegex = /[A-Za-z]+/g;
    let m;
    while ((m = tokenRegex.exec(stripped.text)) !== null) {
      const tok = m[0].toLowerCase();
      if (tok === 'cheung' || tok === 'yiu' || tok === 'sun') {
        const charW = (stripped.x1 - stripped.x) / Math.max(1, stripped.text.length);
        wordParts.push({
          word: tok,
          x: stripped.x + m.index * charW,
          x1: stripped.x + (m.index + m[0].length) * charW,
          y: stripped.y,
          y1: stripped.y1,
        });
      }
    }
  }

  const words = wordParts.map(p => p.word).join(' ');
  if (words !== 'cheung yiu sun') return null;

  return {
    x: Math.min(...wordParts.map((p) => p.x)),
    x1: Math.max(...wordParts.map((p) => p.x1)),
    y: Math.min(...wordParts.map((p) => p.y)),
    y1: Math.max(...wordParts.map((p) => p.y1)),
  };
}

/**
 * Detect the Independent Checking Engineer signature placement on an ICE Certificate (Page 1).
 *
 * Rules (v6):
 *  - Identify the engineer's Signed: line by the "Wilson & Associates" text directly below it.
 *  - Read "Cheung Yiu Sun" word-by-word on the Name: line directly below that Signed: line,
 *    stripping leading/trailing underscores & whitespace for letter-only bounds.
 *  - Scan the engineer Signed: row and merge duplicate strokes within 6 pt.
 *  - Center horizontally on "Cheung Yiu Sun" letters if inside the underline span;
 *    otherwise center on (left + right) / 2 of the engineer's Signed: underline.
 *  - Place bottom ~2.6 pt (11 px @ 300 DPI) above the Signed: underline;
 *    width ~66 pt (275 px @ 300 DPI) or ~88% of name width.
 *  - Safety check: if signature center is past the right end of the Signed: underline
 *    or overlaps "Date:", DO NOT auto-place — return { shouldSign: false, needsManualCheck: true }.
 */
export function detectIceCertAnchor({ textInfo, widthPt, heightPt, sigAspect, ctx, scale, cfg }) {
  const lines = groupTextLines(textInfo.items, 6);

  // 1. Identify the engineer's Signed: line by the "Wilson & Associates" text directly below it
  const wilsonLines = lines.filter((l) => /wilson\s*&?\s*associates/i.test(l.text));
  const wilsonLine = wilsonLines.length > 0 ? wilsonLines[wilsonLines.length - 1] : null;

  let targetSignedLine = null;
  if (wilsonLine) {
    // Nearest Signed: line above Wilson & Associates
    const candidates = lines.filter((l) => l.y < wilsonLine.y && /signed\s*:/i.test(l.text));
    if (candidates.length > 0) {
      targetSignedLine = candidates[candidates.length - 1];
    }
  }
  if (!targetSignedLine) {
    // Fallback only if "Wilson & Associates" is absent from text layer
    const signedLines = lines.filter((l) => /signed\s*:/i.test(l.text));
    targetSignedLine = signedLines.length >= 2 ? signedLines[1] : signedLines[0] || null;
  }

  const dateLabelBounds = targetSignedLine
    ? findPhraseBoundsOnLine(targetSignedLine, /date\s*:/i)
    : null;

  // 2. Read "Cheung Yiu Sun" word-by-word on the Name: line directly below that Signed: line
  const maxRightPt = dateLabelBounds ? dateLabelBounds.x : widthPt;
  let cheungBounds = null;

  if (targetSignedLine) {
    const belowLines = lines.filter((l) => {
      if (l.y <= targetSignedLine.y) return false;
      if (wilsonLine && l.y >= wilsonLine.y) return false;
      return l.y - targetSignedLine.y <= 70;
    });
    // Prefer a Name: line directly below Signed:
    const nameLine = belowLines.find((l) => /name\s*:/i.test(l.text));
    if (nameLine) {
      cheungBounds = findCheungYiuSunBounds(nameLine.items, maxRightPt);
    }
    if (!cheungBounds) {
      for (const l of belowLines) {
        cheungBounds = findCheungYiuSunBounds(l.items, maxRightPt);
        if (cheungBounds) break;
      }
    }
  }

  if (!cheungBounds) {
    // Only use text between the selected row and the matching company.
    const fallbackItems = textInfo.items.filter((it) => {
      if (targetSignedLine && it.y <= targetSignedLine.y) return false;
      if (wilsonLine && it.y >= wilsonLine.y) return false;
      return it.x < maxRightPt;
    });
    cheungBounds = findCheungYiuSunBounds(fallbackItems, maxRightPt);
  }

  // Follow shifted Signed: rows while preserving the engineer and Date: checks.
  if (wilsonLines.length > 1 && !cheungBounds) return review('Several company labels match. Check the engineer field.');
  if (!cheungBounds && (!wilsonLine || !targetSignedLine ||
      wilsonLine.y - targetSignedLine.y > 120)) {
    return review('Engineer identity is unclear. Check the Signed: field manually.');
  }
  let sigUnderline = null;
  if (ctx && scale > 0 && targetSignedLine) {
    if ((targetSignedLine.text.match(/signed\s*:/gi) || []).length > 1) {
      return review('Two signing columns share this row. Confirm the engineer field.');
    }
    const signed = findPhraseBoundsOnLine(targetSignedLine, /signed\s*:/i);
    const centerY = targetSignedLine.baselineY + 1;
    const localCenter = cheungBounds && (cheungBounds.x + cheungBounds.x1) / 2;
    const standardColumn = centerY >= 0.55 * heightPt && centerY <= 0.84 * heightPt &&
      signed.x < 0.22 * widthPt && (!localCenter || localCenter < 0.45 * widthPt);
    const useClassicScan = standardColumn && (!dateLabelBounds || dateLabelBounds.x >= 0.45 * widthPt);
    const region = useClassicScan ? {
      x0: 0.06 * widthPt * scale, x1: 0.45 * widthPt * scale,
      y0: 0.55 * heightPt * scale, y1: 0.84 * heightPt * scale,
    } : {
      x0: Math.max(0, signed.x1 - 5) * scale,
      x1: Math.min(widthPt, signed.x1 + 0.4 * widthPt) * scale,
      y0: (centerY - 10) * scale,
      y1: (centerY + 10) * scale,
    };
    const rules = findHorizontalLines(ctx, region, 165, 0.16 * widthPt * scale)
      .filter(rule => Math.abs(rule.y / scale - centerY) <= 10 &&
        rule.length <= 0.36 * widthPt * scale &&
        rule.x0 <= (signed.x1 + 45) * scale &&
        (!dateLabelBounds || rule.x0 < dateLabelBounds.x * scale));
    const near = dedupeHorizontalLines(rules, 6 * scale);
    if (near.length > 1) return review('Multiple lines beside Signed: need manual review.');
    sigUnderline = near[0];
  }

  // Require at least one concrete anchor (name bounds or scanned underline)
  if (!cheungBounds && !sigUnderline) {
    return {
      shouldSign: false,
      needsManualCheck: true,
      xPt: widthPt * 0.25,
      yPt: heightPt * 0.72,
      widthPt: ((cfg?.widthPxAt300 ?? 275) / 300) * 72,
      heightPt: (((cfg?.widthPxAt300 ?? 275) / 300) * 72) * sigAspect,
      confidence: 'low',
      inkDensity: 0,
      reason: 'Could not detect engineer Signed: underline or "Cheung Yiu Sun" — please place manually in Preview / Adjust.',
    };
  }

  const ulLeftPt = sigUnderline ? sigUnderline.x0 / scale : null;
  const ulRightPt = sigUnderline ? sigUnderline.x1 / scale : null;

  // 4. Center horizontally on "Cheung Yiu Sun" letters if inside the underline span;
  //    otherwise center on (left + right) / 2 of the engineer's Signed: underline.
  let centerXPt;
  let confidence = 'medium';
  const nameMidPt = cheungBounds ? (cheungBounds.x + cheungBounds.x1) / 2 : null;

  if (sigUnderline && nameMidPt !== null && nameMidPt >= ulLeftPt && nameMidPt <= ulRightPt) {
    centerXPt = nameMidPt;
    confidence = 'high';
  } else if (sigUnderline) {
    centerXPt = (ulLeftPt + ulRightPt) / 2;
    confidence = 'high';
  } else {
    centerXPt = nameMidPt;
    confidence = 'medium';
  }

  // 5. Sizing and vertical placement (~66 pt wide or ~88% of name width; bottom ~2.6 pt above underline)
  const defaultWidthPt = ((cfg?.widthPxAt300 ?? 275) / 300) * 72; // ~66 pt
  const nameWidthPt = cheungBounds ? cheungBounds.x1 - cheungBounds.x : null;
  const widthSig = nameWidthPt
    ? Math.max(50, Math.min(82, nameWidthPt * 0.88))
    : defaultWidthPt;
  const heightSig = widthSig * sigAspect;
  const gapPt = ((cfg?.gapAboveLinePxAt300 ?? 11) / 300) * 72;

  const lineYPt = sigUnderline
    ? sigUnderline.y / scale
    : targetSignedLine
      ? targetSignedLine.baselineY + 1
      : cheungBounds.y - 6;

  const xPt = centerXPt - widthSig / 2;
  const yPt = lineYPt - heightSig - gapPt;

  // 6. Safety check: if center is past the right end of the engineer's Signed: underline
  //    or overlaps "Date:", DO NOT auto-place — request manual check in Preview / Adjust.
  const pastUnderlineRight = ulRightPt !== null && centerXPt > ulRightPt;
  const overlapsDate =
    dateLabelBounds !== null &&
    (centerXPt >= dateLabelBounds.x || xPt + widthSig > dateLabelBounds.x - 4);

  if (pastUnderlineRight || overlapsDate || xPt < 0 || xPt + widthSig > widthPt || yPt < 0 || lineYPt > heightPt) {
    return {
      shouldSign: false,
      needsManualCheck: true,
      xPt,
      yPt,
      widthPt: widthSig,
      heightPt: heightSig,
      lineYPt,
      confidence: 'low',
      inkDensity: 0,
      reason: 'Safety check: signature center is past the engineer Signed: underline or overlaps "Date:" — please place manually in Preview / Adjust.',
    };
  }

  const density = ctx ? measureInkDensity(ctx, scale, { xPt, yPt, widthPt: widthSig, heightPt: heightSig }) : 0;

  return {
    shouldSign: true,
    needsManualCheck: !targetSignedLine || !wilsonLine || !cheungBounds || !sigUnderline || wilsonLines.length > 1,
    xPt,
    yPt,
    widthPt: widthSig,
    heightPt: heightSig,
    lineYPt,
    confidence,
    inkDensity: density,
    reason:
      confidence === 'high'
        ? 'Engineer "Signed:" underline (Wilson & Associates) & "Cheung Yiu Sun" midpoint'
        : 'Aligned above "Cheung Yiu Sun" (please confirm underline in preview)',
  };
}
