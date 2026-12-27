/**
 * Shared constants, Hong Kong time (UTC+8) date formatting, and filename sanitization.
 */

export const ILLEGAL_FILENAME_CHARS_RE = /[\\/:*?"<>|]/g;

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Return current date components in Hong Kong Time (UTC+8) without relying on PC timezone.
 */
export function getHktDateParts(date = new Date()) {
  const hktMs = date.getTime() + 8 * 60 * 60 * 1000;
  const d = new Date(hktMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  return {
    year,
    month,
    day,
    yyyymmdd: `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`,
    display: `${day} ${MONTH_NAMES[month - 1]} ${year}`,
    isoHkt: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}+08:00`,
  };
}

/**
 * Parse YYYYMMDD string into validated display components.
 * Returns null if invalid calendar date.
 */
export function parseYyyymmdd(yyyymmdd) {
  if (!/^\d{8}$/.test(yyyymmdd)) return null;
  const year = Number(yyyymmdd.slice(0, 4));
  const month = Number(yyyymmdd.slice(4, 6));
  const day = Number(yyyymmdd.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    yyyymmdd,
    display: `${day} ${MONTH_NAMES[month - 1]} ${year}`,
  };
}

/**
 * Strip Windows-illegal filename characters while keeping original text intact.
 */
export function sanitizeFilename(name) {
  return String(name ?? '')
    .replace(ILLEGAL_FILENAME_CHARS_RE, '')
    .replace(/\s+$/, '')
    .replace(/\.+$/, '')
    .trim();
}

/**
 * Ensure a PDF output filename ends with .pdf.
 */
export function ensurePdfExtension(filename) {
  const clean = String(filename ?? '').trim();
  if (!clean) return 'output.pdf';
  return clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
}

/**
 * Default Anderson project configuration (schemaVersion 1, N516-ready).
 * Note: Contains NO private files (templates/signatures are loaded via setup pack).
 */
export const DEFAULT_ANDERSON_PROJECT = {
  schemaVersion: 1,
  projectId: 'anderson',
  displayName: 'Anderson',
  enabledJobs: ['coverLetter', 'designDrawing', 'checkCert', 'iceCert'],
  coverLetter: {
    template: 'templates/cover-letter-template.docx',
    refPlaceholder: 'WC/CS24020/eh',
    refPattern: '^WC(\\d*)/CS24020/eh$',
    refFinalFormat: 'WC{number}/CS24020/eh',
    titleLocation: 'reLine',
    reLabel: 'Re:',
    reTitleStyle: { bold: true, underline: true },
    itemParagraph: 'numbered:1)',
    itemTitleStyle: { bold: false, underline: false },
    normalizeSpacing: [
      { pattern: 'Anderson Road Quarry\\s+Site', replacement: 'Anderson Road Quarry Site' },
    ],
    fixTitleSpacing: false, // Q4: keep Anderson titles exact as typed
    allowCombinedTitleAndRef: true, // Q6: allow one-step Stage 1 -> Stage 2
    filenamePattern: '{YYYYMMDD} {Title}',
    illegalFilenameChars: '/\\\\:*?"<>|',
    stage1Outputs: ['docx'],
    stage2Outputs: ['docx', 'pdf'],
    pdfBy: 'browser-auto',
  },
  signing: {
    signature: 'assets/wil.png',
    alreadySignedWarningThreshold: 0.015, // Q5: warn & confirm
    designDrawing: {
      detectText: ['STRUCTURAL DESIGN CHECKER'],
      anchorText: ['Cheung Yiu Sun: RSE 38/06', 'WILSON & ASSOCIATES LIMITED'],
      standardSheet: { widthPt: 2384, heightPt: 1684 },
      standardPlacement: { widthPt: 86, xPt: 2120, bottomPt: 214.0, lineYPt: 216.1, lineXPt: [2107, 2263] },
      flattenDpi: 144,
      outputName: 'original',
    },
    checkCert: {
      detectText: ['Appendix 9A', "Design Checker's certification"],
      section: '4',
      anchorLeft: 'Signed for :',
      anchorBelow: 'Wilson & Associates Ltd.',
      widthRatioOfLine: 0.3125,
      gapAboveLinePt: 2.0,
      flattenDpi: 300,
      outputName: 'original',
    },
    iceCert: {
      detectText: ['Independent Check of Construction Temporary Works'],
      anchorLine: 'second Signed: underline',
      anchorBelow: 'Cheung Yiu Sun',
      widthPxAt300: 275,
      widthRatioOfName: [0.85, 0.90],
      gapAboveLinePxAt300: 11,
      flattenDpi: 300,
      outputName: 'original',
    },
  },
  classification: {
    stage1TitleRegex: '^(?:(\\d{8})\\s+)?(.+)$',
    stage2RefRegex: '^\\d{4,6}(?:\\s*[-,]\\s*\\d{4,6})*$',
  },
};

export const JOB_LABELS = {
  coverLetterStage1: 'Cover letter — Stage 1 (draft)',
  coverLetterStage2: 'Cover letter — Stage 2 (assign ref)',
  coverLetterCombined: 'Cover letter — Stage 1 + 2 (direct final)',
  designDrawing: 'Design drawing (sign & flatten 144 DPI)',
  checkCert: 'Check cert Appendix 9A (sign & flatten 300 DPI)',
  iceCert: 'ICE certificate (sign & flatten 300 DPI)',
  notInputCoverLetter: 'Not an input — looks like a cover letter',
  unsure: 'Unsure — pick type manually',
  ignore: 'Ignore',
};
