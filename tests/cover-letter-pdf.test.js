import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { PDFDocument, PDFName } from 'pdf-lib';
import { DEFAULT_ANDERSON_PROJECT } from '../src/core/config.js';
import { docxToPdfBytes, replaceDocxExtWithPdf } from '../src/docx/to-pdf.js';

async function makeLetter(paragraphs, zip = new JSZip()) {
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>${paragraphs}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body>
  </w:document>`);
  return zip.generateAsync({ type: 'uint8array' });
}

describe('Final cover letter', () => {
  it('generates both final formats locally', () => {
    expect(DEFAULT_ANDERSON_PROJECT.coverLetter).toMatchObject({
      stage1Outputs: ['docx'], stage2Outputs: ['docx', 'pdf'], pdfBy: 'browser-auto',
    });
  });

  it('keeps the same base name on rename', () => {
    expect(replaceDocxExtWithPdf('20261201 Rev. A.DOCX')).toBe('20261201 Rev. A.pdf');
    expect(replaceDocxExtWithPdf('Letter')).toBe('Letter.pdf');
  });

  it('writes a readable A4 PDF with a formatted title and numbered enclosure', async () => {
    const bytes = await docxToPdfBytes(await makeLetter(`
      <w:p><w:r><w:rPr><w:b/><w:u w:val="single"/></w:rPr><w:t>Re: A &amp; B</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>A &amp; B</w:t></w:r></w:p>`));
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getPage(0).getWidth()).toBeCloseTo(595.3);
    expect(pdf.getPage(0).getHeight()).toBeCloseTo(841.9);
  });

  it('embeds local header images and flags unsupported characters in table cells', async () => {
    const zip = new JSZip();
    zip.file('word/header1.xml', `<w:hdr><w:p><w:r><w:drawing>
      <wp:extent cx="127000" cy="127000"/><a:blip r:embed="rId2"/>
    </w:drawing></w:r></w:p></w:hdr>`);
    zip.file('word/_rels/header1.xml.rels', '<Relationships><Relationship Id="rId2" Target="media/example.png"/></Relationships>');
    zip.file('word/media/example.png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', { base64: true });
    const letter = await makeLetter(`<w:tbl><w:tr>
      <w:tc><w:p><w:r><w:t>Ref</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>&#x6587;</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>`, zip);
    const missing = new Set();
    const pdf = await PDFDocument.load(await docxToPdfBytes(letter, { missing }));
    const resources = pdf.getPage(0).node.Resources();
    expect(resources.lookup(PDFName.of('XObject')).keys()).toHaveLength(1);
    expect([...missing]).toEqual([String.fromCodePoint(0x6587)]);
  });

  it('continues long letters onto new pages', async () => {
    const bytes = await makeLetter('<w:p><w:r><w:t>Enclosure</w:t></w:r></w:p>'.repeat(100));
    const pdf = await PDFDocument.load(await docxToPdfBytes(bytes));
    expect(pdf.getPageCount()).toBe(3);
  });
});
