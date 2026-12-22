import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Copies pdf.js worker and tesseract.js offline worker/wasm/traineddata
 * into dist/vendor/ so the deployed app makes ZERO external CDN requests.
 */
function copyOfflineVendors() {
  const copies = [
    {
      from: 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
      to: 'vendor/pdfjs/pdf.worker.min.mjs',
    },
    {
      from: 'node_modules/tesseract.js/dist/worker.min.js',
      to: 'vendor/tesseract/worker.min.js',
    },
    {
      from: 'node_modules/tesseract.js-core/tesseract-core.wasm.js',
      to: 'vendor/tesseract/core/tesseract-core.wasm.js',
    },
    {
      from: 'node_modules/tesseract.js-core/tesseract-core.wasm',
      to: 'vendor/tesseract/core/tesseract-core.wasm',
    },
    {
      from: 'node_modules/tesseract.js-core/tesseract-core-simd.wasm.js',
      to: 'vendor/tesseract/core/tesseract-core-simd.wasm.js',
    },
    {
      from: 'node_modules/tesseract.js-core/tesseract-core-simd.wasm',
      to: 'vendor/tesseract/core/tesseract-core-simd.wasm',
    },
    {
      from: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
      to: 'vendor/tesseract/lang/eng.traineddata.gz',
    },
  ];

  return {
    name: 'copy-offline-vendors',
    closeBundle() {
      const outDir = path.resolve('dist');
      for (const item of copies) {
        const src = path.resolve(item.from);
        if (!fs.existsSync(src)) continue;
        const dest = path.join(outDir, item.to);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      }
      // Copy Cloudflare Pages _headers into dist/
      const headersSrc = path.resolve('_headers');
      if (fs.existsSync(headersSrc)) {
        fs.copyFileSync(headersSrc, path.join(outDir, '_headers'));
      }
    },
  };
}

export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  plugins: [copyOfflineVendors()],
});
