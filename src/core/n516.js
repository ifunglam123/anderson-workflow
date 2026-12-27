import JSZip from 'jszip';
import { getHktDateParts, sanitizeFilename } from '../core/config.js';
import { getParagraphText, replaceParagraphRange, W_NS } from '../docx/xml-utils.js';

export const N516_PROJECT = {
  schemaVersion: 1,
  projectId: 'n516',
  displayName: 'N516',
  enabledJobs: ['monitoringReport', 'monitoringLetter', 'coverLetter'],
  coverLetter: { template: 'templates/n516-cover-letter-template.docx', refPlaceholder: '{{reference}}' },
  monitoringLetter: { template: 'templates/n516-monitoring-letter.docx' },
};

export const JOB_NAMES = {
  coverLetter: 'Cover letter',
  monitoringLetter: 'Monitoring letter',
  monitoringReport: 'Monitoring report',
};

export function letterName(title, reference, entered, date = getHktDateParts()) {
  const base = entered.trim() || [date.yyyymmdd, 'N516', title, reference].filter(Boolean).join(' ');
  const clean = sanitizeFilename(base.replace(/\.(pdf|docx)$/i, ''));
  if (!clean) throw new Error('Enter a valid output filename.');
  return clean + '.docx';
}

// Operate on the chosen template only. Apply replacements from right to left
// so a token split across formatted Word runs keeps its original offsets.
export async function fillLetter(bytes, fields, referenceLabel) {
  const zip = await JSZip.loadAsync(bytes);
  if (!fields.title.trim()) throw new Error('Enter a title for the letter.');
  if (!zip.file('word/document.xml')) throw new Error('Choose a Word DOCX template.');
  const tokens = new Map(Object.entries(fields).map(([key, text]) => ['{{' + key + '}}', text]));
  if (referenceLabel && referenceLabel !== '{{reference}}') {
    if (tokens.has(referenceLabel)) throw new Error('Choose a different reference marker.');
    tokens.set(referenceLabel, fields.reference);
  }
  const matched = new Set();
  for (const entry of zip.file(/^word\/(document|header\d+|footer\d+)\.xml$/)) {
    const xml = new DOMParser().parseFromString(await entry.async('string'), 'application/xml');
    if (xml.querySelector('parsererror')) throw new Error('Unreadable Word XML in ' + entry.name);
    let changed = false;
    for (const p of xml.getElementsByTagNameNS(W_NS, 'p')) {
      const text = getParagraphText(p);
      const replacements = [];
      for (const [token, value] of tokens) {
        let start = text.indexOf(token);
        while (start !== -1) {
          if (!value.trim()) throw new Error('Supply a value for ' + token + '.');
          replacements.push({ start, end: start + token.length, value });
          matched.add(token);
          start = text.indexOf(token, start + token.length);
        }
      }
      let next = text.length;
      for (const { start, end, value } of replacements.sort((a, b) => b.start - a.start)) {
        if (end > next) throw new Error('Overlapping template markers. Check the reference marker.');
        replaceParagraphRange(p, start, end, value);
        next = start;
        changed = true;
      }
    }
    if (changed) zip.file(entry.name, new XMLSerializer().serializeToString(xml));
  }
  if (!matched.has('{{title}}')) throw new Error('Add {{title}} to the template where the title belongs.');
  if (fields.reference && !matched.has('{{reference}}') && !matched.has(referenceLabel)) {
    throw new Error('Reference marker missing. Enter its exact text or use {{reference}}.');
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export function checkReport(pages, terms) {
  const normalize = text => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const indexed = pages.map(normalize);
  const phrases = [...new Set(terms.split(/\r?\n/).map(t => t.trim()).filter(Boolean))];
  return phrases.map(term => {
    const phrase = normalize(term);
    return {
      term,
      pages: indexed.flatMap((page, index) => page.includes(phrase) ? [index + 1] : []),
    };
  });
}
