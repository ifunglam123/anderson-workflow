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

  // The English LSTM worker requests a different core from the legacy engine.
  for (const variant of ['lstm', 'simd-lstm']) {
    const file = 'tesseract-core-' + variant + '.wasm.js';
    copies.push({ from: 'node_modules/tesseract.js-core/' + file, to: 'vendor/tesseract/core/' + file });
  }
  return {
    configureServer(server) {
      const assets = new Map(copies.map(item => ['/' + item.to, item.from]));
      server.middlewares.use((request, response, next) => {
        const source = assets.get(request.url.split('?')[0]);
        if (!source) return next();
        response.setHeader('Content-Type', source.endsWith('.js') || source.endsWith('.mjs')
          ? 'text/javascript' : 'application/octet-stream');
        fs.createReadStream(path.resolve(source)).on('error', next).pipe(response);
      });
    },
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
      // Include lazy chunks and both local workers on the first offline visit.
      const assets = fs.readdirSync(path.join(outDir, 'assets')).map(name => './assets/' + name);
      const shell = ['./', './index.html', ...assets, ...copies.map(item => './' + item.to)];
      const sw = path.join(outDir, 'sw.js');
      fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(
        "const SHELL = ['./', './index.html'];", 'const SHELL = ' + JSON.stringify(shell) + ';'
      ));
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
