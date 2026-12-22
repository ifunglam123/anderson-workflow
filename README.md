# Anderson Workflow System

Zero-backend, offline-capable static web application for **Anderson** engineering document workflows (Wilson & Associates Ltd.).

- **No installation required**: opens directly in Microsoft Edge or Google Chrome as a normal web URL (no PWA install prompt, no local software).
- **No server, no uploads, no AI**: all PDF signing, flattening, OCR, and `.docx` editing run inside the browser.
- **Private assets stay off the host**: `cover-letter-template.docx`, `wil.png`, and samples are **never** placed in this repo or `dist/`. Load them at runtime using **Setup & Backup → Import Setup Pack** (or **Create Setup Pack** directly in your browser).

## Build & Deploy (Cloudflare Pages / GitHub Pages)

On a machine with internet access to `registry.npmjs.org`:

```bash
cd anderson-system
npm install
npm test
npm run build
```

Upload the generated `dist/` folder to **Cloudflare Pages** (recommended — automatically enforces `_headers` strict Content-Security-Policy) or **GitHub Pages**.

`vite.config.js` bundles all runtime libraries and copies `pdf.worker.min.mjs` + `tesseract.js` English worker/WASM/`eng.traineddata.gz` into `dist/vendor/` so the app makes **zero external network calls**.

## Creating `anderson-setup-pack.zip`

Either:
1. Open the app → **Setup & Backup → Create Setup Pack** → select your local `cover-letter-template.docx` and `wil.png` → loads straight into IndexedDB and downloads `anderson-setup-pack.zip`.
2. Or run the CLI helper:
   ```bash
   node tools/build-setup-pack.mjs --assets /path/to/02-assets/anderson --out ./anderson-setup-pack.zip
   ```

## Daily Use

1. Drop PDFs or paste submission titles / reference numbers (`20261217 Updated Piazza Details`, `15645-15646`, or `20261217 Title | 15645`).
2. Confirm detected types (dropdown on every item).
3. For PDFs, click **Preview / Adjust** to inspect or nudge/resize the signature box; already-signed boxes trigger a dark-ink warning.
4. Click **Process ready items**.
5. For final **Stage 2** cover letters (`.docx`), open in **Microsoft Word** and choose **File > Save As > PDF** keeping the same base name.
6. Export a backup `.zip` regularly from **Setup & Backup**.
