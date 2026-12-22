/**
 * Anderson Workflow System — Main browser application entry point.
 * Zero backend, zero AI, zero external network calls, no installation required.
 */

import {
  DEFAULT_ANDERSON_PROJECT,
  JOB_LABELS,
  ensurePdfExtension,
  getHktDateParts,
} from './core/config.js';
import { generateId, sha256Hex } from './core/hash.js';
import {
  addHistoryEntry,
  addQueueItem,
  deleteQueueItem,
  findHistoryByHash,
  getMeta,
  getProjectFile,
  listHistory,
  listProjects,
  listQueue,
  requestPersistentStorage,
  saveProject,
  setMeta,
  updateQueueItemsOrder,
} from './core/storage.js';
import {
  buildSetupPackBlob,
  exportFullBackupBlob,
  importSetupPack,
  restoreFullBackup,
} from './core/pack.js';
import {
  downloadBatchAsZip,
  getDirectoryName,
  pickOutputDirectory,
  saveFile,
  triggerBrowserDownload,
} from './core/save.js';
import { classifyPdfFromText, classifyTextBatch, expandRefNumbers } from './classify/classify.js';
import { runOcrOnCanvas } from './classify/ocr.js';
import {
  applyStage2Ref,
  createStage1Draft,
  inspectCoverLetterDocx,
} from './docx/cover-letter.js';
import {
  extractPageTextItems,
  loadPdfDocument,
  releaseCanvas,
  renderPageToCanvas,
} from './pdf/renderer.js';
import { prepareSignatureCanvas } from './pdf/signature.js';
import { analyzePdfForSigning, signAndFlattenPdf } from './pdf/signer.js';
import { checkCoverLetter, checkSignedPdf } from './pdf/checks.js';
import { $, escapeHtml, showToast } from './ui/dom.js';
import { openDocxPreviewModal, openPdfAdjustModal } from './ui/preview-modal.js';

const state = {
  projects: [],
  activeProject: null,
  queue: [],
  items: [], // Pending intake items (files + text lines)
  results: [], // Completed outputs ready to save
  history: [],
  sigCache: new Map(), // projectId -> sigInfo
  pendingAssign: null, // { numbers, pairs }
};

function getProject() {
  return state.activeProject || DEFAULT_ANDERSON_PROJECT;
}

async function getSignatureInfo(project) {
  const pid = project.projectId;
  if (state.sigCache.has(pid)) return state.sigCache.get(pid);
  const sigRec = await getProjectFile(pid, project.signing.signature);
  if (!sigRec) {
    throw new Error(
      `Signature file "${project.signing.signature}" is missing. Import your setup pack in Setup & Backup.`
    );
  }
  const info = await prepareSignatureCanvas(sigRec.data);
  state.sigCache.set(pid, info);
  return info;
}

async function getTemplateBytes(project) {
  const rec = await getProjectFile(project.projectId, project.coverLetter.template);
  if (!rec) {
    throw new Error(
      `Cover letter template "${project.coverLetter.template}" is missing. Import your setup pack in Setup & Backup.`
    );
  }
  return rec.data;
}

async function hasRequiredAssets(project) {
  if (!project) return false;
  const tpl = await getProjectFile(project.projectId, project.coverLetter.template);
  const sig = await getProjectFile(project.projectId, project.signing.signature);
  return Boolean(tpl && sig);
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

async function init() {
  $('#hkt-today').textContent = getHktDateParts().display;

  await requestPersistentStorage();

  // Register transparent offline service worker when served over http(s)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker
      .register('./sw.js')
      .then(() => {
        $('#offline-pill').hidden = false;
      })
      .catch(() => {
        // Ignore if blocked by corporate policy
      });
  }

  await reloadProjectsAndState();
  bindEvents();
}

async function reloadProjectsAndState() {
  state.projects = await listProjects();
  if (state.projects.length === 0) {
    state.activeProject = DEFAULT_ANDERSON_PROJECT;
  } else {
    const savedId = await getMeta('activeProjectId');
    state.activeProject =
      state.projects.find((p) => p.projectId === savedId) || state.projects[0];
  }

  renderProjectSwitcher();
  const ready = await hasRequiredAssets(state.activeProject);
  $('#setup-banner').hidden = ready;

  state.queue = await listQueue(getProject().projectId);
  state.history = await listHistory(getProject().projectId);
  renderQueue();
  renderItems();
  renderResults();
}

function renderProjectSwitcher() {
  const select = $('#project-select');
  const list = state.projects.length > 0 ? state.projects : [DEFAULT_ANDERSON_PROJECT];
  select.innerHTML = list
    .map(
      (p) =>
        `<option value="${escapeHtml(p.projectId)}" ${p.projectId === getProject().projectId ? 'selected' : ''}>${escapeHtml(p.displayName)}</option>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Intake & Classification
// ---------------------------------------------------------------------------

async function handlePdfFiles(fileList) {
  const files = Array.from(fileList).filter((f) => f.name.toLowerCase().endsWith('.pdf'));
  if (files.length === 0) {
    showToast('Please select PDF files.', 'error');
    return;
  }

  for (const file of files) {
    const id = generateId();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    const dupMatches = await findHistoryByHash(hash, getProject().projectId);

    const item = {
      id,
      source: 'pdf',
      inputName: file.name,
      outputFilename: file.name,
      bytes,
      hash,
      duplicateOf: dupMatches[0] || null,
      detectedType: 'unsure',
      userType: 'unsure',
      manualOverride: false,
      reason: 'Analyzing PDF…',
      usedOcr: false,
      status: 'classifying',
      analysis: null,
      customPlacements: null,
    };
    state.items.push(item);
    renderItems();

    // Classify asynchronously
    try {
      const pdfDoc = await loadPdfDocument(bytes);
      const pageCount = pdfDoc.numPages;
      const pagesToRead = Math.min(2, pageCount);
      let combinedText = '';
      let firstPageSize = null;
      for (let p = 1; p <= pagesToRead; p++) {
        const info = await extractPageTextItems(pdfDoc, p);
        if (p === 1) firstPageSize = { width: info.widthPt, height: info.heightPt };
        combinedText += ' ' + info.fullText;
      }

      let cls = classifyPdfFromText(combinedText, pageCount, firstPageSize);
      if (cls.detectedType === 'unsure' && combinedText.trim().length < 40) {
        item.reason = 'Image-only PDF — running local OCR…';
        renderItems();
        let ocrText = '';
        for (let p = 1; p <= pagesToRead; p++) {
          const rendered = await renderPageToCanvas(pdfDoc, p, 150);
          try {
            const res = await runOcrOnCanvas(rendered.canvas);
            ocrText += ' ' + res.text;
          } finally {
            releaseCanvas(rendered.canvas);
          }
        }
        cls = classifyPdfFromText(ocrText, pageCount, firstPageSize);
        item.usedOcr = true;
      }
      await pdfDoc.destroy();

      item.detectedType = cls.detectedType;
      item.userType = cls.detectedType === 'notInputCoverLetter' ? 'ignore' : cls.detectedType;
      item.reason = cls.reason + (item.usedOcr ? ' (via local OCR)' : '');
      item.status = 'ready';
    } catch (err) {
      item.detectedType = 'unsure';
      item.userType = 'unsure';
      item.reason = `Could not inspect PDF: ${err.message}`;
      item.status = 'ready';
    }
    renderItems();
  }
}

function handlePastedText() {
  const ta = $('#paste-input');
  const raw = ta.value.trim();
  if (!raw) return;

  const classified = classifyTextBatch(raw, getProject());
  for (const c of classified) {
    state.items.push({
      id: generateId(),
      source: 'text',
      inputName: c.rawInput,
      outputFilename: c.outputFilename || '',
      rawInput: c.rawInput,
      title: c.title || '',
      issueDate: c.issueDate || '',
      issueDateDisplay: c.issueDateDisplay || '',
      refInput: c.refInput || '',
      refNumber: c.refNumber || '',
      refNumbers: c.refNumbers || [],
      detectedType: c.detectedType,
      userType: c.detectedType,
      manualOverride: false,
      reason: c.reason,
      status: 'ready',
    });
  }
  ta.value = '';
  renderItems();
}

// ---------------------------------------------------------------------------
// Rendering Items, Queue, Results
// ---------------------------------------------------------------------------

function renderItems() {
  const list = $('#items-list');
  const countEl = $('#items-count');
  const processBtn = $('#btn-process-all');
  const clearBtn = $('#btn-clear-items');

  countEl.textContent = state.items.length ? `(${state.items.length})` : '';
  clearBtn.disabled = state.items.length === 0;
  processBtn.disabled = !state.items.some(
    (i) => i.status === 'ready' && i.userType !== 'ignore' && i.userType !== 'unsure'
  );

  if (state.items.length === 0) {
    list.innerHTML = `<div class="empty-state"><p>No items queued yet. Drop PDF files or paste submission titles / reference numbers above.</p></div>`;
    return;
  }

  const optionsHtml = (selected) =>
    Object.entries(JOB_LABELS)
      .filter(([k]) => k !== 'notInputCoverLetter')
      .map(
        ([k, label]) =>
          `<option value="${k}" ${selected === k ? 'selected' : ''}>${escapeHtml(label)}</option>`
      )
      .join('');

  list.innerHTML = state.items
    .map((item) => {
      const badgeClass =
        item.status === 'classifying'
          ? 'status-accent'
          : item.userType === 'unsure'
            ? 'status-warn'
            : item.userType === 'ignore'
              ? ''
              : 'status-safe';

      const isPdf = item.source === 'pdf';
      const isSigningJob = ['designDrawing', 'checkCert', 'iceCert'].includes(item.userType);
      const dupHtml = item.duplicateOf
        ? `<div class="inline-warning">
             <span><strong>Duplicate:</strong> This file was already processed on ${escapeHtml(item.duplicateOf.timestampHkt)} as <code>${escapeHtml(item.duplicateOf.outputName)}</code>.</span>
             <button type="button" class="btn btn-secondary btn-sm" data-action="ignore-item" data-id="${item.id}">Ignore</button>
           </div>`
        : '';

      const warnNotInput =
        item.detectedType === 'notInputCoverLetter' && item.userType === 'ignore'
          ? `<div class="inline-warning"><span>${escapeHtml(item.reason)}</span></div>`
          : '';

      return `
        <div class="item-row" data-id="${item.id}">
          <div class="item-top">
            <div class="item-title-block">
              <div class="item-name">${escapeHtml(item.inputName)}</div>
              <div class="item-meta">
                <span class="status-badge ${badgeClass}">${item.status === 'classifying' ? 'Analyzing…' : escapeHtml(item.userType === 'unsure' ? 'Needs selection' : item.userType === 'ignore' ? 'Ignored' : 'Ready')}</span>
                <span>${escapeHtml(item.reason)}</span>
              </div>
            </div>
            <div class="item-controls">
              <select class="select select-compact" data-action="change-type" data-id="${item.id}" aria-label="Document type">
                ${optionsHtml(item.userType)}
              </select>
              ${
                isPdf && isSigningJob
                  ? `<button type="button" class="btn btn-secondary btn-sm" data-action="preview-item" data-id="${item.id}">Preview / Adjust</button>`
                  : ''
              }
              <button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove-item" data-id="${item.id}" title="Remove item">✕</button>
            </div>
          </div>
          ${dupHtml}
          ${warnNotInput}
          ${
            (isPdf && isSigningJob) ||
            item.userType === 'coverLetterStage1' ||
            item.userType === 'coverLetterCombined'
              ? `<div class="item-filename-row">
                   <label for="out-${item.id}">Output name:</label>
                   <input id="out-${item.id}" type="text" class="input" data-action="edit-filename" data-id="${item.id}" value="${escapeHtml(item.outputFilename)}" />
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('[data-action="change-type"]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const item = state.items.find((x) => x.id === sel.dataset.id);
      if (!item) return;
      item.userType = e.target.value;
      item.manualOverride = item.userType !== item.detectedType;
      item.analysis = null;
      item.customPlacements = null;
      renderItems();
    });
  });

  list.querySelectorAll('[data-action="edit-filename"]').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const item = state.items.find((x) => x.id === inp.dataset.id);
      if (!item) return;
      const val = e.target.value.trim();
      item.outputFilename =
        item.source === 'pdf' ? ensurePdfExtension(val) : val.endsWith('.docx') ? val : `${val}.docx`;
      e.target.value = item.outputFilename;
    });
  });

  list.querySelectorAll('[data-action="remove-item"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.items = state.items.filter((x) => x.id !== btn.dataset.id);
      renderItems();
    });
  });

  list.querySelectorAll('[data-action="ignore-item"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.items.find((x) => x.id === btn.dataset.id);
      if (item) {
        item.userType = 'ignore';
        renderItems();
      }
    });
  });

  list.querySelectorAll('[data-action="preview-item"]').forEach((btn) => {
    btn.addEventListener('click', () => previewPdfItem(btn.dataset.id));
  });
}

async function previewPdfItem(id) {
  const item = state.items.find((x) => x.id === id);
  if (!item) return;
  try {
    const project = getProject();
    const sigInfo = await getSignatureInfo(project);
    if (!item.analysis) {
      showToast('Detecting signature anchor…');
      item.analysis = await analyzePdfForSigning({
        pdfBytes: item.bytes,
        jobType: item.userType,
        sigInfo,
        projectConfig: project,
      });
    }
    await openPdfAdjustModal({
      title: item.outputFilename,
      pdfBytes: item.bytes,
      analysis: item.analysis,
      sigInfo,
      onSavePlacements: (placements) => {
        item.customPlacements = placements;
        showToast('Signature placement updated.', 'success');
      },
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderQueue() {
  const el = $('#queue-list');
  $('#queue-count').textContent = state.queue.length;
  if (state.queue.length === 0) {
    el.innerHTML = `<div class="empty-state"><p>No drafts are waiting for a reference number.</p></div>`;
    return;
  }

  el.innerHTML = state.queue
    .map(
      (q, idx) => `
      <div class="queue-item" data-qid="${q.id}">
        <div class="queue-item-head">
          <span class="queue-pos">#${idx + 1}</span>
          <div class="queue-item-title">${escapeHtml(q.title)}</div>
        </div>
        <div class="queue-item-meta">
          <span>${escapeHtml(q.issueDateDisplay || q.issueDate)}</span>
          <div class="btn-group">
            <button type="button" class="btn btn-ghost btn-sm" data-qact="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move up">↑</button>
            <button type="button" class="btn btn-ghost btn-sm" data-qact="down" data-idx="${idx}" ${idx === state.queue.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
            <button type="button" class="btn btn-ghost btn-sm" data-qact="dl" data-id="${q.id}" title="Download draft .docx">↓.docx</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-qact="rm" data-id="${q.id}" title="Remove draft">✕</button>
          </div>
        </div>
      </div>`
    )
    .join('');

  el.querySelectorAll('[data-qact="up"]').forEach((btn) =>
    btn.addEventListener('click', () => moveQueueItem(Number(btn.dataset.idx), -1))
  );
  el.querySelectorAll('[data-qact="down"]').forEach((btn) =>
    btn.addEventListener('click', () => moveQueueItem(Number(btn.dataset.idx), 1))
  );
  el.querySelectorAll('[data-qact="dl"]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const q = state.queue.find((x) => x.id === btn.dataset.id);
      if (q) {
        await saveFile(
          q.filename,
          q.docxBytes,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
      }
    })
  );
  el.querySelectorAll('[data-qact="rm"]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      await deleteQueueItem(btn.dataset.id);
      state.queue = await listQueue(getProject().projectId);
      renderQueue();
    })
  );
}

async function moveQueueItem(idx, delta) {
  const next = idx + delta;
  if (next < 0 || next >= state.queue.length) return;
  const copy = [...state.queue];
  const [moved] = copy.splice(idx, 1);
  copy.splice(next, 0, moved);
  await updateQueueItemsOrder(copy);
  state.queue = await listQueue(getProject().projectId);
  renderQueue();
}

function renderResults() {
  const panel = $('#results-panel');
  const list = $('#results-list');
  if (state.results.length === 0) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const folderName = getDirectoryName();
  $('#btn-pick-folder').textContent = folderName ? `Folder: ${folderName}` : 'Choose folder…';

  list.innerHTML = state.results
    .map(
      (r) => `
      <div class="result-row">
        <div class="item-top">
          <div class="item-title-block">
            <div class="item-name">${escapeHtml(r.filename)}</div>
            <div class="item-meta">
              <span class="status-badge ${r.passed ? 'status-safe' : 'status-warn'}">${r.passed ? 'Checks passed' : 'Review checks'}</span>
              <span>${escapeHtml(r.summary)}</span>
            </div>
          </div>
          <div class="item-controls">
            ${
              r.kind === 'docx'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-ract="preview" data-id="${r.id}">Preview</button>`
                : ''
            }
            <button type="button" class="btn btn-primary btn-sm" data-ract="save" data-id="${r.id}">Save</button>
          </div>
        </div>
        ${
          r.stage === 2
            ? `<div class="word-note">Final .docx ready — open in Microsoft Word and choose <strong>File &gt; Save As &gt; PDF</strong> keeping the same base name.</div>`
            : ''
        }
        <div class="checks-row">
          ${r.checks
            .map(
              (c) =>
                `<span class="status-badge ${c.ok ? 'status-safe' : 'status-warn'}" title="${escapeHtml(c.detail)}">${c.ok ? '✓' : '!'} ${escapeHtml(c.label)}</span>`
            )
            .join('')}
        </div>
      </div>`
    )
    .join('');

  list.querySelectorAll('[data-ract="save"]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const r = state.results.find((x) => x.id === btn.dataset.id);
      if (!r) return;
      const mime =
        r.kind === 'pdf'
          ? 'application/pdf'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const res = await saveFile(r.filename, r.bytes, mime);
      if (res.method !== 'cancelled') {
        showToast(`Saved ${r.filename}`, 'success');
      }
    })
  );

  list.querySelectorAll('[data-ract="preview"]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const r = state.results.find((x) => x.id === btn.dataset.id);
      if (!r) return;
      await openDocxPreviewModal({
        filename: r.filename,
        docxBytes: r.bytes,
        inspected: r.inspected,
        stage: r.stage,
      });
    })
  );
}

// ---------------------------------------------------------------------------
// Processing Pipeline
// ---------------------------------------------------------------------------

async function processReadyItems() {
  const project = getProject();
  const readyItems = state.items.filter(
    (i) => i.status === 'ready' && i.userType !== 'ignore' && i.userType !== 'unsure'
  );
  if (readyItems.length === 0) return;

  const btn = $('#btn-process-all');
  btn.disabled = true;
  btn.textContent = 'Processing…';

  const stage2Requests = [];
  const remaining = [];

  for (const item of state.items) {
    if (!readyItems.includes(item)) {
      remaining.push(item);
      continue;
    }

    try {
      if (item.userType === 'coverLetterStage1') {
        const templateBytes = await getTemplateBytes(project);
        const draft = await createStage1Draft({
          templateBytes,
          title: item.title || item.inputName,
          issueDate: item.issueDate || null,
          projectConfig: project,
        });
        const inspected = await inspectCoverLetterDocx(draft.bytes);
        const qa = checkCoverLetter({
          stage: 1,
          filename: item.outputFilename || draft.filename,
          inspected,
          expectedRef: project.coverLetter.refPlaceholder,
        });
        const outName = item.outputFilename || draft.filename;

        await addQueueItem({
          projectId: project.projectId,
          title: draft.meta.reTitle,
          issueDate: draft.meta.issueDate,
          issueDateDisplay: draft.meta.dateDisplay,
          filename: outName,
          docxBytes: draft.bytes,
        });
        await addHistoryEntry({
          timestampHkt: getHktDateParts().isoHkt,
          projectId: project.projectId,
          jobType: 'coverLetterStage1',
          inputName: item.inputName,
          inputHash: await sha256Hex(draft.bytes),
          outputName: outName,
          refUsed: draft.meta.ourRef,
          manualOverride: item.manualOverride,
        });

        state.results.unshift({
          id: generateId(),
          kind: 'docx',
          stage: 1,
          filename: outName,
          bytes: draft.bytes,
          inspected,
          passed: qa.passed,
          checks: qa.checks,
          summary: `Stage 1 draft · Added to pending queue · Ref: ${draft.meta.ourRef}`,
        });
      } else if (item.userType === 'coverLetterCombined') {
        const templateBytes = await getTemplateBytes(project);
        const draft = await createStage1Draft({
          templateBytes,
          title: item.title,
          issueDate: item.issueDate || null,
          projectConfig: project,
        });
        const finalDoc = await applyStage2Ref({
          draftBytes: draft.bytes,
          refNumber: item.refNumber,
          draftFilename: item.outputFilename || draft.filename,
          projectConfig: project,
        });
        const inspected = await inspectCoverLetterDocx(finalDoc.bytes);
        const qa = checkCoverLetter({
          stage: 2,
          filename: finalDoc.filename,
          inspected,
          expectedRef: finalDoc.meta.ourRef,
        });
        await addHistoryEntry({
          timestampHkt: getHktDateParts().isoHkt,
          projectId: project.projectId,
          jobType: 'coverLetterCombined',
          inputName: item.inputName,
          inputHash: await sha256Hex(finalDoc.bytes),
          outputName: finalDoc.filename,
          refUsed: finalDoc.meta.ourRef,
          manualOverride: item.manualOverride,
        });

        state.results.unshift({
          id: generateId(),
          kind: 'docx',
          stage: 2,
          filename: finalDoc.filename,
          bytes: finalDoc.bytes,
          inspected,
          passed: qa.passed,
          checks: qa.checks,
          summary: `Stage 1 + 2 final · Ref: ${finalDoc.meta.ourRef}`,
        });
      } else if (item.userType === 'coverLetterStage2') {
        stage2Requests.push(item);
      } else if (['designDrawing', 'checkCert', 'iceCert'].includes(item.userType)) {
        const sigInfo = await getSignatureInfo(project);
        const analysis =
          item.analysis ||
          (await analyzePdfForSigning({
            pdfBytes: item.bytes,
            jobType: item.userType,
            sigInfo,
            projectConfig: project,
          }));

        const placements =
          item.customPlacements ||
          analysis.pages.map((p) => ({
            pageNumber: p.pageNumber,
            shouldSign: p.placement.shouldSign,
            xPt: p.placement.xPt,
            yPt: p.placement.yPt,
            widthPt: p.placement.widthPt,
            heightPt: p.placement.heightPt,
            likelyAlreadySigned: p.placement.likelyAlreadySigned,
          }));

        // Q5: Warn and confirm if likely already signed and user hasn't previewed/confirmed
        const flagged = placements.filter((pl) => pl.shouldSign && pl.likelyAlreadySigned);
        if (flagged.length > 0 && !item.customPlacements) {
          const proceed = window.confirm(
            `"${item.inputName}" appears to already have dark ink in the signature spot on page ${flagged
              .map((f) => f.pageNumber)
              .join(', ')}.\n\nClick OK to sign anyway, or Cancel to review in Preview / Adjust.`
          );
          if (!proceed) {
            item.analysis = analysis;
            remaining.push(item);
            continue;
          }
        }

        const outFilename = ensurePdfExtension(item.outputFilename || item.inputName);
        const signed = await signAndFlattenPdf({
          pdfBytes: item.bytes,
          sigInfo,
          placements,
          dpi: analysis.dpi,
        });
        const qa = await checkSignedPdf({
          inputFilename: item.inputName,
          outputFilename: outFilename,
          expectedPages: analysis.pages,
          outputBytes: signed.bytes,
        });

        await addHistoryEntry({
          timestampHkt: getHktDateParts().isoHkt,
          projectId: project.projectId,
          jobType: item.userType,
          inputName: item.inputName,
          inputHash: item.hash,
          outputName: outFilename,
          manualOverride: item.manualOverride,
          notes: `${signed.pageCount}p @ ${signed.dpi} DPI`,
        });

        const signedCount = placements.filter((p) => p.shouldSign).length;
        state.results.unshift({
          id: generateId(),
          kind: 'pdf',
          filename: outFilename,
          bytes: signed.bytes,
          passed: qa.passed,
          checks: qa.checks,
          summary: `${signedCount}/${signed.pageCount} page(s) signed · Flattened at ${signed.dpi} DPI`,
        });
      }
    } catch (err) {
      showToast(`${item.inputName}: ${err.message}`, 'error', 6000);
      remaining.push(item);
    }
  }

  state.items = remaining;
  state.queue = await listQueue(project.projectId);
  state.history = await listHistory(project.projectId);
  btn.textContent = 'Process ready items';
  renderItems();
  renderQueue();
  renderResults();

  if (stage2Requests.length > 0) {
    const allRefNums = stage2Requests.flatMap((r) => r.refNumbers || []);
    openAssignConfirmation(allRefNums);
  }
}

// ---------------------------------------------------------------------------
// Stage 2 FIFO Assignment Confirmation Modal
// ---------------------------------------------------------------------------

function openAssignConfirmation(refNumbers) {
  if (state.queue.length === 0) {
    showToast('No cover-letter drafts are waiting for a reference number.', 'error');
    return;
  }
  if (!refNumbers || refNumbers.length === 0) {
    showToast('Please enter at least one valid reference number.', 'error');
    return;
  }

  const pairCount = Math.min(state.queue.length, refNumbers.length);
  const pairs = [];
  for (let i = 0; i < pairCount; i++) {
    pairs.push({
      queueItem: state.queue[i],
      refNumber: refNumbers[i],
    });
  }
  const unused = refNumbers.slice(pairCount);
  const remainingCount = state.queue.length - pairCount;

  state.pendingAssign = { pairs, unused, remainingCount };

  const body = $('#assign-modal-body');
  body.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>FIFO</th><th>Reference #</th><th>Draft Title</th><th>Issue Date</th></tr>
        </thead>
        <tbody>
          ${pairs
            .map(
              (p, i) => `
            <tr>
              <td>#${i + 1}</td>
              <td><code>${escapeHtml(getProject().coverLetter.refFinalFormat.replace('{number}', p.refNumber))}</code></td>
              <td>${escapeHtml(p.queueItem.title)}</td>
              <td>${escapeHtml(p.queueItem.issueDateDisplay || p.queueItem.issueDate)}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
    ${
      unused.length > 0
        ? `<div class="inline-warning" style="margin-top:10px;">Unused reference number(s) (more numbers than drafts): <code>${escapeHtml(unused.join(', '))}</code></div>`
        : ''
    }
    ${
      remainingCount > 0
        ? `<p class="muted small" style="margin-top:10px;">${remainingCount} draft(s) will remain in the pending queue.</p>`
        : ''
    }
  `;

  $('#assign-modal').hidden = false;
}

async function confirmAssignStage2() {
  if (!state.pendingAssign) return;
  const project = getProject();
  const { pairs, unused } = state.pendingAssign;
  state.pendingAssign = null;
  $('#assign-modal').hidden = true;

  for (const pair of pairs) {
    try {
      const finalDoc = await applyStage2Ref({
        draftBytes: pair.queueItem.docxBytes,
        refNumber: pair.refNumber,
        draftFilename: pair.queueItem.filename,
        projectConfig: project,
      });
      const inspected = await inspectCoverLetterDocx(finalDoc.bytes);
      const qa = checkCoverLetter({
        stage: 2,
        filename: finalDoc.filename,
        inspected,
        expectedRef: finalDoc.meta.ourRef,
      });
      await deleteQueueItem(pair.queueItem.id);
      await addHistoryEntry({
        timestampHkt: getHktDateParts().isoHkt,
        projectId: project.projectId,
        jobType: 'coverLetterStage2',
        inputName: pair.queueItem.filename,
        inputHash: await sha256Hex(finalDoc.bytes),
        outputName: finalDoc.filename,
        refUsed: finalDoc.meta.ourRef,
      });

      state.results.unshift({
        id: generateId(),
        kind: 'docx',
        stage: 2,
        filename: finalDoc.filename,
        bytes: finalDoc.bytes,
        inspected,
        passed: qa.passed,
        checks: qa.checks,
        summary: `Stage 2 final · Ref: ${finalDoc.meta.ourRef}`,
      });
    } catch (err) {
      showToast(`Failed ${pair.queueItem.filename}: ${err.message}`, 'error');
    }
  }

  state.queue = await listQueue(project.projectId);
  state.history = await listHistory(project.projectId);
  $('#quick-ref-input').value = '';
  renderQueue();
  renderResults();
  if (unused.length > 0) {
    showToast(`Done. Unused refs: ${unused.join(', ')}`, 'default', 5000);
  } else {
    showToast(`Generated ${pairs.length} final cover letter(s).`, 'success');
  }
}

// ---------------------------------------------------------------------------
// History & Settings Modals
// ---------------------------------------------------------------------------

async function openHistoryModal() {
  state.history = await listHistory(getProject().projectId);
  renderHistoryTable('');
  $('#history-search').value = '';
  $('#history-modal').hidden = false;
}

function renderHistoryTable(query) {
  const q = query.trim().toLowerCase();
  const rows = q
    ? state.history.filter(
        (h) =>
          (h.inputName || '').toLowerCase().includes(q) ||
          (h.outputName || '').toLowerCase().includes(q) ||
          (h.refUsed || '').toLowerCase().includes(q) ||
          (h.jobType || '').toLowerCase().includes(q)
      )
    : state.history;

  const wrap = $('#history-table-wrap');
  if (rows.length === 0) {
    wrap.innerHTML = `<div class="empty-state"><p>No matching history records.</p></div>`;
    return;
  }

  wrap.innerHTML = `
    <table>
      <thead>
        <tr><th>Time (HKT)</th><th>Job</th><th>Input</th><th>Output</th><th>Ref</th><th>SHA-256 (prefix)</th></tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td style="white-space:nowrap;">${escapeHtml(r.timestampHkt)}</td>
            <td>${escapeHtml(r.jobType)}${r.manualOverride ? ' <span class="status-badge status-warn">manual</span>' : ''}</td>
            <td>${escapeHtml(r.inputName)}</td>
            <td><code>${escapeHtml(r.outputName)}</code></td>
            <td>${escapeHtml(r.refUsed || '—')}</td>
            <td><code>${escapeHtml((r.inputHash || '').slice(0, 12))}</code></td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function openSettingsModal(initialTab = 'pack') {
  renderSettingsTabs();
  switchSettingsTab(initialTab);
  $('#settings-modal').hidden = false;
}

function switchSettingsTab(tab) {
  document.querySelectorAll('.tab-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === tab)
  );
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.hidden = p.id !== `tab-${tab}`;
    p.classList.toggle('active', p.id === `tab-${tab}`);
  });
}

function renderSettingsTabs() {
  const project = getProject();

  // Tab 1: Import setup pack + Backup / Restore
  $('#tab-pack').innerHTML = `
    <div class="settings-card">
      <strong>Import Setup Pack (.zip)</strong>
      <p class="muted small">Loads project settings, <code>cover-letter-template.docx</code>, and <code>wil.png</code> into your browser's IndexedDB. Files never leave your PC.</p>
      <input id="inp-setup-pack" type="file" accept=".zip" class="input" />
    </div>
    <div class="settings-card">
      <strong>Full Backup &amp; Restore</strong>
      <p class="muted small">Export your projects, templates, signature, pending FIFO queue drafts, and history metadata as a single <code>.zip</code> backup.</p>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="btn-export-backup">Export backup (.zip)</button>
        <label class="btn btn-secondary btn-sm" style="cursor:pointer;">
          Restore backup…
          <input id="inp-restore-backup" type="file" accept=".zip" hidden />
        </label>
      </div>
    </div>
  `;

  $('#inp-setup-pack').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const res = await importSetupPack(file);
      state.sigCache.clear();
      await reloadProjectsAndState();
      showToast(
        `Imported project(s): ${res.importedProjects.join(', ')}${res.migratedQueueCount ? ` (+${res.migratedQueueCount} queued draft)` : ''}`,
        'success',
        5000
      );
      $('#settings-modal').hidden = true;
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  $('#btn-export-backup').addEventListener('click', async () => {
    try {
      const { blob, filename } = await exportFullBackupBlob();
      triggerBrowserDownload(blob, filename);
      showToast(`Backup exported: ${filename}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('#inp-restore-backup').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const res = await restoreFullBackup(file);
      state.sigCache.clear();
      await reloadProjectsAndState();
      showToast(
        `Restored ${res.projectsCount ?? 1} project(s), ${res.queueCount ?? 0} draft(s), ${res.historyCount ?? 0} history record(s).`,
        'success'
      );
      $('#settings-modal').hidden = true;
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  // Tab 2: In-browser Setup Pack Creator (no Node/Python needed on Windows PC)
  $('#tab-builder').innerHTML = `
    <div class="settings-card">
      <strong>Create Setup Pack directly in your browser</strong>
      <p class="muted small">Drop your local <code>cover-letter-template.docx</code> and <code>wil.png</code> to load them immediately into Anderson AND optionally save <code>anderson-setup-pack.zip</code> for backup.</p>
      <div class="form-grid">
        <div class="form-field">
          <label class="field-label" for="bld-template">Cover letter template (.docx)</label>
          <input id="bld-template" type="file" accept=".docx" class="input" />
        </div>
        <div class="form-field">
          <label class="field-label" for="bld-sig">Signature image (.png, transparent)</label>
          <input id="bld-sig" type="file" accept=".png,image/png" class="input" />
        </div>
      </div>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="btn-bld-import">Load into browser &amp; download pack</button>
      </div>
    </div>
  `;

  $('#btn-bld-import').addEventListener('click', async () => {
    const tplFile = $('#bld-template').files[0];
    const sigFile = $('#bld-sig').files[0];
    if (!tplFile || !sigFile) {
      showToast('Please select both the .docx template and .png signature.', 'error');
      return;
    }
    try {
      const tplBytes = new Uint8Array(await tplFile.arrayBuffer());
      const sigBytes = new Uint8Array(await sigFile.arrayBuffer());
      const packBlob = await buildSetupPackBlob({
        projectConfig: DEFAULT_ANDERSON_PROJECT,
        templateBytes: tplBytes,
        signatureBytes: sigBytes,
      });
      await importSetupPack(packBlob);
      triggerBrowserDownload(packBlob, 'anderson-setup-pack.zip');
      state.sigCache.clear();
      await reloadProjectsAndState();
      showToast('Setup pack created, loaded into browser, and downloaded!', 'success', 5000);
      $('#settings-modal').hidden = true;
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  // Tab 3: Project Settings Editor
  $('#tab-project').innerHTML = `
    <div class="settings-card">
      <strong>Active Project: ${escapeHtml(project.displayName)}</strong>
      <div class="form-grid">
        <div class="form-field">
          <label class="field-label" for="cfg-ref-ph">Reference placeholder</label>
          <input id="cfg-ref-ph" class="input" value="${escapeHtml(project.coverLetter.refPlaceholder)}" />
        </div>
        <div class="form-field">
          <label class="field-label" for="cfg-draw-dpi">Design drawing DPI</label>
          <input id="cfg-draw-dpi" type="number" class="input" value="${project.signing.designDrawing.flattenDpi}" />
        </div>
        <div class="form-field">
          <label class="field-label" for="cfg-cert-dpi">Check/ICE cert DPI</label>
          <input id="cfg-cert-dpi" type="number" class="input" value="${project.signing.checkCert.flattenDpi}" />
        </div>
      </div>
      <div class="form-field">
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
          <input id="cfg-fix-space" type="checkbox" ${project.coverLetter.fixTitleSpacing ? 'checked' : ''} />
          Auto-fix missing spaces in titles (e.g. "atPWCL" → "at PWCL") — off for Anderson
        </label>
      </div>
      <div class="form-field">
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
          <input id="cfg-combined" type="checkbox" ${project.coverLetter.allowCombinedTitleAndRef !== false ? 'checked' : ''} />
          Allow one-step Stage 1 → Stage 2 when title &amp; reference number are given together
        </label>
      </div>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="btn-save-cfg">Save settings</button>
      </div>
    </div>
  `;

  $('#btn-save-cfg').addEventListener('click', async () => {
    const updated = structuredClone(project);
    updated.coverLetter.refPlaceholder = $('#cfg-ref-ph').value.trim() || updated.coverLetter.refPlaceholder;
    updated.signing.designDrawing.flattenDpi = Number($('#cfg-draw-dpi').value) || 144;
    const certDpi = Number($('#cfg-cert-dpi').value) || 300;
    updated.signing.checkCert.flattenDpi = certDpi;
    updated.signing.iceCert.flattenDpi = certDpi;
    updated.coverLetter.fixTitleSpacing = $('#cfg-fix-space').checked;
    updated.coverLetter.allowCombinedTitleAndRef = $('#cfg-combined').checked;
    await saveProject(updated);
    await reloadProjectsAndState();
    showToast('Project settings saved.', 'success');
  });
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

function bindEvents() {
  const dropzone = $('#dropzone');
  const fileInput = $('#file-input');

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fileInput.click();
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.length) handlePdfFiles(e.target.files);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag-over');
    })
  );
  ['dragleave', 'drop'].forEach((evt) =>
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
    })
  );
  dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) handlePdfFiles(e.dataTransfer.files);
  });

  $('#btn-add-text').addEventListener('click', handlePastedText);
  $('#btn-process-all').addEventListener('click', processReadyItems);
  $('#btn-clear-items').addEventListener('click', () => {
    state.items = [];
    renderItems();
  });

  $('#btn-clear-results').addEventListener('click', () => {
    state.results = [];
    renderResults();
  });
  $('#btn-pick-folder').addEventListener('click', async () => {
    try {
      const name = await pickOutputDirectory();
      showToast(`Output folder set to "${name}".`, 'success');
      renderResults();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  $('#btn-download-zip').addEventListener('click', () => {
    if (state.results.length === 0) return;
    downloadBatchAsZip(state.results, `anderson-outputs-${getHktDateParts().yyyymmdd}.zip`);
  });

  $('#btn-assign-refs').addEventListener('click', () => {
    const exp = expandRefNumbers($('#quick-ref-input').value);
    if (!exp.ok) {
      showToast(exp.error, 'error');
      return;
    }
    openAssignConfirmation(exp.numbers);
  });
  $('#btn-assign-cancel').addEventListener('click', () => {
    state.pendingAssign = null;
    $('#assign-modal').hidden = true;
  });
  $('#btn-assign-close').addEventListener('click', () => {
    state.pendingAssign = null;
    $('#assign-modal').hidden = true;
  });
  $('#btn-assign-confirm').addEventListener('click', confirmAssignStage2);

  $('#btn-queue-toggle').addEventListener('click', () => {
    $('#queue-drawer').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  $('#btn-history-toggle').addEventListener('click', openHistoryModal);
  $('#btn-history-close').addEventListener('click', () => ($('#history-modal').hidden = true));
  $('#history-search').addEventListener('input', (e) => renderHistoryTable(e.target.value));
  $('#btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.history, null, 2)], { type: 'application/json' });
    triggerBrowserDownload(blob, `anderson-history-${getHktDateParts().yyyymmdd}.json`);
  });
  $('#btn-export-csv').addEventListener('click', () => {
    const headers = ['timestampHkt', 'projectId', 'jobType', 'inputName', 'outputName', 'refUsed', 'inputHash', 'manualOverride'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [headers.join(','), ...state.history.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
    triggerBrowserDownload(new Blob([csv], { type: 'text/csv' }), `anderson-history-${getHktDateParts().yyyymmdd}.csv`);
  });

  $('#btn-settings').addEventListener('click', () => openSettingsModal('pack'));
  $('#btn-banner-import').addEventListener('click', () => openSettingsModal('pack'));
  $('#btn-banner-builder').addEventListener('click', () => openSettingsModal('builder'));
  $('#btn-settings-close').addEventListener('click', () => ($('#settings-modal').hidden = true));

  document.querySelectorAll('.tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab))
  );

  $('#project-select').addEventListener('change', async (e) => {
    await setMeta('activeProjectId', e.target.value);
    state.sigCache.clear();
    await reloadProjectsAndState();
  });
}

init().catch((err) => {
  console.error(err);
  showToast(`Startup error: ${err.message}`, 'error', 8000);
});
