/**
 * SHA-256 hashing using Web Crypto API (works in modern browsers and Node 20+).
 */

export async function sha256Hex(bufferOrBytes) {
  const bytes =
    bufferOrBytes instanceof Uint8Array
      ? bufferOrBytes
      : bufferOrBytes instanceof ArrayBuffer
        ? new Uint8Array(bufferOrBytes)
        : new Uint8Array(await bufferOrBytes.arrayBuffer());
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const hashArray = Array.from(new Uint8Array(digest));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}
