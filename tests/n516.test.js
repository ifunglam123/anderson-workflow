import { describe, expect, it } from 'vitest';
import { validateProjectConfig } from '../src/core/projects.js';
import { N516_PROJECT, checkReport, letterName } from '../src/core/n516.js';
import { ocrItems } from '../src/classify/ocr.js';

describe('N516 workspace', () => {
  it('validates the built-in tasks without an Anderson signature', () => {
    expect(validateProjectConfig(N516_PROJECT).valid).toBe(true);
    expect(N516_PROJECT).not.toHaveProperty('signing');
  });

  it('matches report references by page across line breaks', () => {
    expect(checkReport(['Data\nset 4', 'N516  Data set 4', 'End'], 'data set 4\nN516\nMissing')).toEqual([
      { term: 'data set 4', pages: [1, 2] },
      { term: 'N516', pages: [2] },
      { term: 'Missing', pages: [] },
    ]);
  });

  it('keeps output names editable and safe for Windows', () => {
    expect(letterName('Survey', 'AB/123', '', { yyyymmdd: '20261201' })).toBe('20261201 N516 Survey AB123.docx');
    expect(letterName('Survey', 'AB/123', 'Custom file.PDF')).toBe('Custom file.docx');
  });
});

describe('OCR placement geometry', () => {
  it('maps legible words to upright page points and ignores OCR noise', () => {
    const bbox = { x0: 40, x1: 180, y0: 300, y1: 322 };
    const words = [
      { text: 'Signed:', bbox, confidence: 94 },
      { text: 'Smudged', bbox, confidence: 12 },
      { text: 'No bounds', confidence: 96 },
    ];
    const items = ocrItems({ words }, 2);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      str: 'Signed:', x: 20, x1: 90, y: 150, y1: 161, baselineY: 161,
    });
  });
});
