# Video Preview Feature — Design Spec

Date: 2026-11-28
Status: Approved (Approach 2 selected by user)
Base Extension Spec: `docs/superpowers/specs/2026-11-28-video-preview-design.md`

---

## 1. Intent & Why

Add visual video previews to the Chrome MV3 Video Downloader popup so the user can tell detected videos apart at a glance (thumbnails) and optionally play/scrub direct and HLS videos inside the popup before downloading, while keeping strict privacy (zero extra network requests until the user clicks **Preview**).

---

## 2. Goals & Non-Goals

### Goals
1. **Zero-request page-captured thumbnails in the popup list:**
   - `content/detector.ts` captures a scaled (`max 160x90`, JPEG `0.65`) `thumbnailDataUrl` from decoded `<video>` elements (`readyState >= 2 && videoWidth > 0`) via `<canvas>`, and reads `<video poster>` (`posterUrl`) as fallback.
   - Because MSE/HLS/DASH players use `blob:` on `<video>` while `webRequest` detects the real `.m3u8`/`.mpd` URL, `detector.ts` captures both per-URL `entries` and the page's primary `<video>` thumbnail (`pagePreview`), stored strictly in `chrome.storage.session` per tab.
   - Video cards (`direct` non-audio, `hls`, `dash`) display the thumbnail (or a clean SVG placeholder if cross-origin canvas readback is blocked and no `poster` exists). Audio-only items omit video thumbnails.
2. **On-demand inline video player in the popup (Direct + HLS):**
   - Never auto-loads or auto-plays when the popup opens.
   - Clicking **Preview** on a `direct` (video) or `hls` item expands an inline `<video controls muted playsinline>` player inside that card (at most one active preview at a time).
   - **Direct video** (`.mp4`, `.webm`, `.mov`, `.m4v`, etc.) plays natively in `<video>`.
   - **HLS (`.m3u8`)** plays via locally bundled `hls.js` (`hls.js/dist/hls.light.mjs` preferred for compact bundle size), using the user's selected variant URL if inspected or the manifest URL directly otherwise.
   - If the stream carries `Referer`/`Origin`, the background service worker acquires transient session `declarativeNetRequest` rules (`tabIds: [-1]`, `requestDomains`) for the manifest and any cross-host CDN domains discovered during `hls.js` loading, and releases them immediately when preview closes or when the popup closes (`chrome.runtime.connect` `onDisconnect`).
3. **DASH (`.mpd`) page-focus fallback:**
   - Shows the captured page thumbnail (or placeholder) and a **Focus** button that scrolls the active tab's `<video>` element into view and briefly highlights it, avoiding bundling a heavy full DASH runtime (`dashjs`).

### Non-Goals
- Bundling `dashjs` or playing `.mpd` streams inside the popup.
- Auto-fetching video frames or manifests in the background before the user clicks **Preview**.
- Persisting thumbnails to `chrome.storage.local` or disk.

---

## 3. Privacy, Security & Lifecycle Guarantees

- **Zero unrequested traffic on popup open:** Thumbnails captured from `<video>` frames are `data:image/jpeg;base64,...` strings (no network request). If a `poster` URL is an external `http:`/`https:` URL and `<canvas>` capture was unavailable, `<img loading="lazy">` falls back cleanly to a placeholder on `onerror`.
- **Popup-close DNR cleanup:** The popup opens a `chrome.runtime.connect({ name: 'popup-preview' })` port. When the user closes the popup (or clicks **Close**), the background service worker's `onDisconnect` / `STOP_PREVIEW` handler immediately removes all active preview DNR session rules (also tracked in `chrome.storage.session` for SW restart resilience).
- **Content script isolation:** `src/content/detector.ts` remains free of runtime imports (`import type` only) so `dist/content.js` continues to build as a standalone IIFE.
