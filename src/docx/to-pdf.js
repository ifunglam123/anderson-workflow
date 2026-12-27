import JSZip from 'jszip';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export function replaceDocxExtWithPdf(name) {
  return name.replace(/\.docx$/i, '') + '.pdf';
}

// WordprocessingML parts only. Ignore formatting whitespace outside w:t elements.
function parsePart(xml) {
  const decode = (text) => text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, key) => {
    if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16));
    if (key.startsWith('#')) return String.fromCodePoint(Number(key.slice(1)));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[key];
  });
  const root = { children: [] };
  const stack = [root];
  for (const [token] of xml.matchAll(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g)) {
    const parent = stack.at(-1);
    if (token.startsWith('</')) {
      stack.pop();
    } else if (!token.startsWith('<')) {
      if (parent.name === 't') parent.text += decode(token);
    } else if (!/^<[?!]/.test(token)) {
      const name = token.match(/^<(?:[\w.-]+:)?([\w.-]+)/)[1];
      const attrs = {};
      for (const [, key, , raw] of token.matchAll(/(?:[\w.-]+:)?([\w.-]+)=(["'])(.*?)\2/g)) {
        attrs[key] = decode(raw);
      }
      const node = { name, attrs, children: [], text: '' };
      parent.children.push(node);
      if (!token.endsWith('/>')) stack.push(node);
    }
  }
  return root.children[0];
}

const child = (node, name) => node?.children.find(item => item.name === name);
const value = (node, name) => child(node, name)?.attrs.val;
function* descendants(node) {
  for (const item of node.children) {
    yield item;
    yield* descendants(item);
  }
}

function runStyle(properties, inherited = {}) {
  const style = { ...inherited };
  for (const key of ['b', 'i', 'u']) {
    if (child(properties, key)) style[key] = !['0', 'false', 'none'].includes(value(properties, key));
  }
  const size = Number(value(properties, 'sz')) / 2;
  if (size > 0) style.size = size;
  const color = value(properties, 'color');
  if (/^[a-f\d]{6}$/i.test(color)) {
    style.color = rgb(...color.match(/../g).map(hex => parseInt(hex, 16) / 255));
  }
  return style;
}

export async function docxToPdfBytes(bytes, { missing = new Set() } = {}) {
  const zip = await JSZip.loadAsync(bytes);
  const readPart = async path => {
    const entry = zip.file(path);
    return entry && parsePart(await entry.async('string'));
  };
  const body = child(await readPart('word/document.xml'), 'body');
  if (!body) throw new Error('Missing Word document body.');
  const section = child(body, 'sectPr');
  const size = child(section, 'pgSz')?.attrs;
  const margins = child(section, 'pgMar')?.attrs;
  const width = size?.w / 20 || 595.28;
  const height = size?.h / 20 || 841.89;
  const margin = (key, fallback = 72) => Number(margins?.[key] ?? fallback * 20) / 20;
  const left = margin('left');
  const right = width - margin('right');
  if (right <= left || height <= margin('bottom') + margin('top')) {
    throw new Error('Invalid page margins.');
  }

  const pdf = await PDFDocument.create();
  const fonts = await Promise.all([
    StandardFonts.TimesRoman, StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic,
  ].map(name => pdf.embedFont(name)));
  const supported = new Set(fonts[0].getCharacterSet());
  const styles = await readPart('word/styles.xml');
  const normal = styles?.children.find(s => s.attrs.styleId === 'Normal');
  const defaults = runStyle(child(normal, 'rPr'), { size: 12, color: rgb(0, 0, 0) });
  const numbers = new Map();

  async function loadPart(path, root) {
    const rels = await readPart('word/_rels/' + path + '.rels');
    const images = new Map();
    const blocks = [];
    for (const node of root.children) {
      if (node.name === 'tbl') {
        const grid = child(node, 'tblGrid')?.children.map(col => Number(col.attrs.w)) || [];
        for (const row of node.children.filter(item => item.name === 'tr')) {
          const cells = [];
          let column = 0;
          for (const cell of row.children.filter(item => item.name === 'tc')) {
            const span = Number(value(child(cell, 'tcPr'), 'gridSpan')) || 1;
            const weight = grid.slice(column, column + span).reduce((sum, n) => sum + n, 0) || 1;
            cells.push({ weight, content: await loadPart(path, cell) });
            column += span;
          }
          blocks.push({ cells });
        }
        continue;
      }
      if (node.name !== 'p') continue;
      const paragraph = node;
      const props = child(paragraph, 'pPr');
      const spacing = child(props, 'spacing')?.attrs;
      const indent = child(props, 'ind')?.attrs;
      const align = value(props, 'jc');
      const style = styles?.children.find(s => s.attrs.styleId === value(props, 'pStyle'));
      const base = runStyle(child(style, 'rPr'), defaults);
      const items = [];
      const numId = value(child(props, 'numPr'), 'numId');
      if (numId && numId !== '0') {
        numbers.set(numId, (numbers.get(numId) || 0) + 1);
        items.push({ ...base, text: numbers.get(numId) + ') ' });
      }
      for (const run of descendants(paragraph)) {
        if (run.name !== 'r') continue;
        const format = runStyle(child(run, 'rPr'), base);
        for (const part of run.children) {
          if (part.name === 't') items.push({ ...format, text: part.text });
          if (part.name === 'tab') items.push({ ...format, text: '    ' });
          if (part.name === 'br' || part.name === 'cr') items.push({ break: part.attrs.type || 'line' });
          if (part.name !== 'drawing') continue;
          const drawing = [...descendants(part)];
          const id = drawing.find(item => item.name === 'blip')?.attrs.embed;
          const rel = rels?.children.find(item => item.attrs.Id === id)?.attrs;
          if (!rel || rel.TargetMode === 'External') continue;
          const target = rel.Target.replace(/^\/?word\/|^\.\//, '');
          const file = zip.file('word/' + target);
          if (!file) continue;
          if (!images.has(id)) {
            const data = await file.async('uint8array');
            images.set(id, data[0] === 137 ? await pdf.embedPng(data) : await pdf.embedJpg(data));
          }
          const image = images.get(id);
          const extent = drawing.find(item => item.name === 'extent')?.attrs;
          const w = extent?.cx / 12700 || image.width;
          const h = extent?.cy / 12700 || image.height;
          const scale = Math.min(1, (right - left) / w, (height - margin('bottom') - margin('top')) / h);
          items.push({ image, width: w * scale, height: h * scale });
        }
      }
      blocks.push({ items, align, indent, spacing, pageBreak: !!child(props, 'pageBreakBefore') });
    }
    return blocks;
  }

  const rels = await readPart('word/_rels/document.xml.rels');
  async function loadBand(type) {
    const refs = section?.children.filter(item => item.name === type + 'Reference') || [];
    const ref = refs.find(item => item.attrs.type === 'default') || refs[0];
    const target = rels?.children.find(item => item.attrs.Id === ref?.attrs.id)?.attrs.Target;
    const path = target?.replace(/^\/?word\//, '') || type + '1.xml';
    const part = await readPart('word/' + path);
    return part ? loadPart(path, part) : [];
  }

  const header = await loadBand('header');
  const footer = await loadBand('footer');
  const content = await loadPart('document.xml', body);
  let page;
  let y;
  function nextPage() {
    page = pdf.addPage([width, height]);
    y = height - margin('header', 32);
    draw(header, false);
    const top = Math.min(y, height - margin('top'));
    y = margin('footer', 32) + 14;
    draw(footer, false);
    y = top;
  }

  function draw(blocks, paginate, xMin = left, xMax = right) {
    for (const block of blocks) {
      if (block.cells) {
        const total = block.cells.reduce((sum, cell) => sum + cell.weight, 0);
        let x = xMin;
        let top = y;
        let bottom = y;
        for (const cell of block.cells) {
          const cellWidth = (xMax - xMin) * cell.weight / total;
          y = top;
          const before = page;
          draw(cell.content, paginate, x + 3, x + cellWidth - 3);
          if (before !== page) {
            top = height - margin('top');
            bottom = top;
          }
          bottom = Math.min(bottom, y);
          x += cellWidth;
        }
        y = bottom;
        continue;
      }
      if (paginate && block.pageBreak && y < height - margin('top')) nextPage();
      y -= (block.spacing?.before || 0) / 20;
      const start = xMin + (block.indent?.left || 0) / 20;
      const available = Math.max(1, xMax - start - (block.indent?.right || 0) / 20);
      let line = [];
      let used = 0;
      function flush() {
        const lineHeight = line.length ? Math.max(...line.map(item => item.height)) : defaults.size * 1.2;
        const leading = block.spacing?.lineRule === 'exact' ? block.spacing.line / 20
          : lineHeight * (block.spacing?.line || 240) / 240;
        const advance = Math.max(leading, ...line.filter(item => item.image).map(item => item.height));
        if (paginate && y - advance < margin('bottom')) nextPage();
        y -= advance;
        let x = start;
        if (block.align === 'center') x += (available - used) / 2;
        if (block.align === 'right' || block.align === 'end') x += available - used;
        for (const item of line) {
          if (item.image) page.drawImage(item.image, { x, y, width: item.width, height: item.height });
          else {
            const { font, size, color } = item;
            page.drawText(item.text, { x, y, font, size, color });
            if (item.u) page.drawLine({ start: { x, y: y - 1.5 }, end: { x: x + item.width, y: y - 1.5 }, color, thickness: 0.6 });
          }
          x += item.width;
        }
        line = [];
        used = 0;
      }
      for (const item of block.items) {
        if (item.break) {
          if (line.length || item.break !== 'page') flush();
          if (paginate && item.break === 'page') nextPage();
        } else if (item.image) {
          if (line.length && used + item.width > available) flush();
          line.push(item);
          used += item.width;
        } else {
          const font = fonts[Number(!!item.b) + 2 * Number(!!item.i)];
          const safe = Array.from(item.text, c => {
            if (supported.has(c.codePointAt(0))) return c;
            missing.add(c);
            return '?';
          }).join('');
          for (const word of safe.match(/\s+|\S+/g) || []) {
            const wordWidth = font.widthOfTextAtSize(word, item.size);
            if (used + wordWidth > available && line.length) {
              flush();
              if (!word.trim()) continue;
            }
            for (const text of wordWidth > available ? Array.from(word) : [word]) {
              const width = font.widthOfTextAtSize(text, item.size);
              if (used + width > available && line.length) flush();
              line.push({ ...item, text, font, width, height: item.size * 1.2 });
              used += width;
            }
          }
        }
      }
      if (line.length || !block.items.length) flush();
      y -= (block.spacing?.after || 0) / 20;
    }
  }
  nextPage();
  draw(content, true);
  return pdf.save();
}
