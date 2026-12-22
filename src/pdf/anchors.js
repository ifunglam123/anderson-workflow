/**
 * Dynamic signature anchor detection for Anderson PDF workflows:
 *  - designDrawing: standard A1 (2384x1684 pt) fixed rule + dynamic fallback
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
  const joined = line.text;
  const m = joined.match(phraseRegex);
  if (m && m.index !== undefined) {
    const ratio0 = m.index / Math.max(1, joined.length);
    const ratio1 = (m.index + m[0].length) / Math.max(1, joined.length);
    const totalW = line.x1 - line.x;
    return {
      x: line.x + ratio0 * totalW,
      x1: line.x + ratio1 * totalW,
      y: line.y,
      y1: line.y1,
      baselineY: line.baselineY,
    };
  }
  return null;
}

/**
 * Detect whether a page is a design drawing sheet and compute placement.
 */
export function detectDesignDrawingAnchor({ textInfo, widthPt, heightPt, sigAspect, ctx, scale, cfg }) {
  const lower = (textInfo.fullText || '').toLowerCase();
  const isDrawing =
    lower.includes('structural design checker') ||
    (lower.includes('cheung yiu sun') && lower.includes('rse 38/06'));

  if (!isDrawing) {
    return { shouldSign: false, reason: 'No STRUCTURAL DESIGN CHECKER title block found.' };
  }

  const std = cfg?.standardSheet || { widthPt: 2384, heightPt: 1684 };
  const place = cfg?.standardPlacement || {
    widthPt: 86,
    xPt: 2120,
    bottomPt: 214.0,
    lineYPt: 216.1,
    lineXPt: [2107, 2263],
  };

  const isStandardA1 = Math.abs(widthPt - std.widthPt) < 18 && Math.abs(heightPt - std.heightPt) < 18;
  if (isStandardA1) {
    const widthSig = place.widthPt;
    const heightSig = widthSig * sigAspect;
    const xPt = place.xPt;
    const yPt = place.bottomPt - heightSig;
    const density = ctx ? measureInkDensity(ctx, scale, { xPt, yPt, widthPt: widthSig, heightPt: heightSig }) : 0;
    return {
      shouldSign: true,
      xPt,
      yPt,
      widthPt: widthSig,
      heightPt: heightSig,
      lineYPt: place.lineYPt,
      confidence: 'high',
      inkDensity: density,
      reason: 'Standard A1 landscape sheet (STRUCTURAL DESIGN CHECKER)',
    };
  }

  // Dynamic fallback for non-standard sheet sizes: scale proportionally around checker text
  const lines = groupTextLines(textInfo.items, 6);
  const checkerLine = lines.find((l) => /structural\s*design\s*checker/i.test(l.text));
  if (checkerLine && ctx) {
    const searchRegion = {
      x0: (checkerLine.x - 40) * scale,
      y0: checkerLine.y1 * scale,
      x1: Math.min(widthPt, checkerLine.x1 + 120) * scale,
      y1: Math.min(heightPt, checkerLine.y1 + 90) * scale,
    };
    const hLines = findHorizontalLines(ctx, searchRegion, 150, 40 * scale);
    const sigLine = hLines[0];
    if (sigLine) {
      const lineLenPt = sigLine.length / scale;
      const lineYPt = sigLine.y / scale;
      const widthSig = Math.min(100, Math.max(55, lineLenPt * 0.55));
      const heightSig = widthSig * sigAspect;
      const xPt = sigLine.x0 / scale + Math.max(8, (lineLenPt - widthSig) * 0.25);
      const yPt = lineYPt - heightSig - 2.0;
      const density = measureInkDensity(ctx, scale, { xPt, yPt, widthPt: widthSig, heightPt: heightSig });
      return {
        shouldSign: true,
        xPt,
        yPt,
        widthPt: widthSig,
        heightPt: heightSig,
        lineYPt,
        confidence: 'medium',
        inkDensity: density,
        reason: 'Dynamic anchor near STRUCTURAL DESIGN CHECKER (please confirm in preview)',
      };
    }
  }

  // Proportional A1 fallback
  const sx = widthPt / std.widthPt;
  const sy = heightPt / std.heightPt;
  const widthSig = place.widthPt * sx;
  const heightSig = widthSig * sigAspect;
  return {
    shouldSign: true,
    xPt: place.xPt * sx,
    yPt: place.bottomPt * sy - heightSig,
    widthPt: widthSig,
    heightPt: heightSig,
    lineYPt: place.lineYPt * sy,
    confidence: 'low',
    inkDensity: 0,
    reason: 'Proportional fallback on non-standard sheet size — adjust manually if needed.',
  };
}

/**
 * Detect Section 4 Design Checker signature placement on Appendix 9A Check Cert.
 */
export function detectCheckCertAnchor({ textInfo, widthPt, heightPt, sigAspect, ctx, scale, cfg }) {
  const lower = (textInfo.fullText || '').toLowerCase();
  const isSection4 =
    lower.includes("design checker's certification") ||
    lower.includes('design checker’s certification') ||
    (lower.includes('i/we certify that') && lower.includes('wilson'));

  if (!isSection4) {
    return { shouldSign: false, reason: 'Not the Section 4 Design Checker certification page.' };
  }

  const lines = groupTextLines(textInfo.items, 6);

  // Locate "Wilson & Associates" below Section 4 / "Design Checker"
  const checkerHeaderIdx = lines.findIndex((l) => /design\s*checker/i.test(l.text));
  const searchStart = checkerHeaderIdx >= 0 ? checkerHeaderIdx : 0;

  let wilsonBounds = null;
  let signedForLine = null;

  for (let i = searchStart; i < lines.length; i++) {
    const l = lines[i];
    if (!wilsonBounds && /wilson\s*&?\s*associates/i.test(l.text)) {
      wilsonBounds = findPhraseBoundsOnLine(l, /wilson\s*&?\s*associates\s*(?:ltd\.?|limited)?/i) || {
        x: l.x,
        x1: l.x1,
        y: l.y,
        y1: l.y1,
        baselineY: l.baselineY,
      };
      // Look upward up to 6 lines for "Signed for"
      for (let j = i - 1; j >= Math.max(searchStart, i - 8); j--) {
        if (/signed\s*for/i.test(lines[j].text)) {
          signedForLine = lines[j];
          break;
        }
      }
      break;
    }
  }

  if (!wilsonBounds) {
    return {
      shouldSign: true,
      xPt: widthPt * 0.25,
      yPt: heightPt * 0.65,
      widthPt: 80,
      heightPt: 80 * sigAspect,
      confidence: 'low',
      inkDensity: 0,
      reason: 'Could not locate "Wilson & Associates Ltd." text — place manually in preview.',
    };
  }

  const wilsonCenterXPt = (wilsonBounds.x + wilsonBounds.x1) / 2;
  const widthRatio = cfg?.widthRatioOfLine ?? 0.3125;
  const gapPt = cfg?.gapAboveLinePt ?? 2.0;

  // Scan canvas above Wilson & Associates Ltd. for the horizontal underline
  let lineYPt = wilsonBounds.y - 4;
  let lineWidthPt = 190;
  let confidence = 'medium';

  if (ctx) {
    const regionTopPt = signedForLine ? signedForLine.y - 6 : wilsonBounds.y - 60;
    const regionBottomPt = wilsonBounds.y + 4;
    const regionLeftPt = Math.max(20, (signedForLine ? signedForLine.x : wilsonBounds.x - 100));
    const regionRightPt = Math.min(widthPt - 20, Math.max(wilsonBounds.x1 + 120, wilsonCenterXPt + 150));

    const hLines = findHorizontalLines(
      ctx,
      {
        x0: regionLeftPt * scale,
        y0: regionTopPt * scale,
        x1: regionRightPt * scale,
        y1: regionBottomPt * scale,
      },
      165,
      45 * scale
    );

    // Pick horizontal line whose x-span covers wilsonCenterXPt and is closest above Wilson
    const centerPx = wilsonCenterXPt * scale;
    const candidates = hLines
      .filter((hl) => hl.x0 - 20 * scale <= centerPx && hl.x1 + 20 * scale >= centerPx)
      .sort((a, b) => b.y - a.y);

    const best = candidates[0] || hLines.sort((a, b) => b.length - a.length)[0];
    if (best) {
      lineYPt = best.y / scale;
      lineWidthPt = best.length / scale;
      confidence = 'high';
    }
  }

  const widthSig = lineWidthPt * widthRatio;
  const heightSig = widthSig * sigAspect;
  const xPt = wilsonCenterXPt - widthSig / 2;
  const yPt = lineYPt - heightSig - gapPt;
  const density = ctx ? measureInkDensity(ctx, scale, { xPt, yPt, widthPt: widthSig, heightPt: heightSig }) : 0;

  return {
    shouldSign: true,
    xPt,
    yPt,
    widthPt: widthSig,
    heightPt: heightSig,
    lineYPt,
    confidence,
    inkDensity: density,
    reason:
      confidence === 'high'
        ? 'Section 4 Design Checker underline & Wilson & Associates Ltd. midpoint'
        : 'Centered above Wilson & Associates Ltd. (please confirm vertical line in preview)',
  };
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

  if (wordParts.length === 0) return null;
  const hasCheung = wordParts.some((p) => p.word.includes('cheung'));
  const hasSun = wordParts.some((p) => p.word.includes('sun'));
  if (!hasCheung && !hasSun && wordParts.length < 2) return null;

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
 *  - Visually scan horizontal underlines in the left half of the A4 page
 *    (x in [0.06*W, 0.45*W], y in [0.55*H, 0.84*H], length in [0.16*W, 0.36*W])
 *    and deduplicate runs within 6 pt vertically (keeping the longest run per underline).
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
  const maxRightPt = dateLabelBounds ? dateLabelBounds.x : widthPt * 0.55;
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
    // Last-resort scan across items below Signed: (or whole page left half)
    const fallbackItems = textInfo.items.filter((it) => {
      if (targetSignedLine && it.y <= targetSignedLine.y) return false;
      if (wilsonLine && it.y >= wilsonLine.y) return false;
      return it.x < maxRightPt;
    });
    cheungBounds = findCheungYiuSunBounds(fallbackItems, maxRightPt);
  }

  // 3. Visually scan horizontal underlines in the left half of the A4 page & dedupe within 6 pt
  let sigUnderline = null;
  if (ctx && scale > 0) {
    const minLenPx = 0.16 * widthPt * scale;
    const maxLenPx = 0.36 * widthPt * scale;
    const region = {
      x0: 0.06 * widthPt * scale,
      y0: 0.55 * heightPt * scale,
      x1: 0.45 * widthPt * scale,
      y1: 0.84 * heightPt * scale,
    };

    const rawLines = findHorizontalLines(ctx, region, 165, minLenPx).filter(
      (hl) => hl.length >= minLenPx && hl.length <= maxLenPx
    );
    const deduped = dedupeHorizontalLines(rawLines, 6 * scale);

    if (deduped.length > 0) {
      if (targetSignedLine) {
        const signedRefY = (targetSignedLine.baselineY + 1) * scale;
        const maxY = wilsonLine ? wilsonLine.y * scale : (targetSignedLine.y1 + 20) * scale;
        const nearSigned = deduped
          .filter((hl) => hl.y >= (targetSignedLine.y - 6) * scale && hl.y <= maxY)
          .sort((a, b) => Math.abs(a.y - signedRefY) - Math.abs(b.y - signedRefY));
        sigUnderline = nearSigned[0] || null;
      }
      if (!sigUnderline && wilsonLine) {
        // Nearest underline strictly above Wilson & Associates (and above the Name: line if known)
        const upperLimitY = cheungBounds ? cheungBounds.y * scale : wilsonLine.y * scale;
        const above = deduped.filter((hl) => hl.y < upperLimitY);
        if (above.length > 0) {
          sigUnderline = above[above.length - 1];
        }
      }
      if (!sigUnderline) {
        sigUnderline = deduped[deduped.length - 1];
      }
    }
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
  const gapPt = ((cfg?.gapAboveLinePxAt300 ?? 11) / 300) * 72; // ~2.64 pt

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

  if (pastUnderlineRight || overlapsDate) {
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
    needsManualCheck: false,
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
