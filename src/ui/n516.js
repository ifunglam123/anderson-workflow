import JSZip from 'jszip';
import { getHktDateParts } from '../core/config.js';
import { sha256Hex } from '../core/hash.js';
import { triggerBrowserDownload, saveFile } from '../core/save.js';
import { addHistoryEntry, getProjectFile, saveProjectFile, saveProject } from '../core/storage.js';
import { N516_PROJECT, JOB_NAMES, fillLetter, letterName, checkReport } from '../core/n516.js';
import { docxToPdfBytes, replaceDocxExtWithPdf } from '../docx/to-pdf.js';
import { loadPdfDocument, extractPageTextItems, renderPageToCanvas, releaseCanvas } from '../pdf/renderer.js';
import { runOcrOnCanvas } from '../classify/ocr.js';
import { $, showToast } from './dom.js';

let project;
let job;
let revision = 0;
const id = N516_PROJECT.projectId;
const value = key => $('#n516-' + key).value.trim();

function status(message = '', error = false) {
  const result = $('#n516-result');
  result.hidden = !message;
  result.dataset.error = String(error);
  const summary = document.createElement('pre');
  summary.textContent = message;
  result.replaceChildren(summary);
}

function output(label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm';
  button.textContent = label;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
  $('#n516-result').append(button);
}

function templatePath() {
  return project[job]?.template || N516_PROJECT[job].template;
}

async function readTemplate(file) {
  if (file) return new Uint8Array(await file.arrayBuffer());
  const record = await getProjectFile(id, templatePath());
  if (!record) throw new Error('Select a DOCX template for this letter.');
  return record.data;
}

async function updateTemplateHint() {
  const current = revision;
  const saved = await getProjectFile(id, templatePath());
  if (current !== revision) return;
  $('#n516-source-note').textContent = saved
    ? 'Saved locally: ' + templatePath().split('/').pop() + '. Choose a file to override it.'
    : 'Choose a local Word template. Save it here to reuse it in this browser.';
}

function defaultTitle(title) {
  return JOB_NAMES[job] + (title ? ' - ' + title : '');
}

function suggestName() {
  $('#n516-output').placeholder = letterName(defaultTitle(value('title')), value('ref'), '');
}

function selectJob(key) {
  revision++;
  job = key;
  const report = job === 'monitoringReport';
  $('#n516-form').reset();
  $('#n516-fields').disabled = false;
  $('#n516-heading').textContent = JOB_NAMES[job];
  $('#n516-file').accept = report ? '.pdf' : '.docx';
  $('#n516-file-label').textContent = report ? 'Monitoring report PDF' : 'Word template (.docx)';
  $('#n516-file').required = report;
  $('#n516-title').required = !report;
  $('#n516-letter').hidden = report;
  $('#n516-tokens').hidden = report;
  $('#n516-checks').hidden = !report;
  $('#n516-monitor').hidden = job !== 'monitoringLetter';
  $('#n516-run').textContent = report ? 'Check report' : 'Generate letter';
  for (const button of $('#n516-jobs').children) {
    const current = button.dataset.job === job;
    button.setAttribute('aria-pressed', String(current));
    button.className = 'btn ' + (current ? 'btn-primary' : 'btn-secondary');
  }
  $('#n516-source-note').textContent = report
    ? 'Find page numbers for references and phrases. The source PDF stays on your device.'
    : '';
  if (!report) {
    $('#n516-marker').value = project[job]?.refPlaceholder || '{{reference}}';
    updateTemplateHint().catch(error => status(error.message, true));
  }
  $('#n516-date').value = getHktDateParts().display;
  suggestName();
  status();
}

export function setN516Workspace(config) {
  revision++;
  project = config;
  $('#n516-form').reset();
  status();
  const nav = $('#n516-jobs');
  nav.replaceChildren();
  if (!config) return;
  $('#n516-form').hidden = false;
  for (const key of config.enabledJobs) {
    if (!Object.hasOwn(JOB_NAMES, key)) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.job = key;
    button.textContent = JOB_NAMES[key];
    button.onclick = () => selectJob(key);
    nav.append(button);
  }
  if (nav.firstChild) selectJob(nav.firstChild.dataset.job);
  else {
    $('#n516-fields').disabled = true;
    status('No N516 letter or monitoring tasks are enabled in this setup pack.', true);
  }
}

async function saveTemplate(file, current) {
  if (!file) throw new Error('Select a Word template first.');
  const bytes = await readTemplate(file);
  const zip = await JSZip.loadAsync(bytes);
  if (!zip.file('word/document.xml')) throw new Error('Select a valid DOCX template.');
  if (revision !== current) return;
  const path = templatePath();
  if (await getProjectFile(id, path)) {
    if (revision !== current) return;
    if (!window.confirm('Replace the stored ' + JOB_NAMES[job] + ' template for N516?')) return status();
  }
  const updated = {
    ...project,
    [job]: { ...project[job], template: path, refPlaceholder: value('marker') || '{{reference}}' },
  };
  if (revision !== current) return;
  await saveProject(updated);
  await saveProjectFile(id, path, bytes, file.type);
  if (revision !== current) return;
  Object.assign(project, updated);
  $('#n516-file').value = '';
  await updateTemplateHint();
  if (revision === current) status('Template saved for this N516 letter type.');
}

async function record(type, inputName, bytes, outputName, reference) {
  await addHistoryEntry({
    projectId: id, jobType: JOB_NAMES[type], timestampHkt: getHktDateParts().isoHkt,
    inputName, inputHash: await sha256Hex(bytes), outputName, refUsed: reference,
  });
}

async function generateLetter(file, current) {
  const type = job;
  const fields = {
    title: value('title'), date: value('date'), reference: value('ref'),
    period: value('period'), interim: value('interim'),
  };
  const filename = letterName(defaultTitle(fields.title), fields.reference, value('output'));
  const inputName = file?.name || templatePath().split('/').pop();
  const marker = value('marker');
  const template = await readTemplate(file);
  if (revision !== current) return;
  const bytes = await fillLetter(template, fields, marker);
  if (revision !== current) return;
  const save = async (name, data, mime) => {
    if (revision !== current) return;
    await saveFile(name, data, mime);
    await record(type, inputName, bytes, name, fields.reference);
    if (current === revision) showToast('Saved ' + name, 'success');
  };
  status(filename + '  ·  ' + (fields.reference || 'Reference omitted'));
  output('Save DOCX', () => save(filename, bytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
  const missing = new Set();
  try {
    const pdf = await docxToPdfBytes(bytes, { missing });
    if (current !== revision) return;
    if (missing.size) throw new Error('Unsupported characters: ' + [...missing].join(' '));
    output('Save PDF', () => save(replaceDocxExtWithPdf(filename), pdf, 'application/pdf'));
  } catch (err) {
    if (current === revision) $('#n516-result pre').textContent += '\nPDF unavailable. ' + err.message;
  }
}

async function inspectReport(file, current) {
  const terms = value('terms');
  const useOcr = $('#n516-ocr').checked;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdf = await loadPdfDocument(bytes);
  const pages = [];
  const scans = [];
  const unreadable = [];
  try {
    for (let index = 1; index <= pdf.numPages; index++) {
      if (current !== revision) return;
      status('Reading page ' + index + ' of ' + pdf.numPages + '…');
      const info = await extractPageTextItems(pdf, index);
      let text = info.fullText.trim();
      if (revision !== current) return;
      if (!text && useOcr) {
        const dpi = Math.min(180, 72 * 3600 / Math.max(info.widthPt, info.heightPt));
        const rendered = await renderPageToCanvas(pdf, index, dpi);
        try {
          text = (await runOcrOnCanvas(rendered.canvas)).text.trim();
          scans.push(index);
        } finally {
          releaseCanvas(rendered.canvas);
        }
      }
      if (!text) unreadable.push(index);
      pages.push(text);
    }
  } finally {
    await pdf.destroy();
  }
  if (current !== revision) return;
  const checks = checkReport(pages, terms);
  const summary = [
    file.name + ' · ' + pages.length + ' pages',
    scans.length ? 'OCR pages: ' + scans.join(', ') : '',
    unreadable.length ? 'Check manually, no readable text on pages ' + unreadable.join(', ') : '',
    ...checks.map(item => item.term + ' — ' + (item.pages.length ? 'page ' + item.pages.join(', ') : 'not found')),
  ].filter(Boolean).join('\n');
  const name = file.name.replace(/\.pdf$/i, '') + '-review.txt';
  status(summary);
  output('Save review', async () => {
    triggerBrowserDownload(new Blob([summary], { type: 'text/plain;charset=utf-8' }), name);
    await record('monitoringReport', file.name, bytes, name, '');
  });
  const text = document.createElement('details');
  const label = document.createElement('summary');
  label.textContent = 'Read extracted text';
  const pre = document.createElement('pre');
  pre.textContent = pages.map((page, i) => 'Page ' + (i + 1) + '\n' + page).join('\n\n');
  text.append(label, pre);
  $('#n516-result').append(text);
}

async function processInput(saveLocal) {
  const current = ++revision;
  const file = $('#n516-file').files[0];
  $('#n516-fields').disabled = true;
  status('Processing locally…');
  try {
    if (saveLocal) await saveTemplate(file, current);
    else if (job === 'monitoringReport') await inspectReport(file, current);
    else await generateLetter(file, current);
  } catch (error) {
    if (current === revision) status(error.message, true);
  } finally {
    if (current === revision) $('#n516-fields').disabled = false;
  }
}

export function bindN516() {
  const form = $('#n516-form');
  form.addEventListener('submit', event => {
    event.preventDefault();
    processInput(false);
  });
  form.addEventListener('input', () => {
    status();
    suggestName();
  });
  $('#n516-store').onclick = () => processInput(true);
  $('#n516-reset').onclick = event => {
    event.preventDefault();
    selectJob(job);
  };
}
