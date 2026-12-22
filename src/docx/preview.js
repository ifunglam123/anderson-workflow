/**
 * Safe wrapper around docx-preview (JSZip loaded globally first as required by docx-preview).
 * Preview only — layout may differ from Microsoft Word.
 */

import JSZip from 'jszip';

export async function renderDocxPreview(docxBytes, containerEl) {
  // Ensure JSZip is attached to window before docx-preview loads
  if (typeof window !== 'undefined' && !window.JSZip) {
    window.JSZip = JSZip;
  }
  const { renderAsync } = await import('docx-preview');
  containerEl.innerHTML = '';
  const buffer = docxBytes instanceof Uint8Array
    ? docxBytes.buffer.slice(docxBytes.byteOffset, docxBytes.byteOffset + docxBytes.byteLength)
    : docxBytes;

  await renderAsync(buffer, containerEl, null, {
    className: 'docx-preview-doc',
    inWrapper: true,
    ignoreWidth: false,
    ignoreHeight: false,
    breakPages: true,
    useBase64URL: true,
  });
}
