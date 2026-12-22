/**
 * File saving utilities.
 * Default "Save" downloads directly to the browser's Downloads folder (one click, no dialog).
 * Users can optionally choose a custom output folder in the Setup tab.
 */

import JSZip from 'jszip';

let cachedDirectoryHandle = null;

export function hasDirectoryHandle() {
  return Boolean(cachedDirectoryHandle);
}

export function getDirectoryName() {
  return cachedDirectoryHandle?.name || null;
}

export function clearOutputDirectory() {
  cachedDirectoryHandle = null;
}

export async function pickOutputDirectory() {
  if (!window.showDirectoryPicker) {
    throw new Error('Folder picker is not supported in this browser; files will save to Downloads.');
  }
  const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
  cachedDirectoryHandle = handle;
  return handle.name;
}

export async function saveFile(filename, bytesOrBlob, mimeType = 'application/octet-stream') {
  const blob =
    bytesOrBlob instanceof Blob
      ? bytesOrBlob
      : new Blob([bytesOrBlob], { type: mimeType });

  // If user explicitly chose a session output folder in Setup, write directly there.
  if (cachedDirectoryHandle) {
    try {
      const fileHandle = await cachedDirectoryHandle.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { method: 'folder', location: `${cachedDirectoryHandle.name}/${filename}` };
    } catch {
      // Permission may have been revoked; fall back to Downloads
      cachedDirectoryHandle = null;
    }
  }

  // Default: direct one-click download straight to the PC's Downloads folder.
  triggerBrowserDownload(blob, filename);
  return { method: 'download', location: filename };
}

export function triggerBrowserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function downloadBatchAsZip(outputs, zipFilename = 'anderson-outputs.zip') {
  const zip = new JSZip();
  const usedNames = new Map();
  for (const out of outputs) {
    let name = out.filename;
    if (usedNames.has(name)) {
      const count = usedNames.get(name) + 1;
      usedNames.set(name, count);
      const dot = name.lastIndexOf('.');
      name = dot > 0 ? `${name.slice(0, dot)} (${count})${name.slice(dot)}` : `${name} (${count})`;
    } else {
      usedNames.set(name, 1);
    }
    zip.file(name, out.bytes);
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  triggerBrowserDownload(blob, zipFilename);
}
