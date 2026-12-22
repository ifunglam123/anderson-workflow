/**
 * Anderson Workflow System — Main browser application entry point.
 * Dark theme, tabbed simplified UI, horizontal flowline status, direct PC Downloads saving.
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
  clearOutputDirectory,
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
  activeView: 'workflow',
  queue: [],
  items: [],
  results: [],
  history: [],
  sigCache: new Map(),
  pendingAssign: null,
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
      `Signature file "${project.signing.signature}" is missing. Load it in the Setup tab.`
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
      `Cover letter template "${project.coverLetter.template}" is missing. Load it in the Setup tab.`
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
// View Navigation & Flowline
// ---------------------------------------------------------------------------

function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.nav-tab').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.view === view)
  );
  ['workflow', 'queue', 'history', 'setup'].forEach((v) => {
    const el = $(`#view-${v}`);
    if (el) el.hidden = v !== view;
  });
  if (view === 'history') {
    refreshHistoryView();
  } else if (view === 'setup') {
    renderSettingsTabs();
  }
}

function updateFlowline() {
  const itemCount = state.items.length;
  const queueCount = state.queue.length;
  const saveCount = state.results.length;

  $('#flow-review-count').textContent = `${itemCount} item${itemCount === 1 ? '' : 's'}`;
  $('#flow-queue-count').textContent = `${queueCount} draft${queueCount === 1 ? '' : 's'}`;
  $('#flow-save-count').textContent = `${saveCount} ready`;

  $('#flow-review').classList.toggle('has-items', itemCount > 0);
  $('#flow-queue').classList.toggle('has-items', queueCount > 0);
  $('#flow-save').classList.toggle('done-items', saveCount > 0);

  $('#workflow-empty').hidden = itemCount > 0 || saveCount > 0;
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

async function init() {
  $('#hkt-today').textContent = getHktDateParts().display;

  await requestPersistentStorage();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker
      .register('./sw.js')
      .then(() => {
        $('#offline-pill').hidden = false;
      })
      .catch(() => {});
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
  updateFlowline();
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

  switchView('workflow');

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
      reason: 'Reading PDF pages…',
      usedOcr: false,
      status: 'classifying',
      progressPct: 15,
      progressLabel: 'Reading PDF…',
      errorMessage: '',
      analysis: null,
      customPlacements: null,
    };
    state.items.push(item);
    renderItems();

    try {
      const pdfDoc = await loadPdfDocument(bytes);
      const pageCount = pdfDoc.numPages;
      const pagesToRead = Math.min(2, pageCount);
      let combinedText = '';
      let firstPageSize = null;
      for (let p = 1; p <= pagesToRead; p++) {
        item.progressPct = Math.round((p / pagesToRead) * 50);
        item.progressLabel = `Reading page ${p}/${pagesToRead}…`;
        renderItems();
        const info = await extractPageTextItems(pdfDoc, p);
        if (p === 1) firstPageSize = { width: info.widthPt, height: info.heightPt };
        combinedText += ' ' + info.fullText;
      }

      let cls = classifyPdfFromText(combinedText, pageCount, firstPageSize);
      if (cls.detectedType === 'unsure' && combinedText.trim().length < 40) {
        item.reason = 'Scanned PDF — running local OCR…';
        let ocrText = '';
        for (let p = 1; p <= pagesToRead; p++) {
          item.progressPct = 50 + Math.round((p / pagesToRead) * 45);
          item.progressLabel = `OCR page ${p}/${pagesToRead}…`;
          renderItems();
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
      item.progressPct = 100;
      item.progressLabel = '';
    } catch (err) {
      item.detectedType = 'unsure';
      item.userType = 'unsure';
      item.reason = `Could not inspect PDF: ${err.message}`;
      item.errorMessage = err.message;
      item.status = 'ready';
      item.progressPct = 0;
      item.progressLabel = '';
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
// Rendering: Step 2 Items (clean + expandable Details)
// ---------------------------------------------------------------------------

function renderItems() {
  const panel = $('#items-panel');
  const list = $('#items-list');
  const countEl = $('#items-count');
  const processBtn = $('#btn-process-all');

  panel.hidden = state.items.length === 0;
  countEl.textContent = state.items.length ? `(${state.items.length})` : '';
  processBtn.disabled = !state.items.some(
    (i) => i.status === 'ready' && i.userType !== 'ignore' && i.userType !== 'unsure'
  );

  if (state.items.length === 0) {
    list.innerHTML = '';
    updateFlowline();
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
      const isPdf = item.source === 'pdf';
      const isSigningJob = ['designDrawing', 'checkCert', 'iceCert'].includes(item.userType);
      const showFilename =
        (isPdf && isSigningJob) ||
        item.userType === 'coverLetterStage1' ||
        item.userType === 'coverLetterCombined';

      const stageBadge =
        item.status === 'classifying'
          ? '<span class="mini-stage stage-processing"><span class="spinner-dot"></span>Analyzing…</span>'
          : item.status === 'processing'
            ? '<span class="mini-stage stage-processing"><span class="spinner-dot"></span>Processing…</span>'
            : item.status === 'error'
              ? '<span class="mini-stage stage-error">✕ Failed</span>'
              : item.status === 'done'
                ? '<span class="mini-stage stage-done">✓ Done</span>'
                : item.userType === 'unsure'
                  ? '<span class="status-badge status-warn">Pick type</span>'
                  : item.userType === 'ignore'
                    ? '<span class="status-badge">Ignored</span>'
                    : '<span class="mini-stage stage-review">Step 2 · Ready</span>';

      const showProgress = item.status === 'classifying' || item.status === 'processing';
      const pct = Math.max(0, Math.min(100, item.progressPct ?? 0));
      const progressHtml = showProgress
        ? `<div class="doc-progress-wrap" aria-live="polite">
             <div class="doc-progress-track">
               <div class="doc-progress-fill" style="width:${pct}%"></div>
             </div>
             <span class="doc-progress-label">${escapeHtml(item.progressLabel || `${pct}%`)}</span>
           </div>`
        : '';

      const errorHtml =
        item.status === 'error' && item.errorMessage
          ? `<div class="inline-warning" style="border-color:var(--danger-border);background:var(--danger-soft);color:var(--danger);">
               <span><strong>Error:</strong> ${escapeHtml(item.errorMessage)}</span>
             </div>`
          : '';

      const dupHtml = item.duplicateOf
        ? `<div class="inline-warning">
             <span><strong>Duplicate:</strong> Already processed on ${escapeHtml(item.duplicateOf.timestampHkt)} as <code>${escapeHtml(item.duplicateOf.outputName)}</code>.</span>
             <button type="button" class="btn btn-secondary btn-sm" data-action="ignore-item" data-id="${item.id}">Ignore</button>
           </div>`
        : '';

      const warnNotInput =
        item.detectedType === 'notInputCoverLetter' && item.userType === 'ignore'
          ? `<div class="inline-warning"><span>${escapeHtml(item.reason)}</span></div>`
          : '';

      return `
        <div class="doc-row" data-id="${item.id}">
          <div class="doc-main">
            <div class="doc-title-col">
              <div class="doc-name">${escapeHtml(item.inputName)}</div>
              <div class="doc-meta-line">
                ${stageBadge}
                <details class="details-toggle">
                  <summary>Details ▾</summary>
                  <div class="details-body">
                    <div class="muted">${escapeHtml(item.reason)}</div>
                    ${
                      showFilename
                        ? `<div class="item-filename-row">
                             <label for="out-${item.id}">Output name:</label>
                             <input id="out-${item.id}" type="text" class="input" data-action="edit-filename" data-id="${item.id}" value="${escapeHtml(item.outputFilename)}" />
                           </div>`
                        : ''
                    }
                  </div>
                </details>
              </div>
            </div>
            <div class="doc-actions">
              <select class="select select-compact" data-action="change-type" data-id="${item.id}" aria-label="Document type" ${item.status === 'processing' ? 'disabled' : ''}>
                ${optionsHtml(item.userType)}
              </select>
              ${
                isPdf && isSigningJob
                  ? `<button type="button" class="btn btn-secondary btn-sm" data-action="preview-item" data-id="${item.id}" ${item.status === 'processing' ? 'disabled' : ''}>Adjust</button>`
                  : ''
              }
              <button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove-item" data-id="${item.id}" title="Remove" ${item.status === 'processing' ? 'disabled' : ''}>✕</button>
            </div>
          </div>
          ${progressHtml}
          ${errorHtml}
          ${dupHtml}
          ${warnNotInput}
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

  updateFlowline();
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

// ---------------------------------------------------------------------------
// Rendering: Step 3 Queue Tab
// ---------------------------------------------------------------------------

function renderQueue() {
  const el = $('#queue-list');
  $('#queue-count').textContent = state.queue.length;
  if (state.queue.length === 0) {
    el.innerHTML = `<div class="empty-state"><p>No drafts are waiting for a reference number.</p></div>`;
    updateFlowline();
    return;
  }

  el.innerHTML = state.queue
    .map(
      (q, idx) => `
      <div class="doc-row" data-qid="${q.id}">
        <div class="doc-main">
          <div class="doc-title-col">
            <div class="doc-name"><span class="mini-stage stage-queue">#${idx + 1} · Waiting ref</span> &nbsp;${escapeHtml(q.title)}</div>
            <div class="doc-meta-line">
              <span>${escapeHtml(q.issueDateDisplay || q.issueDate)}</span>
              <span><code>${escapeHtml(q.filename)}</code></span>
            </div>
          </div>
          <div class="doc-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-qact="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move up">↑</button>
            <button type="button" class="btn btn-ghost btn-sm" data-qact="down" data-idx="${idx}" ${idx === state.queue.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
            <button type="button" class="btn btn-secondary btn-sm" data-qact="dl" data-id="${q.id}">Save draft</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-qact="rm" data-id="${q.id}" title="Remove">✕</button>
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
        const res = await saveFile(
          q.filename,
          q.docxBytes,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
        showToast(`Saved to Downloads: ${res.location}`, 'success');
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

  updateFlowline();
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

// ---------------------------------------------------------------------------
// Rendering: Step 4 Ready to Save (compact + expandable Details)
// ---------------------------------------------------------------------------

function renderResults() {
  const panel = $('#results-panel');
  const list = $('#results-list');
  panel.hidden = state.results.length === 0;
  if (state.results.length === 0) {
    list.innerHTML = '';
    updateFlowline();
    return;
  }

  list.innerHTML = state.results
    .map((r) => {
      const stagePill =
        r.stage === 1
          ? '<span class="mini-stage stage-queue">Draft · In Queue</span>'
          : r.stage === 2
            ? '<span class="mini-stage stage-done">Final · Ready</span>'
            : '<span class="mini-stage stage-done">Signed · Ready</span>';

      return `
      <div class="doc-row">
        <div class="doc-main">
          <div class="doc-title-col">
            <div class="doc-name">${escapeHtml(r.filename)}</div>
            <div class="doc-meta-line">
              ${stagePill}
              <span class="status-badge ${r.passed ? 'status-safe' : 'status-warn'}">${r.passed ? '✓ Passed' : '! Check'}</span>
              <span>${escapeHtml(r.summary)}</span>
            </div>
          </div>
          <div class="doc-actions">
            ${
              r.kind === 'docx'
                ? `<button type="button" class="btn btn-secondary btn-sm" data-ract="preview" data-id="${r.id}">Preview</button>`
                : ''
            }
            <button type="button" class="btn btn-primary btn-sm" data-ract="save" data-id="${r.id}">Save</button>
          </div>
        </div>
        <details class="details-toggle">
          <summary>Details &amp; checks ▾</summary>
          <div class="details-body">
            ${
              r.stage === 2
                ? `<div class="word-note">To make the PDF, open this <code>.docx</code> in Microsoft Word → <strong>File &gt; Save As &gt; PDF</strong> (same filename).</div>`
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
          </div>
        </details>
      </div>`;
    })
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
      showToast(
        res.method === 'folder'
          ? `Saved to ${res.location}`
          : `Saved to Downloads: ${res.location}`,
        'success'
      );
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

  updateFlowline();
}

// ---------------------------------------------------------------------------
// Processing Pipeline
// ---------------------------------------------------------------------------

async function processReadyItems() {
  const project = getProject();
  const readyItems = state.items.filter(
    (i) =>
      (i.status === 'ready' || i.status === 'error') &&
      i.userType !== 'ignore' &&
      i.userType !== 'unsure'
  );
  if (readyItems.length === 0) return;

  const btn = $('#btn-process-all');
  btn.disabled = true;
  const total = readyItems.length;
  let completed = 0;
  let succeeded = 0;
  let failed = 0;

  const stage2Requests = [];
  const remaining = [];

  for (const item of state.items) {
    if (!readyItems.includes(item)) {
      remaining.push(item);
      continue;
    }

    completed++;
    btn.textContent = `Processing ${completed}/${total}…`;
    item.status = 'processing';
    item.errorMessage = '';
    item.progressPct = 10;
    item.progressLabel = 'Starting…';
    renderItems();

    try {
      if (item.userType === 'coverLetterStage1') {
        item.progressPct = 35;
        item.progressLabel = 'Updating cover letter .docx…';
        renderItems();

        const templateBytes = await getTemplateBytes(project);
        const draft = await createStage1Draft({
          templateBytes,
          title: item.title || item.inputName,
          issueDate: item.issueDate || null,
          projectConfig: project,
        });
        item.progressPct = 80;
        item.progressLabel = 'Checking & queueing…';
        renderItems();

        const inspected = await inspectCoverLetterDocx(draft.bytes);
        const outName = item.outputFilename || draft.filename;
        const qa = checkCoverLetter({
          stage: 1,
          filename: outName,
          inspected,
          expectedRef: project.coverLetter.refPlaceholder,
        });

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
          summary: draft.meta.ourRef,
        });
        item.progressPct = 100;
        item.status = 'done';
        succeeded++;
        renderResults();
      } else if (item.userType === 'coverLetterCombined') {
        item.progressPct = 30;
        item.progressLabel = 'Building Stage 1 draft…';
        renderItems();

        const templateBytes = await getTemplateBytes(project);
        const draft = await createStage1Draft({
          templateBytes,
          title: item.title,
          issueDate: item.issueDate || null,
          projectConfig: project,
        });
        item.progressPct = 65;
        item.progressLabel = `Applying ref #${item.refNumber}…`;
        renderItems();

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
          summary: finalDoc.meta.ourRef,
        });
        item.progressPct = 100;
        item.status = 'done';
        succeeded++;
        renderResults();
      } else if (item.userType === 'coverLetterStage2') {
        item.progressPct = 100;
        item.status = 'done';
        stage2Requests.push(item);
      } else if (['designDrawing', 'checkCert', 'iceCert'].includes(item.userType)) {
        item.progressPct = 12;
        item.progressLabel = 'Detecting signature anchor…';
        renderItems();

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

        const flagged = placements.filter((pl) => pl.shouldSign && pl.likelyAlreadySigned);
        if (flagged.length > 0 && !item.customPlacements) {
          const proceed = window.confirm(
            `"${item.inputName}" appears to already have dark ink in the signature spot on page ${flagged
              .map((f) => f.pageNumber)
              .join(', ')}.\n\nClick OK to sign anyway, or Cancel to adjust.`
          );
          if (!proceed) {
            item.analysis = analysis;
            item.status = 'ready';
            item.progressPct = 0;
            item.progressLabel = '';
            remaining.push(item);
            renderItems();
            continue;
          }
        }

        const outFilename = ensurePdfExtension(item.outputFilename || item.inputName);
        const signed = await signAndFlattenPdf({
          pdfBytes: item.bytes,
          sigInfo,
          placements,
          dpi: analysis.dpi,
          onProgress: ({ page, total: totalPages }) => {
            item.progressPct = 15 + Math.round((page / totalPages) * 75);
            item.progressLabel = `Signing page ${page}/${totalPages}…`;
            renderItems();
          },
        });
        item.progressPct = 94;
        item.progressLabel = 'Checking output PDF…';
        renderItems();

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
          summary: `${signedCount}/${signed.pageCount}p · ${signed.dpi} DPI`,
        });
        item.progressPct = 100;
        item.status = 'done';
        succeeded++;
        renderResults();
      }
    } catch (err) {
      failed++;
      item.status = 'error';
      item.progressPct = 0;
      item.progressLabel = '';
      item.errorMessage = err.message || 'Unknown error';
      showToast(`${item.inputName}: ${item.errorMessage}`, 'error', 6000);
      remaining.push(item);
      renderItems();
    }
  }

  state.items = remaining;
  state.queue = await listQueue(project.projectId);
  state.history = await listHistory(project.projectId);
  btn.textContent = 'Process ready';
  renderItems();
  renderQueue();
  renderResults();

  if (succeeded > 0 || failed > 0) {
    showToast(
      failed > 0
        ? `Batch finished: ${succeeded} done, ${failed} failed (check red row above).`
        : `Done! Processed ${succeeded} item${succeeded === 1 ? '' : 's'}.`,
      failed > 0 ? 'error' : 'success',
      4500
    );
  }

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
        ? `<div class="inline-warning" style="margin-top:10px;">Unused reference number(s): <code>${escapeHtml(unused.join(', '))}</code></div>`
        : ''
    }
    ${
      remainingCount > 0
        ? `<p class="muted small" style="margin-top:10px;">${remainingCount} draft(s) will remain in the queue.</p>`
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
        summary: finalDoc.meta.ourRef,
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
  switchView('workflow');
  if (unused.length > 0) {
    showToast(`Done. Unused refs: ${unused.join(', ')}`, 'default', 5000);
  } else {
    showToast(`Generated ${pairs.length} final cover letter(s).`, 'success');
  }
}

// ---------------------------------------------------------------------------
// History Tab
// ---------------------------------------------------------------------------

async function refreshHistoryView() {
  state.history = await listHistory(getProject().projectId);
  renderHistoryTable($('#history-search').value || '');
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
        <tr><th>Time (HKT)</th><th>Job</th><th>Output</th><th>Ref</th><th>Hash</th></tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td style="white-space:nowrap;">${escapeHtml(r.timestampHkt)}</td>
            <td>${escapeHtml(r.jobType)}${r.manualOverride ? ' <span class="status-badge status-warn">manual</span>' : ''}</td>
            <td><code>${escapeHtml(r.outputName)}</code></td>
            <td>${escapeHtml(r.refUsed || '—')}</td>
            <td><code>${escapeHtml((r.inputHash || '').slice(0, 10))}</code></td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
}

// ---------------------------------------------------------------------------
// Setup Tab
// ---------------------------------------------------------------------------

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
  const folderName = getDirectoryName();

  $('#tab-pack').innerHTML = `
    <div class="settings-card">
      <strong>Save location</strong>
      <p class="muted small">Default: clicking <strong>Save</strong> downloads directly to your PC's <strong>Downloads</strong> folder (no popup dialog).</p>
      <div class="btn-group">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-pick-folder">${folderName ? `Using folder: ${escapeHtml(folderName)}` : 'Choose custom folder (optional)…'}</button>
        ${folderName ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-reset-folder">Reset to Downloads</button>` : ''}
      </div>
    </div>
    <div class="settings-card">
      <strong>Import Setup Pack (.zip)</strong>
      <p class="muted small">Loads your project settings, <code>cover-letter-template.docx</code>, and <code>wil.png</code> into this browser only.</p>
      <input id="inp-setup-pack" type="file" accept=".zip" class="input" />
    </div>
    <div class="settings-card">
      <strong>Full Backup &amp; Restore</strong>
      <p class="muted small">Save or restore your templates, signature, pending queue, and history metadata as one <code>.zip</code>.</p>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="btn-export-backup">Export backup (.zip)</button>
        <label class="btn btn-secondary btn-sm" style="cursor:pointer;">
          Restore backup…
          <input id="inp-restore-backup" type="file" accept=".zip" hidden />
        </label>
      </div>
    </div>
  `;

  $('#btn-pick-folder').addEventListener('click', async () => {
    try {
      const name = await pickOutputDirectory();
      showToast(`Outputs will save directly to "${name}".`, 'success');
      renderSettingsTabs();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  const resetBtn = $('#btn-reset-folder');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      clearOutputDirectory();
      showToast('Save location reset to Downloads folder.', 'success');
      renderSettingsTabs();
    });
  }

  $('#inp-setup-pack').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const res = await importSetupPack(file);
      state.sigCache.clear();
      await reloadProjectsAndState();
      showToast(
        `Loaded project(s): ${res.importedProjects.join(', ')}${res.migratedQueueCount ? ` (+${res.migratedQueueCount} queued draft)` : ''}`,
        'success',
        5000
      );
      switchView('workflow');
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  $('#btn-export-backup').addEventListener('click', async () => {
    try {
      const { blob, filename } = await exportFullBackupBlob();
      triggerBrowserDownload(blob, filename);
      showToast(`Backup saved: ${filename}`, 'success');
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
      switchView('workflow');
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  $('#tab-builder').innerHTML = `
    <div class="settings-card">
      <strong>Load template &amp; signature directly</strong>
      <p class="muted small">Select your local <code>cover-letter-template.docx</code> and <code>wil.png</code>. Saves them privately in this browser and downloads a backup <code>anderson-setup-pack.zip</code>.</p>
      <div class="form-grid">
        <div class="form-field">
          <label class="field-label" for="bld-template">Cover letter template (.docx)</label>
          <input id="bld-template" type="file" accept=".docx" class="input" />
        </div>
        <div class="form-field">
          <label class="field-label" for="bld-sig">Signature image (.png)</label>
          <input id="bld-sig" type="file" accept=".png,image/png" class="input" />
        </div>
      </div>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="btn-bld-import">Load into browser &amp; save backup</button>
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
      showToast('Setup complete! Backup saved to Downloads.', 'success', 5000);
      switchView('workflow');
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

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
          Auto-fix missing spaces in titles (e.g. "atPWCL" → "at PWCL")
        </label>
      </div>
      <div class="form-field">
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
          <input id="cfg-combined" type="checkbox" ${project.coverLetter.allowCombinedTitleAndRef !== false ? 'checked' : ''} />
          Allow one-step Stage 1 → Stage 2 ("Title | Ref")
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
  // Primary tabs
  document.querySelectorAll('.nav-tab').forEach((btn) =>
    btn.addEventListener('click', () => switchView(btn.dataset.view))
  );
  // Flowline shortcuts
  document.querySelectorAll('.flow-step').forEach((btn) =>
    btn.addEventListener('click', () => switchView(btn.dataset.flowTarget || 'workflow'))
  );

  // Setup sub-tabs
  document.querySelectorAll('.tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab))
  );

  // Setup banner quick buttons
  $('#btn-banner-import').addEventListener('click', () => {
    switchView('setup');
    switchSettingsTab('pack');
  });
  $('#btn-banner-builder').addEventListener('click', () => {
    switchView('setup');
    switchSettingsTab('builder');
  });

  // Dropzone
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
  $('#btn-download-zip').addEventListener('click', () => {
    if (state.results.length === 0) return;
    downloadBatchAsZip(state.results, `anderson-outputs-${getHktDateParts().yyyymmdd}.zip`);
    showToast('Saved zip to Downloads.', 'success');
  });

  // Queue assign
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

  // History export
  $('#history-search').addEventListener('input', (e) => renderHistoryTable(e.target.value));
  $('#btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.history, null, 2)], { type: 'application/json' });
    triggerBrowserDownload(blob, `anderson-history-${getHktDateParts().yyyymmdd}.json`);
    showToast('History JSON saved to Downloads.', 'success');
  });
  $('#btn-export-csv').addEventListener('click', () => {
    const headers = ['timestampHkt', 'projectId', 'jobType', 'inputName', 'outputName', 'refUsed', 'inputHash', 'manualOverride'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [headers.join(','), ...state.history.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
    triggerBrowserDownload(new Blob([csv], { type: 'text/csv' }), `anderson-history-${getHktDateParts().yyyymmdd}.csv`);
    showToast('History CSV saved to Downloads.', 'success');
  });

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
