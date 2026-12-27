/**
 * Interactive Preview & Adjust modal:
 *  - For PDF signing jobs: shows rendered page, toggles which pages are signed,
 *    lets user drag & resize the signature box, displays already-signed warning (Q5).
 *  - For Cover letters: shows checklist + docx-preview (labeled preview-only).
 */

import { loadPdfDocument, renderPageToCanvas, releaseCanvas } from '../pdf/renderer.js';
import { measureInkDensity } from '../pdf/anchors.js';
import { renderDocxPreview } from '../docx/preview.js';
import { $, escapeHtml } from './dom.js';

export function closePreviewModal() {
  const modal = $('#preview-modal');
  modal.hidden = true;
  $('#preview-modal-body').innerHTML = '';
  $('#preview-modal-footer').innerHTML = '';
}

export async function openPdfAdjustModal({
  title,
  pdfBytes,
  analysis,
  sigInfo,
  previous,
  inkThreshold = 0.015,
  onSavePlacements,
}) {
  const modal = $('#preview-modal');
  const body = $('#preview-modal-body');
  const footer = $('#preview-modal-footer');
  $('#preview-modal-title').textContent = `Preview & Adjust Signature — ${title}`;
  $('#preview-modal-sub').textContent =
    `${analysis.pageCount} page(s) · Flatten at ${analysis.dpi} DPI · Click a signing field to place the signature. Drag to move or resize.`;

  // Working copy of placements
  const working = analysis.pages.map((p) => ({
    pageNumber: p.pageNumber,
    widthPt: p.widthPt,
    heightPt: p.heightPt,
    shouldSign: Boolean(p.placement.shouldSign),
    xPt: p.placement.xPt ?? p.widthPt * 0.3,
    yPt: p.placement.yPt ?? p.heightPt * 0.65,
    sigWidthPt: p.placement.widthPt ?? 80,
    sigHeightPt: p.placement.heightPt ?? 80 * sigInfo.aspectRatio,
    confidence: p.placement.confidence || 'low',
    reason: p.placement.reason || '',
    likelyAlreadySigned: Boolean(p.placement.likelyAlreadySigned),
    inkDensity: p.placement.inkDensity || 0,
  }));

  if (previous) {
    for (const w of working) {
      const saved = previous.find(item => item.pageNumber === w.pageNumber);
      if (saved) Object.assign(w, {
        shouldSign: saved.shouldSign, xPt: saved.xPt, yPt: saved.yPt,
        sigWidthPt: saved.widthPt, sigHeightPt: saved.heightPt,
        confidence: 'manual', reason: 'Previously adjusted position.',
      });
    }
  }
  const reviewIdx = previous ? -1 : analysis.pages.findIndex(page => page.placement.needsManualCheck);
  const firstSignedIdx = working.findIndex(w => w.shouldSign);
  let activePageIdx = reviewIdx >= 0 ? reviewIdx : Math.max(0, firstSignedIdx);

  const pdfDoc = await loadPdfDocument(pdfBytes);

  body.innerHTML = `
    <div class="preview-layout">
      <div class="preview-sidebar" id="preview-pages-list"></div>
      <div>
        <div id="preview-warn-box"></div>
        <div class="canvas-stage">
          <div class="canvas-wrap" id="preview-canvas-wrap">
            <canvas id="preview-canvas"></canvas>
            <div id="sig-overlay" class="sig-overlay-box" hidden>
              <img id="sig-overlay-img" alt="Signature overlay" style="width:100%;height:100%;display:block;pointer-events:none;user-select:none;" />
              <div class="sig-resize-handle" id="sig-resize-handle" title="Resize signature"></div>
            </div>
          </div>
        </div>
        <div class="adjust-controls" id="adjust-controls"></div>
      </div>
    </div>
  `;

  footer.innerHTML = `
    <button type="button" class="btn btn-secondary" id="btn-prev-cancel">Cancel</button>
    <button type="button" class="btn btn-primary" id="btn-prev-apply">Apply placements</button>
  `;

  const sigDataUrl = sigInfo.canvas.toDataURL('image/png');
  $('#sig-overlay-img').src = sigDataUrl;

  let currentRenderedCanvas = null;

  function renderSidebar() {
    const list = $('#preview-pages-list');
    list.innerHTML = working
      .map(
        (w, i) => `
      <button type="button" class="page-thumb-btn ${i === activePageIdx ? 'active' : ''}" data-pidx="${i}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <strong>Page ${w.pageNumber}</strong>
          <span class="status-badge ${w.shouldSign ? (w.likelyAlreadySigned ? 'status-warn' : 'status-accent') : ''}" style="font-size:10.5px;padding:1px 6px;">
            ${w.shouldSign ? (w.likelyAlreadySigned ? 'Check ink' : 'Sign') : (analysis.pages[i].placement.needsManualCheck ? 'Review' : 'Skip')}
          </span>
        </div>
        <span class="muted small">${Math.round(w.widthPt)} × ${Math.round(w.heightPt)} pt</span>
      </button>`
      )
      .join('');

    list.querySelectorAll('.page-thumb-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activePageIdx = Number(btn.dataset.pidx);
        renderActivePage();
      });
    });
  }

  function constrain(w) {
    w.sigWidthPt = Math.min(w.widthPt, w.heightPt / sigInfo.aspectRatio, Math.max(10, w.sigWidthPt));
    w.sigHeightPt = w.sigWidthPt * sigInfo.aspectRatio;
    w.xPt = Math.min(w.widthPt - w.sigWidthPt, Math.max(0, w.xPt));
    w.yPt = Math.min(w.heightPt - w.sigHeightPt, Math.max(0, w.yPt));
  }

  function recheckInk(w) {
    if (!w.shouldSign || !currentRenderedCanvas) return;
    const ctx = currentRenderedCanvas.getContext('2d');
    w.inkDensity = measureInkDensity(ctx, currentRenderedCanvas.width / w.widthPt, {
      xPt: w.xPt, yPt: w.yPt, widthPt: w.sigWidthPt, heightPt: w.sigHeightPt,
    });
    w.likelyAlreadySigned = w.inkDensity >= inkThreshold;
  }

  function syncOverlay(w) {
    constrain(w);
    const overlay = $('#sig-overlay');
    if (!w.shouldSign) {
      overlay.hidden = true;
      return;
    }
    overlay.hidden = false;
    overlay.style.left = (100 * w.xPt / w.widthPt) + '%';
    overlay.style.top = (100 * w.yPt / w.heightPt) + '%';
    overlay.style.width = (100 * w.sigWidthPt / w.widthPt) + '%';
    overlay.style.height = (100 * w.sigHeightPt / w.heightPt) + '%';
  }

  function renderControls(w) {
    const warnBox = $('#preview-warn-box');
    if (w.shouldSign && w.likelyAlreadySigned) {
      warnBox.innerHTML = `
        <div class="inline-warning" style="margin-bottom:10px;">
          <span><strong>Warning:</strong> Dark ink was detected in this signature box (${(w.inkDensity * 100).toFixed(1)}%). This PDF may already be signed — verify before saving.</span>
        </div>`;
    } else if (w.confidence === 'medium' || analysis.pages[w.pageNumber - 1].placement.needsManualCheck) {
      warnBox.innerHTML = `
        <div class="inline-warning" style="margin-bottom:10px;">
          <span>${escapeHtml(w.reason)}</span>
        </div>`;
    } else {
      warnBox.innerHTML = '';
    }

    const controls = $('#adjust-controls');
    controls.innerHTML = `
      <label>
        <input type="checkbox" id="chk-sign-page" ${w.shouldSign ? 'checked' : ''} />
        Sign page ${w.pageNumber}
      </label>
      <label>X (pt): <input type="number" step="0.5" id="inp-x" value="${w.xPt.toFixed(1)}" ${w.shouldSign ? '' : 'disabled'} /></label>
      <label>Y (pt): <input type="number" step="0.5" id="inp-y" value="${w.yPt.toFixed(1)}" ${w.shouldSign ? '' : 'disabled'} /></label>
      <label>Width (pt): <input type="number" step="0.5" id="inp-w" value="${w.sigWidthPt.toFixed(1)}" ${w.shouldSign ? '' : 'disabled'} /></label>
      <span class="muted small">${escapeHtml(w.reason)}</span>
    `;

    $('#chk-sign-page').addEventListener('change', (e) => {
      w.shouldSign = e.target.checked;
      constrain(w);
      recheckInk(w);
      renderSidebar();
      renderControls(w);
      syncOverlay(w);
    });
    const onNumChange = () => {
      w.xPt = Number($('#inp-x').value) || 0;
      w.yPt = Number($('#inp-y').value) || 0;
      const newW = Math.max(10, Number($('#inp-w').value) || 60);
      w.sigWidthPt = newW;
      w.sigHeightPt = newW * sigInfo.aspectRatio;
      syncOverlay(w);
    };
    controls.onchange = event => {
      if (event.target.type !== 'number') return;
      recheckInk(w);
      renderControls(w);
      renderSidebar();
    };
    $('#inp-x').addEventListener('input', onNumChange);
    $('#inp-y').addEventListener('input', onNumChange);
    $('#inp-w').addEventListener('input', onNumChange);
  }

  let renderVersion = 0;

  async function renderActivePage() {
    const version = ++renderVersion;
    $('#sig-overlay').hidden = true;
    $('#preview-canvas').style.visibility = 'hidden';
    $('#btn-prev-apply').disabled = true;
    $('#adjust-controls').replaceChildren();
    renderSidebar();
    const w = working[activePageIdx];
    const targetDpi = Math.min(144, 72 * 2300 / Math.max(w.widthPt, w.heightPt));
    const rendered = await renderPageToCanvas(pdfDoc, w.pageNumber, targetDpi);

    if (version !== renderVersion) return releaseCanvas(rendered.canvas);
    if (currentRenderedCanvas) releaseCanvas(currentRenderedCanvas);
    currentRenderedCanvas = rendered.canvas;

    const canvas = $('#preview-canvas');
    const maxDisplayW = 740;
    const fitRatio = Math.min(1, maxDisplayW / rendered.canvas.width);
    canvas.width = Math.round(rendered.canvas.width * fitRatio);
    canvas.height = Math.round(rendered.canvas.height * fitRatio);
    const ctx = canvas.getContext('2d');
    canvas.style.visibility = 'visible';
    $('#btn-prev-apply').disabled = false;
    ctx.drawImage(rendered.canvas, 0, 0, canvas.width, canvas.height);

    renderControls(w);
    syncOverlay(w);
  }

  // Drag / resize in page coordinates, including when the preview is scaled.
  const overlay = $('#sig-overlay');
  const handle = $('#sig-resize-handle');
  let dragMode = null;
  let startPointer = { x: 0, y: 0 };
  let startRect = { xPt: 0, yPt: 0, sigWidthPt: 0 };

  $('#preview-canvas').addEventListener('click', (event) => {
    const w = working[activePageIdx];
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    w.shouldSign = true;
    w.xPt = (event.clientX - rect.left) * w.widthPt / rect.width - w.sigWidthPt / 2;
    w.yPt = (event.clientY - rect.top) * w.heightPt / rect.height - w.sigHeightPt / 2;
    syncOverlay(w);
    recheckInk(w);
    renderControls(w);
    renderSidebar();
  });

  overlay.addEventListener('pointerdown', (e) => {
    const w = working[activePageIdx];
    if (!w.shouldSign) return;
    dragMode = e.target === handle ? 'resize' : 'move';
    startPointer = { x: e.clientX, y: e.clientY };
    startRect = { xPt: w.xPt, yPt: w.yPt, sigWidthPt: w.sigWidthPt };
    overlay.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  overlay.addEventListener('pointermove', (e) => {
    if (!dragMode) return;
    const w = working[activePageIdx];
    const bounds = $('#preview-canvas').getBoundingClientRect();
    const dxPt = (e.clientX - startPointer.x) * w.widthPt / bounds.width;
    const dyPt = (e.clientY - startPointer.y) * w.heightPt / bounds.height;
    if (dragMode === 'move') {
      w.xPt = Math.max(0, Math.min(w.widthPt - w.sigWidthPt, startRect.xPt + dxPt));
      w.yPt = Math.max(0, Math.min(w.heightPt - w.sigHeightPt, startRect.yPt + dyPt));
    } else if (dragMode === 'resize') {
      const nextW = Math.max(20, Math.min(w.widthPt * 0.6, startRect.sigWidthPt + dxPt));
      w.sigWidthPt = nextW;
      w.sigHeightPt = nextW * sigInfo.aspectRatio;
    }
    syncOverlay(w);
    const ix = $('#inp-x');
    const iy = $('#inp-y');
    const iw = $('#inp-w');
    if (ix) ix.value = w.xPt.toFixed(1);
    if (iy) iy.value = w.yPt.toFixed(1);
    if (iw) iw.value = w.sigWidthPt.toFixed(1);
  });

  overlay.addEventListener('pointerup', () => {
    dragMode = null;
    const w = working[activePageIdx];
    recheckInk(w);
    renderControls(w);
    renderSidebar();
  });

  const cleanupAndClose = async () => {
    renderVersion++;
    if (currentRenderedCanvas) releaseCanvas(currentRenderedCanvas);
    await pdfDoc.destroy().catch(() => {});
    closePreviewModal();
  };

  $('#btn-prev-cancel').onclick = cleanupAndClose;
  $('#btn-preview-close').onclick = cleanupAndClose;
  $('#btn-prev-apply').onclick = async () => {
    if (!working.some(w => w.shouldSign)) {
      $('#preview-warn-box').textContent = 'Select a page and click the signing field to place the signature.';
      return;
    }
    const skipped = working.filter((w, i) => analysis.pages[i].placement.needsManualCheck && !w.shouldSign);
    if (skipped.length && !window.confirm('Skip unconfirmed pages ' + skipped.map(w => w.pageNumber).join(', ') + '?')) return;
    working.forEach(constrain);
    recheckInk(working[activePageIdx]);
    onSavePlacements(
      working.map((w) => ({
        pageNumber: w.pageNumber,
        shouldSign: w.shouldSign,
        xPt: w.xPt,
        yPt: w.yPt,
        widthPt: w.sigWidthPt,
        heightPt: w.sigHeightPt,
        likelyAlreadySigned: w.likelyAlreadySigned,
      }))
    );
    await cleanupAndClose();
  };

  modal.hidden = false;
  await renderActivePage();
}

export async function openDocxPreviewModal({ filename, docxBytes, inspected, stage }) {
  const modal = $('#preview-modal');
  const body = $('#preview-modal-body');
  const footer = $('#preview-modal-footer');
  $('#preview-modal-title').textContent = `Cover Letter Preview — ${filename}`;
  $('#preview-modal-sub').textContent =
    'Preview only — exact pagination and font metrics come from Microsoft Word.';

  body.innerHTML = `
    <div class="docx-checklist">
      <div class="check-card"><strong>Our Ref No.</strong><span>${escapeHtml(inspected.ourRef || '—')}</span></div>
      <div class="check-card"><strong>Date</strong><span>${escapeHtml(inspected.date || '—')}</span></div>
      <div class="check-card"><strong>Re: Title</strong><span>${escapeHtml(inspected.reTitle || '—')}</span></div>
      <div class="check-card"><strong>Item 1)</strong><span>${escapeHtml(inspected.itemTitle || '—')}</span></div>
    </div>
    ${
      stage === 2
        ? `<div class="word-note" style="margin-bottom:10px;">The final PDF is generated locally. For exact Word pagination, export the DOCX from Microsoft Word.</div>`
        : ''
    }
    <div class="docx-preview-wrap" id="docx-preview-container">
      <div class="muted small">Rendering preview…</div>
    </div>
  `;

  footer.innerHTML = `<button type="button" class="btn btn-primary" id="btn-prev-ok">Close</button>`;
  $('#btn-prev-ok').onclick = closePreviewModal;
  $('#btn-preview-close').onclick = closePreviewModal;

  modal.hidden = false;
  try {
    await renderDocxPreview(docxBytes, $('#docx-preview-container'));
  } catch (err) {
    $('#docx-preview-container').innerHTML = `<div class="inline-warning">Preview could not be rendered: ${escapeHtml(err.message)}. The .docx file itself is unaffected.</div>`;
  }
}
