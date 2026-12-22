import { describe, it, expect } from 'vitest';
import {
  expandRefNumbers,
  classifyTextLine,
  classifyTextBatch,
  classifyPdfFromText,
} from '../src/classify/classify.js';
import { DEFAULT_ANDERSON_PROJECT } from '../src/core/config.js';

describe('expandRefNumbers', () => {
  it('expands single reference numbers', () => {
    expect(expandRefNumbers('15645')).toEqual({ ok: true, numbers: ['15645'] });
  });

  it('expands hyphen ranges in ascending order', () => {
    expect(expandRefNumbers('15645-15646')).toEqual({ ok: true, numbers: ['15645', '15646'] });
    expect(expandRefNumbers('15647-15649')).toEqual({
      ok: true,
      numbers: ['15647', '15648', '15649'],
    });
  });

  it('expands comma-separated lists and mixed ranges', () => {
    expect(expandRefNumbers('15645, 15647-15649')).toEqual({
      ok: true,
      numbers: ['15645', '15647', '15648', '15649'],
    });
  });

  it('rejects descending ranges', () => {
    expect(expandRefNumbers('15649-15647').ok).toBe(false);
  });

  it('rejects invalid text', () => {
    expect(expandRefNumbers('abc').ok).toBe(false);
    expect(expandRefNumbers('12').ok).toBe(false);
  });
});

describe('classifyTextLine', () => {
  const fixedNow = new Date('2026-12-21T02:00:00Z'); // 10:00 HKT on 21 Dec 2026

  it('classifies dated Stage 1 title preserving exact spelling', () => {
    const res = classifyTextLine(
      '20261214 Endorsement for 1st Amendment of Design of Maintenacne Platform for PWCL',
      DEFAULT_ANDERSON_PROJECT,
      fixedNow
    );
    expect(res.detectedType).toBe('coverLetterStage1');
    expect(res.issueDate).toBe('20261214');
    expect(res.issueDateDisplay).toBe('14 December 2026');
    expect(res.title).toBe(
      'Endorsement for 1st Amendment of Design of Maintenacne Platform for PWCL'
    );
    expect(res.outputFilename).toBe(
      '20261214 Endorsement for 1st Amendment of Design of Maintenacne Platform for PWCL.docx'
    );
  });

  it('classifies undated Stage 1 title using HKT today', () => {
    const res = classifyTextLine(
      'Method statement for Installation of Internal Glazing',
      DEFAULT_ANDERSON_PROJECT,
      fixedNow
    );
    expect(res.detectedType).toBe('coverLetterStage1');
    expect(res.issueDate).toBe('20261221');
    expect(res.issueDateDisplay).toBe('21 December 2026');
  });

  it('classifies Stage 2 reference ranges', () => {
    const res = classifyTextLine('15647-15649', DEFAULT_ANDERSON_PROJECT, fixedNow);
    expect(res.detectedType).toBe('coverLetterStage2');
    expect(res.refNumbers).toEqual(['15647', '15648', '15649']);
  });

  it('classifies combined title + ref (Q6)', () => {
    const res = classifyTextLine(
      '20261217 Updated Piazza Details | 15645',
      DEFAULT_ANDERSON_PROJECT,
      fixedNow
    );
    expect(res.detectedType).toBe('coverLetterCombined');
    expect(res.refNumber).toBe('15645');
    expect(res.issueDate).toBe('20261217');
    expect(res.title).toBe('Updated Piazza Details');
  });

  it('marks invalid date prefix as unsure', () => {
    const res = classifyTextLine('20261345 Bad Date Title', DEFAULT_ANDERSON_PROJECT, fixedNow);
    expect(res.detectedType).toBe('unsure');
  });

  it('splits mixed multi-line batch correctly', () => {
    const batch = classifyTextBatch(
      '20261218 Updated PWCL Foundation Details\n20261218 Updated PWCL GF-1F Details\n15647-15649',
      DEFAULT_ANDERSON_PROJECT,
      fixedNow
    );
    expect(batch.length).toBe(3);
    expect(batch[0].detectedType).toBe('coverLetterStage1');
    expect(batch[1].detectedType).toBe('coverLetterStage1');
    expect(batch[2].detectedType).toBe('coverLetterStage2');
  });
});

describe('classifyPdfFromText', () => {
  it('detects ICE certificate', () => {
    const res = classifyPdfFromText(
      'Form ICE-01 Independent Check of Construction Temporary Works Part 2',
      2
    );
    expect(res.detectedType).toBe('iceCert');
  });

  it('detects Appendix 9A check cert', () => {
    const res = classifyPdfFromText(
      "Appendix 9A Design Checker's certification Wilson & Associates Ltd.",
      3
    );
    expect(res.detectedType).toBe('checkCert');
  });

  it('detects design drawing', () => {
    const res = classifyPdfFromText(
      'STRUCTURAL DESIGN CHECKER Cheung Yiu Sun: RSE 38/06 WILSON & ASSOCIATES LIMITED',
      2,
      { width: 2384, height: 1684 }
    );
    expect(res.detectedType).toBe('designDrawing');
  });

  it('rejects finished cover letter PDF as not-an-input', () => {
    const res = classifyPdfFromText(
      'Our Ref No. : WC15645/CS24020/eh Date: 17 December 2026 Wilson & Associates Ltd',
      1,
      { width: 595, height: 842 }
    );
    expect(res.detectedType).toBe('notInputCoverLetter');
  });

  it('marks multi-match PDF as unsure instead of guessing', () => {
    const res = classifyPdfFromText(
      'Appendix 9A Independent Check of Construction Temporary Works',
      2
    );
    expect(res.detectedType).toBe('unsure');
  });
});
