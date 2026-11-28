# Privacy-First Chrome Video Downloader Extension — Design Spec

Date: 2026-11-28
Status: Approved (builder-reviewed; defaults accepted for immediate implementation)

---

## 1. Intent & Why

Build a personal, self-owned **Chrome Manifest V3 (MV3)** video downloader modeled on Video DownloadHelper's broad format support, without installing a third-party browser extension or any external desktop companion software.

The primary motivation is **privacy and control**:
- Every line of code lives in this repository and is loaded locally via Chrome Developer Mode (`Load unpacked`).
- Zero telemetry, zero analytics, zero remote script/WASM loading, and zero persistent logging of browsing or download history inside the extension.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Broad format detection:**
   - **Direct media files** by URL extension and HTTP `Content-Type` header (`video/*`, `audio/*`, `.mp4`, `.webm`, `.mov`, `.m4v`, `.mkv`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.wav`, `.flac`), even when URLs omit file extensions.
   - **HLS (`.m3u8`)** (`application/vnd.apple.mpegurl`, `application/x-mpegurl`): master playlists (variant quality selection + separate audio renditions) and complete VOD media playlists (MPEG-TS `.ts` segments and fMP4 `.m4s`/`.mp4` segments, including standard `AES-128` encrypted segments when the key URI is accessible).
   - **DASH (`.mpd`)** (`application/dash+xml`): static VOD manifests, quality selection across video representations, and merging separate ISO-BMFF/fMP4 video + audio tracks into a single `.mp4` (plus downloading single-track `.webm` streams directly).
   - **DOM fallback:** Lightweight content script inspecting `<video>`, `<audio>`, and `<source>` elements for direct sources and reading `document.title` for clean filenames.
2. **Self-contained in-browser assembly:** Download segments and remux MPEG-TS / fMP4 HLS and DASH streams into playable `.mp4` files completely inside Chrome using an Offscreen Document and bundled pure-JS libraries (`< 1 MB` bundle).
3. **Clean Toolbar Popup UI:** Show per-tab detected media count on the extension badge, list detected items with format/resolution/size metadata, load quality options on demand (per-item user action to preserve strict privacy), show download progress with cancel support, copy URL, and clear the current tab's list.

### Non-Goals
- **Live-stream recording:** Infinite/sliding-window HLS playlists (missing `#EXT-X-ENDLIST`) and dynamic DASH manifests (`type="dynamic"`) are out of scope and will be clearly rejected in the UI as unsupported live streams.
- **Multi-track WebM (EBML/Matroska) merging:** Merging separate WebM-container video and audio segments into a single `.webm` is out of scope for pure-JS lightweight muxing (single-track `.webm` downloads directly, and DASH prefers fMP4 representations whenever offered; if a DASH manifest only offers split WebM tracks, the UI shows a clear unsupported-container message).
- **DRM decryption:** Widevine, PlayReady, FairPlay, or any DRM-protected streams cannot be decrypted or downloaded.
- **Codec transcoding:** No `ffmpeg.wasm` or re-encoding (e.g., converting HEVC to H.264). Existing compatible streams are remuxed container-level only.
- **External companion apps:** No Native Messaging host, `ffmpeg` CLI, or `yt-dlp` integration.
- **Chrome Web Store distribution:** Designed for local unpacked installation; store-specific content restrictions are not targeted.

### Anti-Goals
- **No silent network footprint:** The extension must never make outbound requests other than fetching the user-initiated media/playlist/segment/key URLs.
- **No persistent browsing/media logs:** Detected URLs must never be written to `chrome.storage.local` or `chrome.storage.sync`.
- **No cross-tab leakage or memory leaks:** Per-tab detections stay isolated to that tab, clear on navigation/tab close, and assembled `Blob` / `ObjectURL` buffers must be released immediately once Chrome finishes or cancels the download.

---

## 3. Constraints

- **Platform:** Chrome Manifest V3 (`manifest_version: 3`).
- **Toolchain:** TypeScript + Vite (`npm.cmd` / `node` on Windows, since PowerShell execution policy blocks `npm.ps1`). Output bundled into `dist/` for `Load unpacked`.
- **Strict MV3 CSP:** All JS libraries must be bundled locally at build time; no remote CDNs or `eval()`.
- **Ephemeral Service Worker:** MV3 service workers terminate after ~30s of inactivity, so multi-segment fetching and remuxing cannot run in the service worker; they run in a `chrome.offscreen` document (`reasons: ["BLOBS"]`).
- **Offscreen API boundary:** In MV3, Offscreen Documents do not have access to `chrome.downloads`. The Offscreen Document creates a `Blob` + `URL.createObjectURL(blob)` and passes the `blob:` URL to the Service Worker, which triggers `chrome.downloads.download` and tracks `chrome.downloads.onChanged` to notify the Offscreen Document when it is safe to call `URL.revokeObjectURL`.
- **Memory limit:** Assembled files reside in browser memory as `Blob`s during remuxing; target reliable VOD downloads within browser blob limits (typically up to ~1–2 GB depending on system RAM).

---

## 4. Approaches Considered

| Approach | How it works | Trade-offs | Decision |
| :--- | :--- | :--- | :--- |
| **1. Pure-Browser MV3 + Lightweight JS Remuxer** | MV3 extension + Offscreen Document using pure-JS parsers & muxers (`m3u8-parser`, `mpd-parser`, `mux.js` / `mp4box.js`). | Small bundle (< 1 MB), fast, zero external installs, easy to audit for privacy. Cannot transcode incompatible codecs; bounded by browser RAM. | **Selected** |
| **2. Pure-Browser MV3 + `ffmpeg.wasm`** | Same self-contained extension, bundling WebAssembly FFmpeg inside the Offscreen Document. | Can transcode almost any non-DRM format, but adds ~25–30 MB to the extension, higher RAM/CPU usage, and slower processing. | Deferred (can be added later if needed) |
| **3. MV3 Extension + Local Native Companion** | Thin extension sends URLs/headers over `connectNative` to a local Node.js + `ffmpeg` host. | Handles multi-GB 4K streams without browser memory limits, but requires installing `ffmpeg` and registering a Windows Native Messaging registry key. | Rejected (extra setup & leaves browser sandbox) |

---

## 5. Architecture & Component Design

### 5.1 Permissions & Privacy Boundaries (`manifest.json`)
- `permissions`: `webRequest`, `downloads`, `offscreen`, `storage`, `tabs`, `declarativeNetRequest`
- `host_permissions`: `<all_urls>` (required by `webRequest` to inspect media responses across sites, and by `fetch` in the Offscreen Document to download segments)
- **Why `declarativeNetRequest`?** Many video CDNs require the original page's `Referer` and `Origin` headers on segment requests (403 otherwise), which `fetch()` from an extension origin cannot set directly via JS headers. When downloading a stream whose original request carried a `Referer`/`Origin`, the Service Worker registers a temporary **session-scoped** dynamic/session rule (`chrome.declarativeNetRequest.updateSessionRules`) restricted to that download's URL/domain and tab/extension initiator, and removes the rule immediately on download completion or cancel.
- **Session-only state:** All detected items live in `chrome.storage.session` keyed by `tabId`. Nothing is persisted to disk.

### 5.2 Module Breakdown

#### A. Background Service Worker (`src/background/`)
- **Network sniffer (`sniffer.ts`):**
  - Subscribes to `chrome.webRequest.onBeforeRequest` (captures `initiator` / `url` mapping) and `chrome.webRequest.onHeadersReceived` (inspects `Content-Type`, `Content-Length`, `Content-Disposition`).
  - Ignores requests originating from the extension itself (`initiator` matches extension origin) so our own segment fetches are never re-detected as new page media.
  - Classifies detected URLs into `direct`, `hls`, or `dash`.
  - Suppresses noise: ignores raw individual `.ts` / `.m4s` / `.cmf` chunk URLs when clearly part of a segmented stream (or hides chunk noise by default), ignores tiny files (< 10 KB for `direct` unless audio/manifest), and deduplicates by normalized URL per tab.
  - Captures the original `Referer` / `Origin` headers from `onBeforeSendHeaders` (metadata only, never persisted) so protected CDNs work during download.
- **Tab state manager (`tabState.ts`):**
  - Stores up to e.g. 50 detected items per tab in `chrome.storage.session`.
  - Updates toolbar icon badge (`chrome.action.setBadgeText`) for the active tab.
  - Clears tab entries on `chrome.tabs.onRemoved` and on top-level navigation (`chrome.tabs.onUpdated` when URL changes).
- **Download coordinator (`downloader.ts`):**
  - `direct`: Calls `chrome.downloads.download({ url, filename })` directly (applying a temporary `declarativeNetRequest` session rule for `Referer`/`Origin` if needed, removed when download finishes).
  - `hls` / `dash`: Opens the Offscreen Document if not already open, dispatches a `START_STREAM_DOWNLOAD` job with the manifest URL, selected variant/track info, target filename, and original `Referer`/`Origin`. Relays `DOWNLOAD_PROGRESS` updates to the popup (and keeps track of active job state in memory/session so reopening the popup reflects active progress).
  - Handles `chrome.downloads.onChanged` for `blob:` downloads: revokes the `ObjectURL` in the Offscreen Document and cleans up any session header rule once `complete` or `interrupted`, then closes the Offscreen Document when zero active jobs remain.

#### B. Content Script (`src/content/detector.ts`)
- Runs at `document_idle` on `http://*/*` and `https://*/*`.
- Sends `document.title` and any non-`blob:` / non-`data:` `<video>`, `<audio>`, and `<source>` URLs to the background service worker.
- Responds to `GET_PAGE_METADATA` messages from background/popup so filenames use the current page title (sanitized for Windows/cross-platform filenames).

#### C. Offscreen Document & Stream Engine (`src/offscreen/` & `src/lib/`)
- Created via `chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: '...' })`.
- **Manifest Inspection (`GET_STREAM_VARIANTS`):**
  - Strictly **on-demand**: never auto-fetched when opening the popup. Only when the user clicks **Load qualities** (or clicks **Download** directly, which defaults to the highest compatible variant) on a specific HLS/DASH item does the Offscreen Document fetch and parse that `.m3u8` / `.mpd` manifest (using its scoped `Referer`/`Origin` session rule if needed) so the popup can show available quality levels (e.g., `1080p`, `720p`, `480p`), codecs, or report if it is an unsupported live stream.
- **HLS Pipeline (`hlsDownloader.ts`):**
  - Parses playlist with `m3u8-parser`. Rejects playlists where `endList !== true`.
  - Supports both single-stream playlists (muxed TS/fMP4) and master playlists with separate `#EXT-X-MEDIA:TYPE=AUDIO` tracks.
  - Fetches init segment (`EXT-X-MAP`) + media segments with a bounded concurrency pool (4 concurrent requests), per-segment retry (up to 2 retries), and `AbortController` support for user cancellation.
  - Decrypts `METHOD=AES-128` segments using Web Crypto (`crypto.subtle.decrypt('AES-CBC', ...)`), using explicit IV or segment sequence number per RFC 8216.
- **DASH Pipeline (`dashDownloader.ts`):**
  - Parses `.mpd` with `mpd-parser`. Rejects `type="dynamic"` manifests.
  - Prefers ISO-BMFF/fMP4 video and audio representations (including VP9/AV1+Opus in fMP4 when offered). If only a single track is needed (e.g., single-track `.webm`), downloads it directly; if only split WebM-container tracks exist, surfaces an inline unsupported-container error.
  - Downloads video and audio init + media segments with the same bounded concurrency pool and `AbortController`.
- **Remuxer (`remuxer.ts`):**
  - **MPEG-TS (`.ts`) → `.mp4`:** Transmuxes via `mux.js` (`muxjs.mp4.Transmuxer`) into valid ISO-BMFF `.mp4` (combining init + media boxes into a clean standalone MP4).
  - **fMP4 (HLS fMP4 or DASH) → `.mp4`:** Merges separate video and audio ISO-BMFF tracks into a single synchronized `.mp4` (using `mp4box.js` or a dedicated ISO-BMFF track muxer) rather than simple byte concatenation, ensuring players see both video and audio tracks cleanly.
  - Emits `Blob` → `URL.createObjectURL(blob)` → sends `blobUrl` + final filename to Service Worker for `chrome.downloads.download`.

#### D. Toolbar Popup UI (`src/popup/`)
- Clean, lightweight HTML/CSS/TypeScript UI (no heavy SPA framework required).
- Layout:
  - **Header:** Extension title, active tab detected item count, **Clear** button.
  - **Item List:** Sorted with manifests (`HLS`, `DASH`) and video items first, followed by audio items. Each item displays:
    - Sanitized title / filename + extension badge (`MP4`, `HLS`, `DASH`, `WEBM`, `MP3`, etc.)
    - Metadata row: resolution/bitrate (when known) or file size (`Content-Length`)
    - On-demand **Load qualities** button + `<select>` dropdown once inspected for `HLS` / `DASH` items (warns inline if live stream or split-WebM unsupported)
    - Actions: **Download** button (transforms into progress bar `%` + **Cancel** button while running) and **Copy URL** button
  - **Empty / Error States:** Friendly empty state when no media is detected on the current tab; clear inline error banner if a stream fails (e.g., 403 Forbidden, DRM detected, Live stream unsupported).

---

## 6. Builder Decisions & Open Items Left to the Builder

The following choices are made as defaults in this design (or left to the builder's discretion during planning/implementation):
- **Design calls made here:**
  - Toolbar Popup UI (instead of Side Panel) for minimal intrusion.
  - Vanilla TypeScript + Vite multi-entry build (instead of React/Vue) to keep bundle size small and auditability high.
  - `declarativeNetRequest` session-scoped rules for `Referer`/`Origin` forwarding so CDN-protected HLS/DASH segments succeed without exposing persistent state.
  - Concurrency pool of 4 segment fetches with up to 2 retries per segment.
- **Left to the builder:**
  - Exact Vite multi-entry config (`vite.config.ts`) and TypeScript configuration.
  - Choice and verification of the exact pure-JS fMP4 muxing package (`mp4box.js` vs `mp4-muxer` vs `mux.js` track muxing) for combining separate DASH/HLS fMP4 video + audio tracks into a single valid `.mp4` playable in VLC and Windows Media Player.
  - Unit and integration test framework setup (e.g., Vitest) covering URL/MIME classification, filename sanitization, manifest parsing, AES-128 decryption, and remuxing with fixture segments.
  - Visual polish (icons, light/dark popup styling).
