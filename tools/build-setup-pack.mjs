/**
 * CLI helper to build a verified setup-pack.zip from real local assets.
 * Usage:
 *   node tools/build-setup-pack.mjs --assets /path/to/02-assets/anderson --out ./anderson-setup-pack.zip
 * Note: Private assets (wil.png, cover-letter-template.docx) are NEVER copied into src/ or dist/.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { DEFAULT_ANDERSON_PROJECT, getHktDateParts } from '../src/core/config.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--assets' && argv[i + 1]) args.assets = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.assets || !args.out) {
    console.error('Usage: node tools/build-setup-pack.mjs --assets <dir> --out <output.zip>');
    process.exit(1);
  }
  const tplPath = path.join(args.assets, 'cover-letter-template.docx');
  const sigPath = path.join(args.assets, 'wil.png');
  if (!fs.existsSync(tplPath) || !fs.existsSync(sigPath)) {
    console.error(`Missing required files in ${args.assets}: cover-letter-template.docx and/or wil.png`);
    process.exit(1);
  }

  const zip = new JSZip();
  const pid = DEFAULT_ANDERSON_PROJECT.projectId;
  const files = {
    [`projects/${pid}/project.json`]: Buffer.from(JSON.stringify(DEFAULT_ANDERSON_PROJECT, null, 2)),
    [`projects/${pid}/${DEFAULT_ANDERSON_PROJECT.coverLetter.template}`]: fs.readFileSync(tplPath),
    [`projects/${pid}/${DEFAULT_ANDERSON_PROJECT.signing.signature}`]: fs.readFileSync(sigPath),
  };

  const checksums = {};
  for (const [rel, buf] of Object.entries(files)) {
    checksums[rel] = sha256(buf);
    zip.file(rel, buf);
  }

  const setup = {
    packVersion: 1,
    createdAt: getHktDateParts().isoHkt,
    projects: [pid],
    checksums,
  };
  zip.file('setup.json', JSON.stringify(setup, null, 2));

  const outBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, outBuf);
  console.log(`Created ${args.out} (${outBuf.length} bytes) with ${Object.keys(checksums).length} verified files.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
