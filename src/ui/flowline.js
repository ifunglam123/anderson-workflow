/**
 * Per-document horizontal flowline rail component.
 * Renders distinct work paths for:
 *  - Cover Letter (2-stage): Input -> Stage 1 -> Save Draft -> Wait Ref # -> Stage 2 -> Done
 *  - Cover Letter (1-step):  Input -> Generate -> Save .docx/.pdf -> Done
 *  - PDF Signing:            Upload -> Detect -> Sign & Flatten -> Save PDF
 */

import { escapeHtml } from './dom.js';

export const FLOW_PATHS = {
  coverLetter2Stage: [
    { key: 'input', label: 'Input' },
    { key: 'stage1', label: 'Stage 1' },
    { key: 'saveDraft', label: 'Save Draft' },
    { key: 'waitRef', label: 'Wait Ref #' },
    { key: 'stage2', label: 'Stage 2' },
    { key: 'done', label: 'Save .docx/.pdf' },
  ],
  coverLetterCombined: [
    { key: 'input', label: 'Input' },
    { key: 'generate', label: 'Generate' },
    { key: 'saveFinal', label: 'Save .docx/.pdf' },
    { key: 'done', label: 'Done' },
  ],
  pdfSigning: [
    { key: 'upload', label: 'Upload' },
    { key: 'detect', label: 'Detect' },
    { key: 'sign', label: 'Sign & Flatten' },
    { key: 'savePdf', label: 'Save PDF' },
  ],
};

/**
 * Determine which flowline path applies to a document item.
 */
export function getFlowPathKey(item) {
  if (item.source === 'pdf' || ['designDrawing', 'checkCert', 'iceCert'].includes(item.userType)) {
    return 'pdfSigning';
  }
  if (item.userType === 'coverLetterCombined') {
    return 'coverLetterCombined';
  }
  return 'coverLetter2Stage';
}

/**
 * Map an item's live lifecycle state to { activeIdx, mode, connectorPct }.
 * mode: 'ready' | 'processing' | 'waiting' | 'done' | 'error'
 */
export function computeFlowState(item) {
  const pathKey = getFlowPathKey(item);
  const steps = FLOW_PATHS[pathKey];

  if (item.status === 'error') {
    const errIdx = pathKey === 'pdfSigning' ? 2 : item.stage2Started ? 4 : 1;
    return { pathKey, steps, activeIdx: errIdx, mode: 'error', connectorPct: 0 };
  }

  if (pathKey === 'pdfSigning') {
    if (item.status === 'classifying') {
      return { pathKey, steps, activeIdx: 1, mode: 'processing', connectorPct: item.progressPct ?? 40 };
    }
    if (item.status === 'ready') {
      return { pathKey, steps, activeIdx: 2, mode: 'ready', connectorPct: 0 };
    }
    if (item.status === 'processing') {
      return { pathKey, steps, activeIdx: 2, mode: 'processing', connectorPct: item.progressPct ?? 50 };
    }
    if (item.status === 'readyToSave') {
      return { pathKey, steps, activeIdx: 3, mode: 'waiting', connectorPct: 100 };
    }
    // saved / done
    return { pathKey, steps, activeIdx: steps.length, mode: 'done', connectorPct: 100 };
  }

  if (pathKey === 'coverLetterCombined') {
    if (item.status === 'ready') {
      return { pathKey, steps, activeIdx: 1, mode: 'ready', connectorPct: 0 };
    }
    if (item.status === 'processing') {
      return { pathKey, steps, activeIdx: 1, mode: 'processing', connectorPct: item.progressPct ?? 50 };
    }
    if (item.status === 'readyToSave') {
      return { pathKey, steps, activeIdx: 2, mode: 'waiting', connectorPct: 100 };
    }
    return { pathKey, steps, activeIdx: steps.length, mode: 'done', connectorPct: 100 };
  }

  // coverLetter2Stage
  if (item.status === 'ready') {
    return { pathKey, steps, activeIdx: 1, mode: 'ready', connectorPct: 0 };
  }
  if (item.status === 'processingStage1') {
    return { pathKey, steps, activeIdx: 1, mode: 'processing', connectorPct: item.progressPct ?? 50 };
  }
  if (item.status === 'draftReady') {
    // Draft built; highlight Save Draft (user can save draft OR jump straight to ref #)
    return { pathKey, steps, activeIdx: 2, mode: 'waiting', connectorPct: 100 };
  }
  if (item.status === 'waitingRef') {
    // Draft saved (or queued from earlier session); waiting for Stage 2 ref #
    return { pathKey, steps, activeIdx: 3, mode: 'waiting', connectorPct: 100 };
  }
  if (item.status === 'processingStage2') {
    return { pathKey, steps, activeIdx: 4, mode: 'processing', connectorPct: item.progressPct ?? 60 };
  }
  if (item.status === 'readyToSave') {
    // Stage 2 DOCX and PDF ready to download
    return { pathKey, steps, activeIdx: 5, mode: 'waiting', connectorPct: 100 };
  }
  // saved / done
  return { pathKey, steps, activeIdx: steps.length, mode: 'done', connectorPct: 100 };
}

/**
 * Render the horizontal node rail for one document card.
 */
export function renderDocRail(item) {
  const { steps, activeIdx, mode, connectorPct } = computeFlowState(item);

  const nodesHtml = steps
    .map((step, i) => {
      const isDone = i < activeIdx;
      const isActive = i === activeIdx;
      const nodeClasses = ['rail-node'];
      if (isDone) nodeClasses.push('is-done');
      else if (isActive) nodeClasses.push('is-active', `mode-${mode}`);
      else nodeClasses.push('is-upcoming');

      const marker = isDone ? '✓' : isActive && mode === 'error' ? '!' : String(i + 1);

      let connectorHtml = '';
      if (i < steps.length - 1) {
        const lineClasses = ['rail-connector'];
        let fillPct = 0;
        if (i < activeIdx - 1) {
          lineClasses.push('is-filled');
          fillPct = 100;
        } else if (i === activeIdx - 1) {
          lineClasses.push('is-filled');
          fillPct = 100;
        } else if (isActive && mode === 'processing') {
          lineClasses.push('is-animating');
          fillPct = Math.max(8, Math.min(100, connectorPct));
        }
        connectorHtml = `<div class="${lineClasses.join(' ')}"><span class="rail-connector-fill" style="width:${fillPct}%"></span></div>`;
      }

      return `
        <div class="${nodeClasses.join(' ')}" ${isActive ? 'aria-current="step"' : ''}>
          <span class="rail-dot">${marker}</span>
          <span class="rail-label">${escapeHtml(step.label)}</span>
        </div>
        ${connectorHtml}
      `;
    })
    .join('');

  return `<div class="doc-rail" role="list" aria-label="Document workflow progress">${nodesHtml}</div>`;
}
