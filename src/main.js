/**
 * Anderson Workflow System — Main browser application entry point.
 * Grouped per-document flowlines, single active-step CTA per card,
 * direct PC Downloads saving, zero backend, zero AI, zero uploads.
 */

import {
  DEFAULT_ANDERSON_PROJECT,
  JOB_LABELS,
  ensurePdfExtension,
  getHktDateParts,
} from './core/config.js';
import { docxToPdfBytes, replaceDocxExtWithPdf } from './docx/to-pdf.js';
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
import { runOcrOnCanvas, ocrItems } from './classify/ocr.js';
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
import { analyzePdfForSigning, signAndFlattenPdf, requiresPlacementReview } from './pdf/signer.js';
import { checkCoverLetter, checkSignedPdf } from './pdf/checks.js';
import { $, escapeHtml, showToast } from './ui/dom.js';
import { getFlowPathKey, renderDocRail } from './ui/flowline.js';
import { openDocxPreviewModal, openPdfAdjustModal } from './ui/preview-modal.js';

import { N516_PROJECT } from './core/n516.js';
import { bindN516, setN516Workspace } from './ui/n516.js';

const state = {
  projects: [],
  activeProject: null,
  activeView: 'workflow',
  queue: [],
  docs: [], // Unified per-document flowline cards (stay visible until "Clear done")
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
  if (getProject() === project) state.sigCache.set(pid, info);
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
// View Navigation & Top Flowline Summary
// ---------------------------------------------------------------------------

function isN516() {
  return getProject().projectId === N516_PROJECT.projectId;
}

function switchView(view) {
  if (isN516() && view === 'queue') view = 'workflow';
  $('#n516').hidden = !isN516() || view !== 'workflow';
  state.activeView = view;
  document.querySelectorAll('.nav-tab').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.view === view)
  );
  ['workflow', 'queue', 'history', 'setup'].forEach((v) => {
    const el = $(`#view-${v}`);
    if (el) el.hidden = v !== view || (isN516() && v === 'workflow');
  });
  if (view === 'history') refreshHistoryView();
  else if (view === 'setup') renderSettingsTabs();
}

function updateFlowlineSummary() {
  const activeReview = state.docs.filter((d) =>
    ['classifying', 'ready', 'processing', 'processingStage1', 'processingStage2'].includes(d.status)
  ).length;
  const waitingCount = state.queue.length;
  const readySaveCount = state.docs.filter((d) =>
    ['draftReady', 'readyToSave'].includes(d.status)
  ).length;

  $('#flow-review-count').textContent = `${activeReview} active`;
  $('#flow-queue-count').textContent = `${waitingCount} draft${waitingCount === 1 ? '' : 's'}`;
  $('#flow-save-count').textContent = `${readySaveCount} ready`;

  $('#flow-review').classList.toggle('has-items', activeReview > 0);
  $('#flow-queue').classList.toggle('has-items', waitingCount > 0);
  $('#flow-save').classList.toggle('done-items', readySaveCount > 0);

  $('#workflow-empty').hidden = state.docs.length > 0;
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

async function init() {
  $('#hkt-today').textContent = getHktDateParts().display;
  await requestPersistentStorage();

  if (import.meta.env.PROD && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker
      .register('./sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        $('#offline-pill').hidden = false;
      })
      .catch(() => {});
  }

  await reloadProjectsAndState();
  bindEvents();
  bindN516();
}

function getUrlProjectId() {
  return new URL(location.href).searchParams.get('project');
}

function syncUrlProjectId(id) {
  const url = new URL(location.href);
  url.searchParams.set('project', id);
  history.replaceState(history.state, '', url);
}

async function reloadProjectsAndState(requestedId = getUrlProjectId()) {
  state.projects = await listProjects();
  if (!state.projects.some(p => p.projectId === DEFAULT_ANDERSON_PROJECT.projectId)) {
    state.projects.unshift(DEFAULT_ANDERSON_PROJECT);
  }
  // Built-in workspaces are selectable before the first local template import.
  if (!state.projects.some(p => p.projectId === N516_PROJECT.projectId)) {
    state.projects.push(N516_PROJECT);
  }
  const savedId = await getMeta('activeProjectId');
  const project = state.projects.find(p => p.projectId === requestedId)
    || state.projects.find(p => p.projectId === savedId)
    || state.projects[0];
  if (state.activeProject && state.activeProject.projectId !== project.projectId) {
    state.docs = [];
    state.activeView = 'workflow';
    $('#tab-builder').replaceChildren();
    $('#tab-project').replaceChildren();
    $('#history-table-wrap').replaceChildren();
    $('#queue-list').replaceChildren();
    $('#cover-list').replaceChildren();
    $('#pdf-list').replaceChildren();
    $('#file-input').value = '';
    state.sigCache.clear();
    $('#history-search').value = '';
    state.pendingAssign = null;
    state.queue = [];
    state.history = [];
    $('#assign-modal').hidden = true;
    $('#preview-modal').hidden = true;
    $('#quick-ref-input').value = '';
    $('#paste-input').value = '';
  }
  state.activeProject = project;
  syncUrlProjectId(project.projectId);
  document.title = project.displayName + ' Workflow';
  $('#view-setup').hidden = true;
  $('#view-history').hidden = true;
  $('#view-queue').hidden = true;
  $('.brand-name').textContent = document.title;
  $('.brand-mark').textContent = project.displayName.charAt(0);
  const n516 = isN516();
  $('.flowline').hidden = n516;
  $('[data-view="queue"]').hidden = n516;
  $('#view-workflow').hidden = n516 || state.activeView !== 'workflow';
  $('.page-intro h1').textContent = n516 ? 'Monitoring & letters' : 'Document workflow';
  $('.page-intro .eyebrow').textContent = project.displayName + (n516 ? ' / Monitoring submissions' : ' / Engineering submissions');
  $('#setup-banner').hidden = true;
  setN516Workspace(n516 ? project : null);
  renderProjectSwitcher();
  if (n516) {
    const records = await listHistory(project.projectId);
    if (state.activeProject !== project) return;
    state.history = records;
    switchView('workflow');
    return;
  }
  const [ready, queue, history] = await Promise.all([
    hasRequiredAssets(project),
    listQueue(project.projectId),
    listHistory(project.projectId),
  ]);
  if (state.activeProject !== project) return;
  $('#setup-banner').hidden = ready;
  state.queue = queue;
  state.history = history;
  syncQueuedDraftsIntoDocs();
  renderQueue();
  renderWorkflowGroups();
  updateFlowlineSummary();
  switchView(state.activeView);
}

/**
 * Ensure any drafts saved in IndexedDB queue (e.g. from earlier browser session)
 * also appear as Cover Letter flowline cards in waitingRef stage.
 */
function syncQueuedDraftsIntoDocs() {
  for (const q of state.queue) {
    const exists = state.docs.some((d) => d.queueId === q.id);
    if (!exists) {
      state.docs.push({
        id: `qdoc-${q.id}`,
        queueId: q.id,
        source: 'text',
        inputName: q.title,
        title: q.title,
        issueDate: q.issueDate,
        issueDateDisplay: q.issueDateDisplay,
        outputFilename: q.filename,
        detectedType: 'coverLetterStage1',
        userType: 'coverLetterStage1',
        manualOverride: false,
        reason: 'Waiting for Stage 2 reference number (loaded from queue)',
        status: 'waitingRef',
        draftBytes: q.docxBytes,
        outputBytes: q.docxBytes,
        outputRef: getProject().coverLetter.refPlaceholder,
        checks: [],
        passed: true,
        progressPct: 100,
        progressLabel: '',
        errorMessage: '',
      });
    }
  }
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
  if (isN516()) return;
  const files = Array.from(fileList).filter((f) => f.name.toLowerCase().endsWith('.pdf'));
  if (files.length === 0) {
    showToast('Please select PDF files.', 'error');
    return;
  }

  switchView('workflow');

  const project = getProject();
  const { projectId } = project;
  for (const file of files) {
    if (getProject() !== project) return;
    const id = generateId();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    const dupMatches = await findHistoryByHash(hash, projectId);
    if (getProject() !== project) return;

    const doc = {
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
      ocrPages: {},
      status: 'classifying',
      progressPct: 15,
      progressLabel: 'Reading PDF…',
      errorMessage: '',
      analysis: null,
      customPlacements: null,
      outputBytes: null,
      checks: [],
      passed: false,
    };
    state.docs.push(doc);
    renderWorkflowGroups();

    let pdfDoc;
    try {
      pdfDoc = await loadPdfDocument(bytes);
      const pageCount = pdfDoc.numPages;
      const scanned = [];
      let combinedText = '';
      let firstPageSize = null;
      for (let p = 1; p <= pageCount; p++) {
        doc.progressPct = Math.round((p / pageCount) * 50);
        doc.progressLabel = `Reading page ${p}/${pageCount}…`;
        renderWorkflowGroups();
        const info = await extractPageTextItems(pdfDoc, p);
        if (!state.docs.includes(doc)) return;
        if (p === 1) firstPageSize = { width: info.widthPt, height: info.heightPt };
        combinedText += ' ' + info.fullText;
        if (info.fullText.trim().length < 40) scanned.push(p);
        if (p >= 2 && classifyPdfFromText(combinedText, pageCount, firstPageSize).detectedType !== 'unsure') break;
      }

      let cls = classifyPdfFromText(combinedText, pageCount, firstPageSize);
      if (cls.detectedType === 'unsure' && scanned.length) {
        doc.reason = 'Scanned PDF — running local OCR…';
        let ocrText = combinedText;
        for (const p of scanned) {
          if (!state.docs.includes(doc)) return;
          doc.progressPct = 50 + Math.round((p / pageCount) * 45);
          doc.progressLabel = `OCR page ${p}/${pageCount}…`;
          renderWorkflowGroups();
          const { width, height } = (await pdfDoc.getPage(p)).getViewport({ scale: 1 });
          const dpi = Math.min(180, 72 * 3800 / Math.max(width, height));
          const rendered = await renderPageToCanvas(pdfDoc, p, dpi);
          try {
            const res = await runOcrOnCanvas(rendered.canvas);
            doc.ocrPages[p] = ocrItems(res, rendered.scale);
            ocrText += ' ' + res.text;
            if (classifyPdfFromText(ocrText, pageCount, firstPageSize).detectedType !== 'unsure') break;
          } finally {
            releaseCanvas(rendered.canvas);
          }
        }
        cls = classifyPdfFromText(ocrText, pageCount, firstPageSize);
        doc.usedOcr = true;
      }
      doc.detectedType = cls.detectedType;
      doc.userType = cls.detectedType === 'notInputCoverLetter' ? 'ignore' : cls.detectedType;
      doc.reason = cls.reason + (doc.usedOcr ? ' (via local OCR)' : '');
      await pdfDoc.destroy();
      pdfDoc = null;
      if (!state.docs.includes(doc)) return;
      if (['designDrawing', 'checkCert', 'iceCert'].includes(doc.userType)) {
        doc.progressLabel = 'Finding signature fields…';
        renderWorkflowGroups();
        // Preflight uses only the local image aspect ratio. Analysis never signs.
        try {
          const record = await getProjectFile(projectId, project.signing.signature);
          if (record && state.docs.includes(doc)) {
            const sigInfo = await getSignatureInfo(project);
            await getSigningAnalysis(doc, project, sigInfo);
          }
        } catch (error) {
          doc.reason += ' Preview unavailable: ' + error.message;
        }
      }
      doc.status = 'ready';
      doc.progressPct = 100;
      doc.progressLabel = '';
    } catch (err) {
      doc.detectedType = 'unsure';
      doc.userType = 'unsure';
      doc.reason = `Could not inspect PDF: ${err.message}`;
      doc.errorMessage = err.message;
      doc.status = 'error';
      doc.progressPct = 0;
      doc.progressLabel = '';
    } finally {
      await pdfDoc?.destroy().catch(() => {});
    }
    renderWorkflowGroups();
  }
}

function handlePastedText() {
  if (isN516()) return;
  const ta = $('#paste-input');
  const raw = ta.value.trim();
  if (!raw) return;

  const classified = classifyTextBatch(raw, getProject());
  const refBatch = [];
  for (const c of classified) {
    if (c.detectedType === 'coverLetterStage2') {
      refBatch.push(...(c.refNumbers || []));
      continue;
    }
    state.docs.push({
      id: generateId(),
      source: 'text',
      inputName: c.title || c.rawInput,
      rawInput: c.rawInput,
      title: c.title || '',
      issueDate: c.issueDate || '',
      issueDateDisplay: c.issueDateDisplay || '',
      outputFilename: c.outputFilename || '',
      refNumber: c.refNumber || '',
      detectedType: c.detectedType,
      userType: c.detectedType,
      manualOverride: false,
      reason: c.reason,
      status: 'ready',
      progressPct: 0,
      progressLabel: '',
      errorMessage: '',
      checks: [],
      passed: false,
      outputBytes: null,
      draftBytes: null,
      inspected: null,
      queueId: null,
    });
  }
  ta.value = '';
  renderWorkflowGroups();

  if (refBatch.length > 0) {
    openAssignConfirmation(refBatch);
  }
}

// ---------------------------------------------------------------------------
// Rendering Grouped Flowlines
// ---------------------------------------------------------------------------

function buildTypeOptions(selected) {
  return Object.entries(JOB_LABELS)
    .filter(([k]) => k !== 'notInputCoverLetter')
    .map(
      ([k, label]) =>
        `<option value="${k}" ${selected === k ? 'selected' : ''}>${escapeHtml(label)}</option>`
    )
    .join('');
}

function renderPrimaryAction(doc) {
  const pathKey = getFlowPathKey(doc);

  if (doc.status === 'classifying' || doc.status === 'processing' || doc.status === 'processingStage1' || doc.status === 'processingStage2') {
    return `<span class="mini-stage stage-processing"><span class="spinner-dot"></span>${escapeHtml(doc.progressLabel || 'Working…')}</span>`;
  }

  if (doc.userType === 'ignore') {
    return `<span class="status-badge">Ignored</span>`;
  }

  if (doc.userType === 'unsure') {
    return `<span class="status-badge status-warn">Pick type in Details</span>`;
  }

  if (doc.status === 'error') {
    return `<button type="button" class="btn btn-primary btn-sm" data-act="run-doc" data-id="${doc.id}">Retry</button>`;
  }

  if (pathKey === 'pdfSigning') {
    if (doc.status === 'ready') {
      const review = doc.analysis && !doc.customPlacements && requiresPlacementReview(doc.analysis.pages);
      if (review) {
        return `<button type="button" class="btn btn-primary btn-sm" data-act="adjust" data-id="${doc.id}">Review placement</button>`;
      }
      return `
        <button type="button" class="btn btn-secondary btn-sm" data-act="adjust" data-id="${doc.id}">${doc.customPlacements || doc.analysis ? 'Preview &amp; adjust' : 'Find signature'}</button>
        <button type="button" class="btn btn-primary btn-sm" data-act="run-doc" data-id="${doc.id}">Sign &amp; Flatten</button>
      `;
    }
    if (doc.status === 'readyToSave') {
      return `<button type="button" class="btn btn-primary btn-sm" data-act="save-output" data-id="${doc.id}">Save PDF</button>`;
    }
    return `
      <span class="mini-stage stage-done">✓ Done</span>
      <button type="button" class="btn btn-ghost btn-sm" data-act="save-output" data-id="${doc.id}">Save again</button>
    `;
  }

  if (doc.outputPdfBytes) {
    return `
      <button type="button" class="btn btn-secondary btn-sm" data-act="preview-docx" data-id="${doc.id}">Preview</button>
      <button type="button" class="btn btn-primary btn-sm" data-act="save-output" data-id="${doc.id}">Save .docx</button>
      <button type="button" class="btn btn-primary btn-sm" data-act="save-pdf" data-id="${doc.id}">Save PDF</button>
    `;
  }

  if (pathKey === 'coverLetterCombined' && doc.status === 'ready') {
    return `<button type="button" class="btn btn-primary btn-sm" data-act="run-doc" data-id="${doc.id}">Generate Final</button>`;
  }

  // coverLetter2Stage
  if (doc.status === 'ready') {
    return `<button type="button" class="btn btn-primary btn-sm" data-act="run-doc" data-id="${doc.id}">Create Stage 1</button>`;
  }
  if (doc.status === 'draftReady') {
    return `<button type="button" class="btn btn-primary btn-sm" data-act="save-draft" data-id="${doc.id}">Save Draft</button>`;
  }
  if (doc.status === 'waitingRef') {
    return `
      <form class="inline-ref-form" data-act="apply-ref-form" data-id="${doc.id}">
        <input type="text" class="input" name="refNum" placeholder="Ref # e.g. 15645" aria-label="Reference number" />
        <button type="submit" class="btn btn-primary btn-sm">Finalize</button>
      </form>
    `;
  }
  return '';
}

function renderPlacementSummary(doc) {
  const matched = (doc.customPlacements || doc.analysis.pages.map(page => ({
    ...page.placement, pageNumber: page.pageNumber,
  }))).filter(p => p.shouldSign);
  if (!doc.customPlacements && requiresPlacementReview(doc.analysis.pages)) {
    return '<div class="inline-warning">Confirm the signature field in the page preview before signing.</div>';
  }
  return `<div class="placement-summary">${doc.customPlacements ? 'Confirmed' : 'Detected'} on page ${matched.map(p => p.pageNumber).join(', ')}</div>`;
}

function renderDocCard(doc) {
  const isFinalCover =
    doc.source !== 'pdf' && ['readyToSave', 'saved'].includes(doc.status);
  const subLabel =
    doc.outputRef
      ? doc.outputRef
      : doc.issueDateDisplay
        ? doc.issueDateDisplay
        : doc.summary || '';

  const checksHtml = (doc.checks || []).length
    ? `<div class="checks-row">${doc.checks
        .map(
          (c) =>
            `<span class="status-badge ${c.ok ? 'status-safe' : 'status-warn'}" title="${escapeHtml(c.detail)}">${c.ok ? '✓' : '!'} ${escapeHtml(c.label)}</span>`
        )
        .join('')}</div>`
    : '';

  const dupHtml = doc.duplicateOf
    ? `<div class="inline-warning">
         <span><strong>Duplicate:</strong> Already processed on ${escapeHtml(doc.duplicateOf.timestampHkt)} as <code>${escapeHtml(doc.duplicateOf.outputName)}</code>.</span>
         <button type="button" class="btn btn-secondary btn-sm" data-act="ignore" data-id="${doc.id}">Ignore</button>
       </div>`
    : '';

  const errHtml =
    doc.status === 'error' && doc.errorMessage
      ? `<div class="inline-warning" style="border-color:var(--danger-border);background:var(--danger-soft);color:var(--danger);">
           <span><strong>Error:</strong> ${escapeHtml(doc.errorMessage)}</span>
         </div>`
      : '';

  const wordTip = isFinalCover
    ? '<div class="word-note">Check the downloaded PDF for letterhead placement and page breaks.</div>'
    : '';

  return `
    <article class="doc-row" data-doc-id="${doc.id}">
      <div class="doc-main">
        <div class="doc-title-col">
          <div class="doc-name">${escapeHtml(doc.inputName)}</div>
          <div class="doc-meta-line">
            ${subLabel ? `<span>${escapeHtml(subLabel)}</span>` : ''}
            <details class="details-toggle">
              <summary>Details ▾</summary>
              <div class="details-body">
                <div class="muted">${escapeHtml(doc.reason || '')}</div>
                <div class="item-filename-row">
                  <label for="type-${doc.id}">Type:</label>
                  <select id="type-${doc.id}" class="select select-compact" data-act="change-type" data-id="${doc.id}" ${doc.status !== 'ready' && doc.status !== 'error' ? 'disabled' : ''}>
                    ${buildTypeOptions(doc.userType)}
                  </select>
                </div>
                ${
                  doc.outputFilename
                    ? `<div class="item-filename-row">
                         <label for="out-${doc.id}">Output:</label>
                         <input id="out-${doc.id}" type="text" class="input" data-act="edit-filename" data-id="${doc.id}" value="${escapeHtml(doc.outputFilename)}" />
                       </div>`
                    : ''
                }
                ${wordTip}
                ${checksHtml}
              </div>
            </details>
          </div>
        </div>
        <div class="doc-actions">
          ${renderPrimaryAction(doc)}
          <button type="button" class="btn btn-danger-ghost btn-sm" data-act="remove" data-id="${doc.id}" title="Remove from list">✕</button>
        </div>
      </div>

      ${doc.analysis && doc.status === 'ready' ? renderPlacementSummary(doc) : ''}
      ${renderDocRail(doc)}
      ${errHtml}
      ${dupHtml}
    </article>
  `;
}

function renderWorkflowGroups() {
  const coverDocs = state.docs.filter((d) => getFlowPathKey(d) !== 'pdfSigning');
  const pdfDocs = state.docs.filter((d) => getFlowPathKey(d) === 'pdfSigning');

  const coverSection = $('#group-cover-letters');
  const pdfSection = $('#group-pdf-signing');

  coverSection.hidden = coverDocs.length === 0;
  pdfSection.hidden = pdfDocs.length === 0;

  $('#cover-count').textContent = coverDocs.length ? `(${coverDocs.length})` : '';
  $('#pdf-count').textContent = pdfDocs.length ? `(${pdfDocs.length})` : '';

  const coverReadyCount = coverDocs.filter(canProcessInBatch).length;
  const pdfReadyCount = pdfDocs.filter(canProcessInBatch).length;
  const pdfSaveableCount = pdfDocs.filter(
    d => d.outputBytes && (d.status === 'readyToSave' || d.status === 'saved')
  ).length;

  const btnCover = $('#btn-process-cover');
  btnCover.hidden = coverReadyCount < 2;
  btnCover.textContent = `Process all (${coverReadyCount})`;

  const btnPdf = $('#btn-process-pdf');
  btnPdf.hidden = pdfReadyCount < 2;
  btnPdf.textContent = `Sign all (${pdfReadyCount})`;

  const btnZip = $('#btn-download-zip');
  btnZip.hidden = pdfSaveableCount < 2;

  $('#cover-list').innerHTML = coverDocs.map(renderDocCard).join('');
  $('#pdf-list').innerHTML = pdfDocs.map(renderDocCard).join('');

  bindDocCardEvents();
  updateFlowlineSummary();
}

function bindDocCardEvents() {
  document.querySelectorAll('[data-act="run-doc"]').forEach((btn) =>
    btn.addEventListener('click', () => runSingleDoc(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="adjust"]').forEach((btn) =>
    btn.addEventListener('click', () => previewPdfDoc(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="save-draft"]').forEach((btn) =>
    btn.addEventListener('click', () => saveStage1DraftDoc(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="save-output"]').forEach((btn) =>
    btn.addEventListener('click', () => saveFinalDoc(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="save-pdf"]').forEach((btn) =>
    btn.addEventListener('click', () => saveFinalDoc(btn.dataset.id, true))
  );
  document.querySelectorAll('[data-act="preview-docx"]').forEach((btn) =>
    btn.addEventListener('click', () => previewDocxCard(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="remove"]').forEach((btn) =>
    btn.addEventListener('click', () => removeDocCard(btn.dataset.id))
  );
  document.querySelectorAll('[data-act="ignore"]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const d = state.docs.find((x) => x.id === btn.dataset.id);
      if (d) {
        d.userType = 'ignore';
        renderWorkflowGroups();
      }
    })
  );
  document.querySelectorAll('[data-act="change-type"]').forEach((sel) =>
    sel.addEventListener('change', (e) => {
      const d = state.docs.find((x) => x.id === sel.dataset.id);
      if (!d) return;
      d.userType = e.target.value;
      d.manualOverride = d.userType !== d.detectedType;
      d.status = 'ready';
      d.errorMessage = '';
      d.outputBytes = null;
      d.analysis = null;
      d.customPlacements = null;
      renderWorkflowGroups();
    })
  );
  document.querySelectorAll('[data-act="edit-filename"]').forEach((inp) =>
    inp.addEventListener('change', (e) => {
      const d = state.docs.find((x) => x.id === inp.dataset.id);
      if (!d) return;
      const val = e.target.value.trim();
      d.outputFilename =
        d.source === 'pdf' ? ensurePdfExtension(val) : val.endsWith('.docx') ? val : `${val}.docx`;
      if (d.outputPdfBytes) d.outputPdfFilename = replaceDocxExtWithPdf(d.outputFilename);
      e.target.value = d.outputFilename;
    })
  );
  document.querySelectorAll('[data-act="apply-ref-form"]').forEach((form) =>
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const refNum = new FormData(form).get('refNum')?.toString().trim() || '';
      applyInlineStage2(form.dataset.id, refNum);
    })
  );
}

// ---------------------------------------------------------------------------
// Per-Document Actions
// ---------------------------------------------------------------------------

async function runSingleDoc(docId, batch = false) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc) return;
  const project = getProject();

  doc.errorMessage = '';
  try {
    if (doc.userType === 'coverLetterStage1') {
      doc.status = 'processingStage1';
      doc.progressPct = 35;
      doc.progressLabel = 'Creating Stage 1…';
      renderWorkflowGroups();

      const templateBytes = await getTemplateBytes(project);
      const draft = await createStage1Draft({
        templateBytes,
        title: doc.title || doc.inputName,
        issueDate: doc.issueDate || null,
        projectConfig: project,
      });
      const inspected = await inspectCoverLetterDocx(draft.bytes);
      const outName = doc.outputFilename || draft.filename;
      const qa = checkCoverLetter({
        stage: 1,
        filename: outName,
        inspected,
        expectedRef: project.coverLetter.refPlaceholder,
      });

      const qEntry = await addQueueItem({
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
        inputName: doc.inputName,
        inputHash: await sha256Hex(draft.bytes),
        outputName: outName,
        refUsed: draft.meta.ourRef,
        manualOverride: doc.manualOverride,
      });

      doc.queueId = qEntry.id;
      doc.draftBytes = draft.bytes;
      doc.outputBytes = draft.bytes;
      doc.outputFilename = outName;
      doc.outputRef = draft.meta.ourRef;
      doc.inspected = inspected;
      doc.checks = qa.checks;
      doc.passed = qa.passed;
      doc.status = 'draftReady';
      doc.progressPct = 100;
      doc.progressLabel = '';

      const queue = await listQueue(project.projectId);
      if (getProject().projectId !== project.projectId) return;
      state.queue = queue;
      renderQueue();
      renderWorkflowGroups();
      showToast('Stage 1 draft ready — click "Save Draft".', 'success');
    } else if (doc.userType === 'coverLetterCombined') {
      doc.status = 'processing';
      doc.progressPct = 40;
      doc.progressLabel = 'Generating…';
      renderWorkflowGroups();

      const templateBytes = await getTemplateBytes(project);
      const draft = await createStage1Draft({
        templateBytes,
        title: doc.title || doc.inputName,
        issueDate: doc.issueDate || null,
        projectConfig: project,
      });
      doc.progressPct = 75;
      doc.progressLabel = `Applying #${doc.refNumber}…`;
      renderWorkflowGroups();

      const finalDoc = await applyStage2Ref({
        draftBytes: draft.bytes,
        refNumber: doc.refNumber,
        draftFilename: doc.outputFilename || draft.filename,
        projectConfig: project,
      });
      const { inspected, qa, pdfBytes } = await prepareFinalOutputs(finalDoc);
      await addHistoryEntry({
        timestampHkt: getHktDateParts().isoHkt,
        projectId: project.projectId,
        jobType: 'coverLetterCombined',
        inputName: doc.inputName,
        inputHash: await sha256Hex(finalDoc.bytes),
        outputName: finalDoc.filename,
        refUsed: finalDoc.meta.ourRef,
        manualOverride: doc.manualOverride,
      });

      doc.outputBytes = finalDoc.bytes;
      doc.outputPdfBytes = pdfBytes;
      doc.outputPdfFilename = replaceDocxExtWithPdf(finalDoc.filename);
      doc.outputFilename = finalDoc.filename;
      doc.outputRef = finalDoc.meta.ourRef;
      doc.inspected = inspected;
      doc.checks = qa.checks;
      doc.passed = qa.passed;
      doc.status = 'readyToSave';
      doc.progressPct = 100;
      doc.progressLabel = '';
      renderWorkflowGroups();
      showToast(`Final DOCX and PDF ready (${finalDoc.meta.ourRef}).`, 'success');
    } else if (['designDrawing', 'checkCert', 'iceCert'].includes(doc.userType)) {
      doc.status = 'processing';
      doc.progressPct = 12;
      doc.progressLabel = 'Detecting anchor…';
      renderWorkflowGroups();

      const sigInfo = await getSignatureInfo(project);
      const analysis = await getSigningAnalysis(doc, project, sigInfo);
      if (!state.docs.includes(doc)) return;
      if (!doc.customPlacements && requiresPlacementReview(analysis.pages)) {
        doc.status = 'ready';
        doc.progressPct = 0;
        doc.progressLabel = '';
        renderWorkflowGroups();
        if (!batch) await previewPdfDoc(doc.id);
        else showToast(doc.inputName + ' needs signature review.', 'warning');
        return;
      }

      const placements =
        doc.customPlacements ||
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
      if (flagged.length > 0) {
        const proceed = window.confirm(
          `"${doc.inputName}" appears to already have dark ink in the signature spot on page ${flagged
            .map((f) => f.pageNumber)
            .join(', ')}.\n\nClick OK to sign anyway, or Cancel to adjust.`
        );
        if (!proceed) {
          doc.analysis = analysis;
          doc.status = 'ready';
          doc.progressPct = 0;
          doc.progressLabel = '';
          renderWorkflowGroups();
          return;
        }
      }

      const outFilename = ensurePdfExtension(doc.outputFilename || doc.inputName);
      const signed = await signAndFlattenPdf({
        pdfBytes: doc.bytes,
        sigInfo,
        placements,
        dpi: analysis.dpi,
        onProgress: ({ page, total }) => {
          doc.progressPct = 15 + Math.round((page / total) * 75);
          doc.progressLabel = `Signing ${page}/${total}…`;
          renderWorkflowGroups();
        },
      });
      doc.progressPct = 95;
      doc.progressLabel = 'Checking PDF…';
      renderWorkflowGroups();

      const qa = await checkSignedPdf({
        inputFilename: doc.inputName,
        outputFilename: outFilename,
        expectedPages: analysis.pages,
        outputBytes: signed.bytes,
      });

      await addHistoryEntry({
        timestampHkt: getHktDateParts().isoHkt,
        projectId: project.projectId,
        jobType: doc.userType,
        inputName: doc.inputName,
        inputHash: doc.hash,
        outputName: outFilename,
        manualOverride: doc.manualOverride,
        notes: `${signed.pageCount}p @ ${signed.dpi} DPI`,
      });

      const signedCount = placements.filter((p) => p.shouldSign).length;
      doc.outputBytes = signed.bytes;
      doc.outputFilename = outFilename;
      doc.checks = qa.checks;
      doc.passed = qa.passed;
      doc.summary = `${signedCount}/${signed.pageCount}p · ${signed.dpi} DPI`;
      doc.status = 'readyToSave';
      doc.progressPct = 100;
      doc.progressLabel = '';
      renderWorkflowGroups();
      showToast(`Signed ${outFilename} — ready to save!`, 'success');
    }
  } catch (err) {
    doc.status = 'error';
    doc.progressPct = 0;
    doc.progressLabel = '';
    doc.errorMessage = err.message || 'Processing failed.';
    renderWorkflowGroups();
    showToast(`${doc.inputName}: ${doc.errorMessage}`, 'error', 6000);
  }
}

async function saveStage1DraftDoc(docId) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc || !doc.draftBytes) return;
  const res = await saveFile(
    doc.outputFilename,
    doc.draftBytes,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  doc.status = 'waitingRef';
  renderWorkflowGroups();
  showToast(`Stage 1 saved to Downloads: ${res.location}`, 'success');
}

async function prepareFinalOutputs(finalDoc) {
  const inspected = await inspectCoverLetterDocx(finalDoc.bytes);
  const qa = checkCoverLetter({
    stage: 2,
    filename: finalDoc.filename,
    inspected,
    expectedRef: finalDoc.meta.ourRef,
  });
  const missing = new Set();
  const pdfBytes = await docxToPdfBytes(finalDoc.bytes, { missing });
  if (missing.size) {
    qa.passed = false;
    qa.checks.push({
      label: 'PDF contains replacement characters. Check before sending.',
      ok: false,
      detail: 'Unsupported characters: ' + [...missing].join(' '),
    });
  }
  qa.checks.push({ label: 'Final PDF generated', ok: true, detail: replaceDocxExtWithPdf(finalDoc.filename) });
  return { inspected, qa, pdfBytes };
}

async function applyInlineStage2(docId, refNum) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc) return;
  if (!/^\d{4,6}$/.test(refNum)) {
    showToast('Enter a 4–6 digit reference number (e.g. 15645).', 'error');
    return;
  }

  const project = getProject();
  doc.stage2Started = true;
  doc.status = 'processingStage2';
  doc.progressPct = 50;
  doc.progressLabel = `Applying #${refNum}…`;
  renderWorkflowGroups();

  try {
    const finalDoc = await applyStage2Ref({
      draftBytes: doc.draftBytes,
      refNumber: refNum,
      draftFilename: doc.outputFilename,
      projectConfig: project,
    });
    const { inspected, qa, pdfBytes } = await prepareFinalOutputs(finalDoc);

    if (doc.queueId) {
      await deleteQueueItem(doc.queueId);
      doc.queueId = null;
    }
    await addHistoryEntry({
      timestampHkt: getHktDateParts().isoHkt,
      projectId: project.projectId,
      jobType: 'coverLetterStage2',
      inputName: doc.outputFilename,
      inputHash: await sha256Hex(finalDoc.bytes),
      outputName: finalDoc.filename,
      refUsed: finalDoc.meta.ourRef,
    });

    doc.outputBytes = finalDoc.bytes;
    doc.outputPdfBytes = pdfBytes;
    doc.outputPdfFilename = replaceDocxExtWithPdf(finalDoc.filename);
    doc.outputRef = finalDoc.meta.ourRef;
    doc.inspected = inspected;
    doc.checks = qa.checks;
    doc.passed = qa.passed;
    doc.status = 'readyToSave';
    doc.progressPct = 100;
    doc.progressLabel = '';

    const queue = await listQueue(project.projectId);
    if (getProject().projectId !== project.projectId) return;
    state.queue = queue;
    renderQueue();
    renderWorkflowGroups();
    showToast(`Final DOCX and PDF ready (${finalDoc.meta.ourRef})!`, 'success');
  } catch (err) {
    doc.status = 'error';
    doc.errorMessage = err.message;
    renderWorkflowGroups();
    showToast(err.message, 'error');
  }
}

async function saveFinalDoc(docId, asPdf = false) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc || !(asPdf ? doc.outputPdfBytes : doc.outputBytes)) return;
  const mime = asPdf || doc.source === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const res = asPdf
    ? await saveFile(doc.outputPdfFilename, doc.outputPdfBytes, mime)
    : await saveFile(doc.outputFilename, doc.outputBytes, mime);
  doc.status = 'saved';
  renderWorkflowGroups();
  showToast(
    res.method === 'folder'
      ? `Saved to ${res.location}`
      : `Saved to Downloads: ${res.location}`,
    'success'
  );
}

async function getSigningAnalysis(doc, project, sigInfo) {
  if (!doc.analysis) {
    doc.analysis = await analyzePdfForSigning({
      pdfBytes: doc.bytes,
      jobType: doc.userType,
      sigInfo,
      projectConfig: project,
      ocrPages: doc.ocrPages,
    });
  }
  return doc.analysis;
}

async function previewPdfDoc(docId) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc) return;
  try {
    const project = getProject();
    const sigInfo = await getSignatureInfo(project);
    if (!doc.analysis) showToast('Locating signature lines…');
    const analysis = await getSigningAnalysis(doc, project, sigInfo);
    if (!state.docs.includes(doc) || doc.status !== 'ready') return;
    await openPdfAdjustModal({
      title: doc.outputFilename,
      pdfBytes: doc.bytes,
      analysis,
      previous: doc.customPlacements,
      inkThreshold: project.signing.alreadySignedWarningThreshold ?? 0.015,
      sigInfo,
      onSavePlacements: (placements) => {
        doc.customPlacements = placements;
        renderWorkflowGroups();
        showToast('Signature placement updated.', 'success');
      },
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function previewDocxCard(docId) {
  const doc = state.docs.find((d) => d.id === docId);
  if (!doc || !doc.outputBytes) return;
  const stage = doc.status === 'draftReady' || doc.status === 'waitingRef' ? 1 : 2;
  const inspected = doc.inspected || (await inspectCoverLetterDocx(doc.outputBytes));
  await openDocxPreviewModal({
    filename: doc.outputFilename,
    docxBytes: doc.outputBytes,
    inspected,
    stage,
  });
}

async function removeDocCard(docId) {
  const doc = state.docs.find((d) => d.id === docId);
  if (doc?.queueId && doc.status !== 'saved') {
    await deleteQueueItem(doc.queueId);
    state.queue = await listQueue(getProject().projectId);
    renderQueue();
  }
  state.docs = state.docs.filter((d) => d.id !== docId);
  renderWorkflowGroups();
}

function canProcessInBatch(doc) {
  return ['ready', 'error'].includes(doc.status)
    && !['ignore', 'unsure'].includes(doc.userType)
    && (!doc.analysis || doc.customPlacements || !requiresPlacementReview(doc.analysis.pages));
}

async function processGroupReady(isPdfGroup) {
  const targets = state.docs.filter(doc =>
    (getFlowPathKey(doc) === 'pdfSigning') === isPdfGroup && canProcessInBatch(doc)
  );
  for (const doc of targets) {
    if (!state.docs.includes(doc)) return;
    if (canProcessInBatch(doc)) await runSingleDoc(doc.id, true);
  }
}

// ---------------------------------------------------------------------------
// Queue Tab (FIFO Batch Assignment)
// ---------------------------------------------------------------------------

function renderQueue() {
  const el = $('#queue-list');
  $('#queue-count').textContent = state.queue.length;
  if (state.queue.length === 0) {
    el.innerHTML = `<div class="empty-state"><p>No drafts are waiting for a reference number.</p></div>`;
    updateFlowlineSummary();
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
            <button type="button" class="btn btn-ghost btn-sm" data-qact="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="btn btn-ghost btn-sm" data-qact="down" data-idx="${idx}" ${idx === state.queue.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="btn btn-secondary btn-sm" data-qact="dl" data-id="${q.id}">Save draft</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-qact="rm" data-id="${q.id}">✕</button>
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
      const qid = btn.dataset.id;
      await deleteQueueItem(qid);
      state.docs = state.docs.filter((d) => d.queueId !== qid);
      state.queue = await listQueue(getProject().projectId);
      renderQueue();
      renderWorkflowGroups();
    })
  );
  updateFlowlineSummary();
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

function openAssignConfirmation(refNumbers) {
  if (state.queue.length === 0) {
    showToast('No cover-letter drafts are waiting for a reference number.', 'error');
    return;
  }
  const pairCount = Math.min(state.queue.length, refNumbers.length);
  const pairs = [];
  for (let i = 0; i < pairCount; i++) {
    pairs.push({ queueItem: state.queue[i], refNumber: refNumbers[i] });
  }
  const unused = refNumbers.slice(pairCount);
  state.pendingAssign = { pairs, unused };

  $('#assign-modal-body').innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>FIFO</th><th>Reference #</th><th>Draft Title</th></tr></thead>
        <tbody>
          ${pairs
            .map(
              (p, i) => `<tr><td>#${i + 1}</td><td><code>${escapeHtml(getProject().coverLetter.refFinalFormat.replace('{number}', p.refNumber))}</code></td><td>${escapeHtml(p.queueItem.title)}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
    ${unused.length ? `<div class="inline-warning" style="margin-top:10px;">Unused ref(s): <code>${escapeHtml(unused.join(', '))}</code></div>` : ''}
  `;
  $('#assign-modal').hidden = false;
}

async function confirmAssignStage2() {
  if (!state.pendingAssign) return;
  const { pairs } = state.pendingAssign;
  state.pendingAssign = null;
  $('#assign-modal').hidden = true;

  for (const pair of pairs) {
    if (pair.queueItem.projectId !== getProject().projectId) return;
    let doc = state.docs.find((d) => d.queueId === pair.queueItem.id);
    if (!doc) {
      doc = {
        id: `qdoc-${pair.queueItem.id}`,
        queueId: pair.queueItem.id,
        source: 'text',
        inputName: pair.queueItem.title,
        title: pair.queueItem.title,
        outputFilename: pair.queueItem.filename,
        draftBytes: pair.queueItem.docxBytes,
        userType: 'coverLetterStage1',
        status: 'waitingRef',
      };
      state.docs.push(doc);
    }
    await applyInlineStage2(doc.id, pair.refNumber);
  }
  $('#quick-ref-input').value = '';
  switchView('workflow');
}

// ---------------------------------------------------------------------------
// History & Setup Tabs
// ---------------------------------------------------------------------------

async function refreshHistoryView() {
  const project = getProject();
  const records = await listHistory(project.projectId);
  if (getProject() !== project) return;
  state.history = records;
  renderHistoryTable($('#history-search').value || '');
}

function renderHistoryTable(query) {
  const q = query.trim().toLowerCase();
  const rows = q
    ? state.history.filter(
        (h) =>
          (h.inputName || '').toLowerCase().includes(q) ||
          (h.outputName || '').toLowerCase().includes(q) ||
          (h.refUsed || '').toLowerCase().includes(q)
      )
    : state.history;

  const wrap = $('#history-table-wrap');
  if (rows.length === 0) {
    wrap.innerHTML = `<div class="empty-state"><p>No matching history records.</p></div>`;
    return;
  }
  wrap.innerHTML = `
    <table>
      <thead><tr><th>Time (HKT)</th><th>Job</th><th>Output</th><th>Ref</th><th>Hash</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r) => `<tr>
              <td style="white-space:nowrap;">${escapeHtml(r.timestampHkt)}</td>
              <td>${escapeHtml(r.jobType)}</td>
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
  const workspaceOnly = isN516();
  for (const tab of ['builder', 'project']) {
    $('.tab-btn[data-tab="' + tab + '"]').hidden = workspaceOnly;
    $('#tab-' + tab).replaceChildren();
  }
  if (workspaceOnly) switchSettingsTab('pack');
  const folderName = getDirectoryName();

  $('#tab-pack').innerHTML = `
    <div class="settings-card">
      <strong>Save location</strong>
      <p class="muted small">Default: clicking <strong>Save</strong> downloads straight to your PC <strong>Downloads</strong> folder.</p>
      <div class="btn-group">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-pick-folder">${folderName ? `Folder: ${escapeHtml(folderName)}` : 'Choose custom folder (optional)…'}</button>
        ${folderName ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-reset-folder">Reset to Downloads</button>` : ''}
      </div>
    </div>
    <div class="settings-card">
      <strong>Import Setup Pack (.zip)</strong>
      <input id="inp-setup-pack" type="file" accept=".zip" class="input" />
    </div>
    <div class="settings-card">
      <strong>Full Backup &amp; Restore</strong>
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
      showToast(`Outputs will save to "${name}".`, 'success');
      renderSettingsTabs();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  const resetBtn = $('#btn-reset-folder');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      clearOutputDirectory();
      showToast('Reset to Downloads folder.', 'success');
      renderSettingsTabs();
    });
  }
  $('#inp-setup-pack').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const { importedProjects } = await importSetupPack(file);
      state.sigCache.clear();
      await reloadProjectsAndState(importedProjects[0]);
      showToast('Setup pack loaded!', 'success');
      switchView('workflow');
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });
  $('#btn-export-backup').addEventListener('click', async () => {
    const { blob, filename } = await exportFullBackupBlob();
    triggerBrowserDownload(blob, filename);
    showToast(`Backup saved: ${filename}`, 'success');
  });
  $('#inp-restore-backup').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      await restoreFullBackup(file);
      state.sigCache.clear();
      await reloadProjectsAndState(await getMeta('activeProjectId'));
      showToast('Backup restored!', 'success');
      switchView('workflow');
    } catch (err) {
      showToast(err.message, 'error', 6000);
    }
  });

  if (workspaceOnly) return;
  $('#tab-builder').innerHTML = `
    <div class="settings-card">
      <strong>Load template &amp; signature directly</strong>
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
      showToast('Please select both .docx and .png files.', 'error');
      return;
    }
    const packBlob = await buildSetupPackBlob({
      projectConfig: DEFAULT_ANDERSON_PROJECT,
      templateBytes: new Uint8Array(await tplFile.arrayBuffer()),
      signatureBytes: new Uint8Array(await sigFile.arrayBuffer()),
    });
    await importSetupPack(packBlob);
    triggerBrowserDownload(packBlob, 'anderson-setup-pack.zip');
    state.sigCache.clear();
    await reloadProjectsAndState(DEFAULT_ANDERSON_PROJECT.projectId);
    showToast('Setup complete!', 'success');
    switchView('workflow');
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
    await saveProject(updated);
    await reloadProjectsAndState();
    showToast('Settings saved.', 'success');
  });
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) =>
    btn.addEventListener('click', () => switchView(btn.dataset.view))
  );
  document.querySelectorAll('.flow-step').forEach((btn) =>
    btn.addEventListener('click', () => switchView(btn.dataset.flowTarget || 'workflow'))
  );
  document.querySelectorAll('.tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.tab))
  );
  $('#btn-banner-import').addEventListener('click', () => {
    switchView('setup');
    switchSettingsTab('pack');
  });
  $('#btn-banner-builder').addEventListener('click', () => {
    switchView('setup');
    switchSettingsTab('builder');
  });

  const dropzone = $('#dropzone');
  const fileInput = $('#file-input');
  dropzone.addEventListener('click', e => {
    if (e.target !== fileInput) fileInput.click();
  });
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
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
  $('#btn-process-cover').addEventListener('click', () => processGroupReady(false));
  $('#btn-process-pdf').addEventListener('click', () => processGroupReady(true));

  $('#btn-clear-cover').addEventListener('click', () => {
    state.docs = state.docs.filter((d) => getFlowPathKey(d) === 'pdfSigning' || d.status !== 'saved');
    renderWorkflowGroups();
  });
  $('#btn-clear-pdf').addEventListener('click', () => {
    state.docs = state.docs.filter((d) => getFlowPathKey(d) !== 'pdfSigning' || d.status !== 'saved');
    renderWorkflowGroups();
  });
  $('#btn-download-zip').addEventListener('click', () => {
    const outs = state.docs
      .filter((d) => getFlowPathKey(d) === 'pdfSigning' && d.outputBytes && (d.status === 'readyToSave' || d.status === 'saved'))
      .map((d) => ({ filename: d.outputFilename, bytes: d.outputBytes }));
    if (outs.length) {
      downloadBatchAsZip(outs, `anderson-signed-${getHktDateParts().yyyymmdd}.zip`);
      showToast('Saved signed PDFs zip to Downloads.', 'success');
    }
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

  $('#history-search').addEventListener('input', (e) => renderHistoryTable(e.target.value));
  $('#btn-export-json').addEventListener('click', () => {
    triggerBrowserDownload(
      new Blob([JSON.stringify(state.history, null, 2)], { type: 'application/json' }),
      `${getProject().projectId}-history-${getHktDateParts().yyyymmdd}.json`
    );
  });
  $('#btn-export-csv').addEventListener('click', () => {
    const headers = ['timestampHkt', 'projectId', 'jobType', 'inputName', 'outputName', 'refUsed', 'inputHash'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [headers.join(','), ...state.history.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
    triggerBrowserDownload(
      new Blob([csv], { type: 'text/csv' }),
      `${getProject().projectId}-history-${getHktDateParts().yyyymmdd}.csv`
    );
  });

  $('#project-select').addEventListener('change', async (e) => {
    const id = e.target.value;
    e.target.disabled = true;
    try {
      await setMeta('activeProjectId', id);
      await reloadProjectsAndState(id);
    } finally {
      e.target.disabled = false;
    }
  });
}

init().catch((err) => {
  console.error(err);
  showToast(`Startup error: ${err.message}`, 'error', 8000);
});
