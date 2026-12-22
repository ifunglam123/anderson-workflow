import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectIceCertAnchor, dedupeHorizontalLines } from '../src/pdf/anchors.js';

const A4_W = 595.28;
const A4_H = 841.89;
const SIG_ASPECT = 0.42;

/**
 * Create a lightweight fake 2D canvas context with horizontal dark lines at given (x0Pt, x1Pt, yPt).
 */
function makeFakeCtx(widthPt, heightPt, scale, linesPt = []) {
  const w = Math.ceil(widthPt * scale);
  const h = Math.ceil(heightPt * scale);
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255); // white background

  for (const line of linesPt) {
    const yPx = Math.round(line.yPt * scale);
    const x0Px = Math.max(0, Math.round(line.x0Pt * scale));
    const x1Px = Math.min(w - 1, Math.round(line.x1Pt * scale));
    const thickness = line.thicknessPx ?? 2;
    for (let dy = 0; dy < thickness; dy++) {
      const row = yPx + dy;
      if (row < 0 || row >= h) continue;
      for (let col = x0Px; col <= x1Px; col++) {
        const idx = (row * w + col) * 4;
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = 255;
      }
    }
  }

  return {
    canvas: { width: w, height: h },
    getImageData(x0, y0, rw, rh) {
      const out = new Uint8ClampedArray(rw * rh * 4);
      for (let r = 0; r < rh; r++) {
        const srcRow = y0 + r;
        const srcOff = (srcRow * w + x0) * 4;
        const dstOff = r * rw * 4;
        out.set(data.subarray(srcOff, srcOff + rw * 4), dstOff);
      }
      return { data: out };
    },
  };
}

function textItem(str, x, y, width, height = 10) {
  return { str, x, x1: x + width, y, y1: y + height, baselineY: y + height * 0.85, width };
}

describe('dedupeHorizontalLines', () => {
  it('merges runs within 6 pt vertically and keeps the longest run per underline', () => {
    const scale = 2;
    const lines = [
      { x0: 100, x1: 300, y: 1000, length: 200 },
      // 0.7 pt duplicate stroke (1.4 px @ scale=2) that is shorter
      { x0: 120, x1: 280, y: 1001.4, length: 160 },
      // Separate underline 30 pt below
      { x0: 95, x1: 320, y: 1060, length: 225 },
      // Slightly longer duplicate within 5 pt vertically
      { x0: 90, x1: 330, y: 1068, length: 240 },
    ];
    const deduped = dedupeHorizontalLines(lines, 6 * scale);
    expect(deduped).toHaveLength(2);
    expect(deduped[0].length).toBe(200);
    expect(deduped[1].length).toBe(240);
  });
});

describe('detectIceCertAnchor (v6)', () => {
  it('anchors on Wilson & Associates Signed: line and uses letter-only bounds for split "_______Cheung" / "Yiu" / "Sun_______"', () => {
    const scale = 2;
    // Contractor block above (must be ignored even though it also has Signed: and Name:)
    const contractorSigned = textItem('Signed:', 50, 490, 35);
    const contractorName = textItem('Name: Chan Tai Man', 50, 515, 110);

    // Engineer block with split underscored name items
    const engSigned = textItem('Signed:', 50, 575, 35);
    const engDate = textItem('Date: 22/12/2026', 290, 575, 90);
    const nameLabel = textItem('Name:', 50, 600, 32);
    // "_______Cheung" (13 chars, width 65 => 5 pt/char; letters start at x=85+35=120, end at 150)
    const splitCheung = textItem('_______Cheung', 85, 600, 65);
    // "Yiu" (3 chars, width 15 => x=153..168)
    const splitYiu = textItem('Yiu', 153, 600, 15);
    // "Sun_______" (10 chars, width 50 => 5 pt/char; letters x=171..186, underscores end at 221)
    const splitSun = textItem('Sun_______', 171, 600, 50);
    const wilson = textItem('Wilson & Associates Ltd.', 50, 625, 130);

    // Underlines in left half of A4 page (x in [35.7, 267.9], y in [463, 707], length in [95.2, 214.3])
    const ctx = makeFakeCtx(A4_W, A4_H, scale, [
      { x0Pt: 88, x1Pt: 230, yPt: 502, thicknessPx: 2 }, // contractor Signed:
      { x0Pt: 88, x1Pt: 228, yPt: 526, thicknessPx: 2 }, // contractor Name:
      { x0Pt: 95, x1Pt: 215, yPt: 526.7, thicknessPx: 1 }, // 0.7 pt duplicate stroke
      { x0Pt: 88, x1Pt: 230, yPt: 586, thicknessPx: 2 }, // engineer Signed:
    ]);

    const res = detectIceCertAnchor({
      textInfo: {
        fullText: 'Signed: Name: Chan Tai Man Signed: Date: Name: Cheung Yiu Sun Wilson & Associates Ltd.',
        items: [contractorSigned, contractorName, engSigned, engDate, nameLabel, splitCheung, splitYiu, splitSun, wilson],
      },
      widthPt: A4_W,
      heightPt: A4_H,
      sigAspect: SIG_ASPECT,
      ctx,
      scale,
      cfg: { widthPxAt300: 275, gapAboveLinePxAt300: 11 },
    });

    expect(res.shouldSign).toBe(true);
    expect(res.needsManualCheck).toBe(false);
    expect(res.confidence).toBe('high');

    // Letter-only span: "Cheung" starts at 120, "Sun" ends at 186 => midpoint = 153 pt
    // (NOT influenced by underscores extending to 85..221!)
    const sigCenterPt = res.xPt + res.widthPt / 2;
    expect(sigCenterPt).toBeCloseTo(153, 0);

    // Bottom ~2.64 pt (11 px @ 300 DPI) above engineer Signed: underline (yPt = 586)
    expect(res.lineYPt).toBeCloseTo(586, 0);
    const sigBottomPt = res.yPt + res.heightPt;
    expect(res.lineYPt - sigBottomPt).toBeCloseTo((11 / 300) * 72, 1);

    // Width is ~88% of letter-only name width (66 * 0.88 = 58.08 pt)
    expect(res.widthPt).toBeCloseTo(66 * 0.88, 1);
  });

  it('falls back to underline midpoint when Cheung Yiu Sun letters fall outside underline span', () => {
    const scale = 2;
    const engSigned = textItem('Signed:', 50, 575, 35);
    const engDate = textItem('Date: 22/12/2026', 290, 575, 90);
    // Intentionally place name far to the right of the underline (but left of Date:)
    const nameFarRight = textItem('Cheung Yiu Sun', 210, 600, 72);
    const wilson = textItem('Wilson & Associates Ltd.', 50, 625, 130);

    const ctx = makeFakeCtx(A4_W, A4_H, scale, [
      { x0Pt: 88, x1Pt: 200, yPt: 586, thicknessPx: 2 },
    ]);

    const res = detectIceCertAnchor({
      textInfo: {
        fullText: 'Signed: Date: Cheung Yiu Sun Wilson & Associates Ltd.',
        items: [engSigned, engDate, nameFarRight, wilson],
      },
      widthPt: A4_W,
      heightPt: A4_H,
      sigAspect: SIG_ASPECT,
      ctx,
      scale,
      cfg: { widthPxAt300: 275, gapAboveLinePxAt300: 11 },
    });

    expect(res.shouldSign).toBe(true);
    const sigCenterPt = res.xPt + res.widthPt / 2;
    // Centered on (88 + 200) / 2 = 144 pt
    expect(sigCenterPt).toBeCloseTo(144, 0);
  });

  it('refuses auto-placement (shouldSign: false, needsManualCheck: true) when Date: overlaps', () => {
    const scale = 2;
    const engSigned = textItem('Signed:', 50, 575, 35);
    // Date: sits right next to / overlapping the right edge of the signature slot
    const engDate = textItem('Date:', 180, 575, 30);
    const nameLine = textItem('Name:', 50, 600, 32);
    const cheung = textItem('Cheung', 110, 600, 35);
    const yiu = textItem('Yiu', 148, 600, 15);
    const sun = textItem('Sun', 166, 600, 20);
    const wilson = textItem('Wilson & Associates Ltd.', 50, 625, 130);

    const ctx = makeFakeCtx(A4_W, A4_H, scale, [
      { x0Pt: 88, x1Pt: 220, yPt: 586, thicknessPx: 2 },
    ]);

    const res = detectIceCertAnchor({
      textInfo: {
        fullText: 'Signed: Date: Name: Cheung Yiu Sun Wilson & Associates Ltd.',
        items: [engSigned, engDate, nameLine, cheung, yiu, sun, wilson],
      },
      widthPt: A4_W,
      heightPt: A4_H,
      sigAspect: SIG_ASPECT,
      ctx,
      scale,
      cfg: { widthPxAt300: 275, gapAboveLinePxAt300: 11 },
    });

    expect(res.shouldSign).toBe(false);
    expect(res.needsManualCheck).toBe(true);
    expect(res.reason).toMatch(/manual/i);
  });
});

describe('service worker & private asset guardrails', () => {
  it('uses CACHE_NAME anderson-workflow-v6 and network-first fetch handler', () => {
    const swPath = path.resolve(process.cwd(), 'public/sw.js');
    const sw = fs.readFileSync(swPath, 'utf8');
    expect(sw).toContain("const CACHE_NAME = 'anderson-workflow-v6';");
    expect(sw).toMatch(/fetch\(request\)[\s\S]*caches\.match\(request\)/);
    expect(sw).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'");
    expect(sw).toContain('url.origin !== self.location.origin');
  });

  it('tracks zero private assets (wil.png, .docx, .pdf, .zip) in git', () => {
    const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    const forbidden = tracked.filter((f) => {
      const lower = f.toLowerCase();
      return (
        path.basename(lower) === 'wil.png' ||
        lower.endsWith('.docx') ||
        lower.endsWith('.pdf') ||
        lower.endsWith('.zip')
      );
    });
    expect(forbidden).toEqual([]);
  });
});
