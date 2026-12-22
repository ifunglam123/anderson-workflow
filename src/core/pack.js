/**
 * Setup pack import (with SHA-256 verification), in-browser pack creator,
 * full state backup export, and restore.
 */

import JSZip from 'jszip';
import { sha256Hex } from './hash.js';
import { validateProjectConfig } from './projects.js';
import {
  listProjects,
  listProjectFiles,
  listAllQueue,
  listCounters,
  listHistory,
  getMeta,
  setMeta,
  saveProject,
  saveProjectFile,
  addQueueItem,
  saveCounter,
  addHistoryEntry,
  clearAllData,
} from './storage.js';
import { DEFAULT_ANDERSON_PROJECT, getHktDateParts } from './config.js';

function guessMime(path) {
  const lower = path.toLowerCase();
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.json')) return 'application/json';
  return 'application/octet-stream';
}

/**
 * Import a setup pack (.zip) containing setup.json, projects/<id>/project.json, templates, assets,
 * and optional migration/queue.json + migration/stage1/*.docx.
 */
export async function importSetupPack(fileOrBytes) {
  const zip = await JSZip.loadAsync(fileOrBytes);
  const setupEntry = zip.file('setup.json');
  if (!setupEntry) {
    throw new Error('Invalid setup pack: missing setup.json at root.');
  }
  const setup = JSON.parse(await setupEntry.async('string'));

  // Verify SHA-256 hashes if listed in setup.json
  const warnings = [];
  if (setup.checksums && typeof setup.checksums === 'object') {
    for (const [path, expectedHash] of Object.entries(setup.checksums)) {
      const entry = zip.file(path);
      if (!entry) {
        throw new Error(`Setup pack checksum check failed: missing file "${path}".`);
      }
      const bytes = await entry.async('uint8array');
      const actualHash = await sha256Hex(bytes);
      if (actualHash.toLowerCase() !== String(expectedHash).toLowerCase()) {
        throw new Error(`Checksum mismatch for "${path}". Expected ${expectedHash}, got ${actualHash}.`);
      }
    }
  } else {
    warnings.push('setup.json did not include a checksums map; files were imported without SHA-256 verification.');
  }

  const projectIds = Array.isArray(setup.projects) ? setup.projects : [];
  if (projectIds.length === 0) {
    throw new Error('setup.json lists no projects.');
  }

  const importedProjects = [];
  for (const pid of projectIds) {
    const cfgPath = `projects/${pid}/project.json`;
    const cfgEntry = zip.file(cfgPath);
    if (!cfgEntry) {
      throw new Error(`Missing ${cfgPath} in setup pack.`);
    }
    const config = JSON.parse(await cfgEntry.async('string'));
    const prefix = `projects/${pid}/`;
    const fileMap = new Map();
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!entry.dir && name.startsWith(prefix) && name !== cfgPath) {
        fileMap.set(name.slice(prefix.length), entry);
      }
    }
    const validation = validateProjectConfig(config, fileMap);
    if (!validation.valid) {
      throw new Error(`Invalid ${cfgPath}: ${validation.errors.join(' ')}`);
    }

    await saveProject(config);
    for (const [relPath, entry] of fileMap.entries()) {
      const bytes = await entry.async('uint8array');
      await saveProjectFile(config.projectId, relPath, bytes, guessMime(relPath));
    }
    importedProjects.push(config.projectId);
  }

  // Optional migration queue
  let migratedQueueCount = 0;
  const migQueueEntry = zip.file('migration/queue.json');
  if (migQueueEntry) {
    const migItems = JSON.parse(await migQueueEntry.async('string'));
    if (Array.isArray(migItems)) {
      for (const item of migItems) {
        const draftPath = item.file || `migration/stage1/${item.filename}`;
        const draftEntry = zip.file(draftPath);
        if (!draftEntry) {
          warnings.push(`Migration draft not found: ${draftPath}`);
          continue;
        }
        const bytes = await draftEntry.async('uint8array');
        await addQueueItem({
          projectId: item.projectId || importedProjects[0],
          title: item.title,
          issueDate: item.issueDate,
          issueDateDisplay: item.issueDateDisplay,
          filename: item.filename,
          docxBytes: bytes,
          createdAt: item.createdAt,
        });
        migratedQueueCount++;
      }
    }
  }

  if (importedProjects.length > 0) {
    await setMeta('activeProjectId', importedProjects[0]);
  }

  return { importedProjects, migratedQueueCount, warnings };
}

/**
 * In-browser helper: create a valid anderson-setup-pack.zip from a user's
 * local template (.docx) and signature (.png), with zero CLI tools needed.
 */
export async function buildSetupPackBlob({
  projectConfig = DEFAULT_ANDERSON_PROJECT,
  templateBytes,
  signatureBytes,
}) {
  const zip = new JSZip();
  const pid = projectConfig.projectId;
  const cfgBytes = new TextEncoder().encode(JSON.stringify(projectConfig, null, 2));
  const files = {};
  files[`projects/${pid}/project.json`] = cfgBytes;
  if (templateBytes) {
    files[`projects/${pid}/${projectConfig.coverLetter.template}`] = new Uint8Array(templateBytes);
  }
  if (signatureBytes) {
    files[`projects/${pid}/${projectConfig.signing.signature}`] = new Uint8Array(signatureBytes);
  }

  const checksums = {};
  for (const [path, bytes] of Object.entries(files)) {
    checksums[path] = await sha256Hex(bytes);
    zip.file(path, bytes);
  }

  const setup = {
    packVersion: 1,
    createdAt: getHktDateParts().isoHkt,
    projects: [pid],
    checksums,
  };
  zip.file('setup.json', JSON.stringify(setup, null, 2));

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

/**
 * Export full IndexedDB state into a backup .zip file.
 */
export async function exportFullBackupBlob() {
  const zip = new JSZip();
  const projects = await listProjects();
  const files = await listProjectFiles();
  const queue = await listAllQueue();
  const counters = await listCounters();
  const history = await listHistory();
  const activeProjectId = await getMeta('activeProjectId');

  const checksums = {};
  const addBytes = async (path, bytes) => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    checksums[path] = await sha256Hex(u8);
    zip.file(path, u8);
  };

  for (const p of projects) {
    const bytes = new TextEncoder().encode(JSON.stringify(p, null, 2));
    await addBytes(`projects/${p.projectId}/project.json`, bytes);
  }

  for (const f of files) {
    await addBytes(`projects/${f.projectId}/${f.relativePath}`, f.data);
  }

  const queueMeta = [];
  for (const q of queue) {
    const qPath = `queue/${q.id}.docx`;
    await addBytes(qPath, q.docxBytes);
    queueMeta.push({
      id: q.id,
      projectId: q.projectId,
      title: q.title,
      issueDate: q.issueDate,
      issueDateDisplay: q.issueDateDisplay,
      filename: q.filename,
      createdAt: q.createdAt,
      order: q.order,
      file: qPath,
    });
  }

  const hkt = getHktDateParts();
  const backup = {
    backupVersion: 1,
    exportedAt: hkt.isoHkt,
    activeProjectId: activeProjectId || projects[0]?.projectId || 'anderson',
    projects: projects.map((p) => p.projectId),
    queue: queueMeta,
    counters,
    history,
    checksums,
  };

  zip.file('backup.json', JSON.stringify(backup, null, 2));
  await setMeta('lastBackupAt', hkt.isoHkt);

  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  return {
    blob,
    filename: `anderson-backup-${hkt.yyyymmdd}.zip`,
  };
}

/**
 * Restore full state from a backup .zip (or setup pack if backup.json absent).
 */
export async function restoreFullBackup(fileOrBytes) {
  const zip = await JSZip.loadAsync(fileOrBytes);
  const backupEntry = zip.file('backup.json');
  if (!backupEntry) {
    if (zip.file('setup.json')) {
      return importSetupPack(fileOrBytes);
    }
    throw new Error('Invalid backup archive: missing backup.json.');
  }

  const backup = JSON.parse(await backupEntry.async('string'));
  if (backup.checksums) {
    for (const [path, expected] of Object.entries(backup.checksums)) {
      const entry = zip.file(path);
      if (!entry) throw new Error(`Backup corrupt: missing ${path}`);
      const bytes = await entry.async('uint8array');
      const actual = await sha256Hex(bytes);
      if (actual.toLowerCase() !== String(expected).toLowerCase()) {
        throw new Error(`Backup checksum mismatch for ${path}`);
      }
    }
  }

  await clearAllData();

  for (const pid of backup.projects || []) {
    const cfgEntry = zip.file(`projects/${pid}/project.json`);
    if (!cfgEntry) continue;
    const config = JSON.parse(await cfgEntry.async('string'));
    await saveProject(config);

    const prefix = `projects/${pid}/`;
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!entry.dir && name.startsWith(prefix) && name !== `${prefix}project.json`) {
        const bytes = await entry.async('uint8array');
        const rel = name.slice(prefix.length);
        await saveProjectFile(pid, rel, bytes, guessMime(rel));
      }
    }
  }

  for (const q of backup.queue || []) {
    const entry = zip.file(q.file);
    if (!entry) continue;
    const bytes = await entry.async('uint8array');
    await addQueueItem({
      id: q.id,
      projectId: q.projectId,
      title: q.title,
      issueDate: q.issueDate,
      issueDateDisplay: q.issueDateDisplay,
      filename: q.filename,
      docxBytes: bytes,
      createdAt: q.createdAt,
      order: q.order,
    });
  }

  for (const c of backup.counters || []) {
    await saveCounter(c.key, c.value);
  }

  for (const h of backup.history || []) {
    await addHistoryEntry(h);
  }

  if (backup.activeProjectId) {
    await setMeta('activeProjectId', backup.activeProjectId);
  }

  return {
    projectsCount: (backup.projects || []).length,
    queueCount: (backup.queue || []).length,
    historyCount: (backup.history || []).length,
  };
}
