import { describe, it, expect } from 'vitest';
import { validateProjectConfig } from '../src/core/projects.js';
import { DEFAULT_ANDERSON_PROJECT, sanitizeFilename, getHktDateParts } from '../src/core/config.js';
import { computeInkBounds } from '../src/pdf/signature.js';

describe('validateProjectConfig', () => {
  it('accepts default Anderson config when files exist', () => {
    const files = new Set([
      'templates/cover-letter-template.docx',
      'assets/wil.png',
    ]);
    const res = validateProjectConfig(DEFAULT_ANDERSON_PROJECT, files);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('rejects missing template or signature files', () => {
    const res = validateProjectConfig(DEFAULT_ANDERSON_PROJECT, new Set());
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('template'))).toBe(true);
    expect(res.errors.some((e) => e.includes('signature'))).toBe(true);
  });

  it('accepts N516-ready monitoring job types', () => {
    const n516 = {
      schemaVersion: 1,
      projectId: 'n516',
      displayName: 'N516',
      enabledJobs: ['coverLetter', 'monitoringReport', 'monitoringLetter'],
      coverLetter: {
        template: 'templates/n516-cover-letter-template.docx',
        refPlaceholder: 'WC/CS24016/eh',
      },
    };
    const res = validateProjectConfig(
      n516,
      new Set(['templates/n516-cover-letter-template.docx'])
    );
    expect(res.valid).toBe(true);
  });
});

describe('sanitizeFilename & HKT dates', () => {
  it('removes Windows-illegal characters while keeping exact spelling/spacing', () => {
    expect(sanitizeFilename('20261216 PWCL -Method: A/B*C?D"E<F>G|H')).toBe(
      '20261216 PWCL -Method ABCDEFGH'
    );
  });

  it('formats HKT date without leading zero on day', () => {
    const hkt = getHktDateParts(new Date('2026-12-08T17:00:00Z')); // 9 Dec 2026 01:00 HKT
    expect(hkt.yyyymmdd).toBe('20261209');
    expect(hkt.display).toBe('9 December 2026');
  });
});

describe('computeInkBounds', () => {
  it('crops strictly using alpha channel even when transparent pixels store RGB=0', () => {
    const width = 10;
    const height = 10;
    const data = new Uint8ClampedArray(width * height * 4); // all RGBA (0,0,0,0)
    // Paint a single dark-grey opaque pixel at (3,4) and (7,8)
    const setPx = (x, y) => {
      const i = (y * width + x) * 4;
      data[i] = 60;
      data[i + 1] = 60;
      data[i + 2] = 60;
      data[i + 3] = 255;
    };
    setPx(3, 4);
    setPx(7, 8);
    const bounds = computeInkBounds({ data, width, height });
    expect(bounds.hasTransparency).toBe(true);
    expect(bounds.x).toBe(3);
    expect(bounds.y).toBe(4);
    expect(bounds.width).toBe(5);
    expect(bounds.height).toBe(5);
  });
});
