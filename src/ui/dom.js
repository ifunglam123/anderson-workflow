/**
 * Small DOM helpers (zero framework overhead).
 */

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function showToast(message, variant = 'default', durationMs = 3800) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast${variant === 'error' ? ' toast-error' : variant === 'success' ? ' toast-success' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}
