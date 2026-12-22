---
trigger: always_on
---

# Anderson Workflow: PDF Anchor & Service Worker Rules

## 1. ICE Certificate Signature Anchor (`detectIceCertAnchor` in `src/pdf/anchors.js`)

- **Identify the engineer's `Signed:` line by context, not line index**: locate `"Wilson & Associates"` in the text layer and select the nearest `Signed:` line directly above it. Do not rely on hard-coded line counts.
- **Word-by-word letter-only bounds for `"Cheung Yiu Sun"`**: read the `Name:` line directly below the engineer's `Signed:` line word-by-word, stripping leading/trailing underscores and whitespace from each text item so split tokens like `"_______Cheung"`, `"Yiu"`, `"Sun_______"` produce exact letter-only horizontal bounds.
- **Visual underline scan & deduplication**: scan horizontal underlines in the left half of the A4 page (`x` in `[0.06*W, 0.45*W]`, `y` in `[0.55*H, 0.84*H]`, `length` in `[0.16*W, 0.36*W]`) and deduplicate runs within `6 pt` vertically, keeping the longest run per underline (prevents the `0.7 pt` duplicate stroke below the contractor's `Name:` line from confusing detection).
- **Horizontal centering**: center on the `"Cheung Yiu Sun"` letter-only midpoint if it falls inside the engineer's `Signed:` underline span; otherwise center on `(left + right) / 2` of that underline. Never use whole-line `x1` or a fixed offset.
- **Vertical placement & sizing**: place the signature bottom `~2.6 pt` (`11 px @ 300 DPI`) above the `Signed:` underline; width `~66 pt` (`275 px @ 300 DPI`) or `~88%` of the name width (clamped sensibly).
- **Safety refusal**: if the computed signature center is past the right end of the engineer's `Signed:` underline (`~230 pt`) or overlaps `"Date:"`, **do not auto-place** — return `{ shouldSign: false, needsManualCheck: true }` requesting manual placement in **Preview / Adjust**.

## 2. Service Worker Caching (`public/sw.js`)

- Use a **network-first** fetch strategy for same-origin `http:`/`https:` `GET` requests: always fetch the latest HTML/JS/CSS when online, update the cache on HTTP `200` `basic` responses, and fall back to cached entries when offline.
- Never intercept `blob:`, `data:`, non-`GET`, or cross-origin requests.
- Bump `CACHE_NAME` (e.g., `'anderson-workflow-v6'`) on every release that changes app shell assets or caching strategy.

## 3. Live-Commit Verification

- Before finishing a push/release task, verify that:
  - Regression tests (`npm test`) pass cleanly.
  - The intended target repository and branch (`ifunglam123/anderson-workflow`, `main` branch — never `anderson-workflow-v2` unless explicitly requested) has the committed changes pushed and confirmed via `git log` / remote check.
  - Any cache version bump in `public/sw.js` matches the release.

## 4. Strict No-Private-Assets Rule

- **Never commit, track, or bundle** private engineering assets or sample documents in this repository or `dist/`:
  - `wil.png` (signature image)
  - Any `.docx` files (e.g., `cover-letter-template.docx`)
  - Any `.pdf` files
  - Any `.zip` files (e.g., setup packs or handover packs)
- Always load private assets at runtime via **Setup & Backup → Import Setup Pack** (IndexedDB).
