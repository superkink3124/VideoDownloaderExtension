# Privacy-First Chrome Video Downloader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a self-contained, zero-telemetry Chrome Manifest V3 video downloader extension supporting direct media, HLS (`.m3u8`), and DASH (`.mpd`) VOD streams with in-browser pure-JS remuxing to `.mp4`.

**Architecture:** A TypeScript + Vite multi-entry MV3 extension with four runtime pieces: (1) a Background Service Worker that sniffs media via `webRequest` (with `extraHeaders`), manages per-tab and active-job state in `chrome.storage.session`, sets temporary `declarativeNetRequest` `Referer`/`Origin` rules for manifest/segment/key domains, and triggers `chrome.downloads`; (2) a self-contained Content Script that inspects `<video>`/`<audio>`/`<source>` tags and `document.title`; (3) an Offscreen Document (`reasons: ["BLOBS"]`) that inspects manifests strictly on demand, fetches segments concurrently (`pool = 4`, `credentials: 'include'`), decrypts AES-128 HLS segments, remuxes MPEG-TS (`mux.js`) or fMP4 (`mp4box` / ISO-BMFF muxer) into `.mp4`, and hands a `blob:` URL back to the Service Worker; and (4) a vanilla TypeScript Toolbar Popup UI. All `chrome.runtime.sendMessage` payloads carry a `target` field (`'background' | 'offscreen' | 'popup'`) so views never collide on `sendResponse`.

**Tech Stack:** TypeScript, Vite, Vitest (`happy-dom`), Chrome Manifest V3 APIs (`@types/chrome`), `m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`.

**Spec:** `docs/superpowers/specs/2026-11-28-video-downloader-design.md`

## Global Constraints

- Platform: Chrome Manifest V3 (`manifest_version: 3`), output bundled to `dist/` for local `Load unpacked`.
- Toolchain on Windows: use `npm.cmd` / `node` (PowerShell blocks `npm.ps1`).
- Strict MV3 CSP & Privacy: all libraries bundled locally at build time (`< 1 MB` JS bundle target); zero remote scripts/CDNs, zero `eval()`, zero telemetry, zero outbound requests except user-initiated media/manifest/segment/key fetches.
- Session-only storage: detected media URLs AND active download job tracking (`jobId`, `downloadId`, `ruleIds`) stored strictly in `chrome.storage.session`; cleared on tab close / non-hash navigation / download completion; never written to `chrome.storage.local` or `chrome.storage.sync`.
- Message routing: every `RuntimeMessage` includes `target: 'background' | 'offscreen' | 'popup'`; listeners ignore messages addressed to other targets without returning `true` or calling `sendResponse`.
- Offscreen API boundary: Offscreen Document creates `Blob` + `URL.createObjectURL` and returns the `blob:` URL to the Service Worker; Service Worker calls `chrome.downloads.download` (filename relative, no leading `/` or `\`) and notifies Offscreen to call `URL.revokeObjectURL` when `chrome.downloads.onChanged` reports `complete` or `interrupted`, then closes Offscreen when zero active jobs remain.
- On-demand manifest inspection only: never auto-fetch `.m3u8` / `.mpd` URLs when opening the popup; fetch only when the user clicks **Load qualities** or **Download**.
- VOD-only & `.mp4`-scoped remuxing: reject live HLS (missing `#EXT-X-ENDLIST`) and dynamic DASH (`type="dynamic"`), reject DRM (`SAMPLE-AES`, `ContentProtection`), prefer fMP4 in DASH, download single-track `.webm` directly, and reject split WebM-container DASH tracks with an inline unsupported-container message.
- Network pool: max 4 concurrent segment requests, `credentials: 'include'`, up to 2 retries per segment, full `AbortController` cancellation support.

## Review Focus

1. **Extension self-sniffing loop:** Segment/manifest `fetch()` requests from the Offscreen Document pass through `chrome.webRequest` and would endlessly re-detect themselves unless filtered by extension initiator/origin (`chrome-extension://<id>`). Tested in Task 7 (`sniffer.test.ts`).
2. **Scoped `declarativeNetRequest` header rule leaks & cross-host CDNs:** CDN manifest/segment/key requests need transient `Referer`/`Origin` session rules (captured via `extraHeaders`) covering both manifest and cross-host segment/key domains, using `tabIds: [-1]` + explicit `resourceTypes`, and guaranteed cleanup on completion, failure, or cancel—even if the Service Worker restarts. Tested in Task 7 (`headerRules.test.ts`) and Task 8 (`downloader.test.ts`).
3. **HLS AES-128 implicit sequence IV:** Playlists using `#EXT-X-KEY:METHOD=AES-128` without an `IV=` attribute require deriving a big-endian 128-bit IV from `mediaSequence + segmentIndex` per RFC 8216. Tested in Task 3 (`aes128.test.ts`).
4. **Live/DRM/split-WebM rejection & HTTP 206 Range probes:** Live playlists, DRM streams, and split WebM-only DASH manifests must fail cleanly with explicit errors; HTTP `206 Partial Content` probes with small `Content-Length` must check `Content-Range` total size before being dropped as `< 10 KB` noise. Tested in Task 2 (`mediaClassifier.test.ts`), Task 4 (`hlsParser.test.ts`, `dashParser.test.ts`), and Task 7 (`sniffer.test.ts`).
5. **Windows filename sanitization:** Page titles containing `<>:"/\|?*`, control chars, leading slashes, trailing dots/spaces, or missing extensions must sanitize safely before calling `chrome.downloads.download`. Tested in Task 2 (`filename.test.ts`).

---

### Task 1: Project Scaffold, Dependencies & MV3 Build

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vite.config.ts` (plus `vite.content.config.ts` or two-pass build script so `content.js` is self-contained IIFE)
- Create: `vitest.config.ts`
- Create: `src/types/vendor.d.ts`
- Create: `public/manifest.json`
- Create: `public/popup.html`
- Create: `public/offscreen.html`
- Create: `public/icons/icon16.png`, `public/icons/icon48.png`, `public/icons/icon128.png`
- Create: `src/shared/types.ts`
- Create: `src/background/index.ts` (stub)
- Create: `src/offscreen/index.ts` (stub)
- Create: `src/content/detector.ts` (stub)
- Create: `src/popup/index.ts`, `src/popup/popup.css` (stub)
- Test: `tests/build.test.ts`

**Interfaces:**
- Produces in `src/shared/types.ts`:
  - `MediaKind = 'direct' | 'hls' | 'dash'`
  - `MediaItem`: `{ id: string; tabId: number; url: string; kind: MediaKind; mimeType?: string; extension?: string; sizeBytes?: number; title?: string; referer?: string; origin?: string; detectedAt: number; source: 'network' | 'dom' }`
  - `StreamVariant`: `{ id: string; label: string; width?: number; height?: number; bandwidth?: number; codecs?: string; container: 'ts' | 'fmp4' | 'webm' | 'unknown'; url: string; audioUrl?: string; supported: boolean; unsupportedReason?: string }`
  - `ManifestInspectionResult`: `{ isLive: boolean; isDrm: boolean; variants: StreamVariant[]; error?: string }`
  - `DownloadJobStatus = 'queued' | 'downloading' | 'remuxing' | 'saving' | 'completed' | 'cancelled' | 'error'`
  - `DownloadProgress`: `{ jobId: string; itemId: string; tabId: number; status: DownloadJobStatus; percent: number; detail?: string; error?: string }`
  - `ActiveDownloadJob`: `{ jobId: string; itemId: string; tabId: number; filename: string; downloadId?: number; ruleIds: number[]; status: DownloadJobStatus; percent: number; detail?: string; error?: string }`
  - `MessageTarget = 'background' | 'offscreen' | 'popup'`
  - `RuntimeMessage` discriminated union where every variant has `target: MessageTarget`, covering:
    - content → background: `PAGE_MEDIA_FOUND`, `PAGE_TITLE_UPDATED`
    - popup → background: `GET_TAB_STATE`, `CLEAR_TAB_STATE`, `INSPECT_STREAM`, `START_DOWNLOAD`, `CANCEL_DOWNLOAD`
    - background → popup: `DOWNLOAD_PROGRESS`, `TAB_STATE_UPDATED`
    - background → offscreen: `OFFSCREEN_INSPECT_STREAM`, `OFFSCREEN_START_DOWNLOAD`, `OFFSCREEN_CANCEL_DOWNLOAD`, `OFFSCREEN_REVOKE_BLOB`
    - offscreen → background: `OFFSCREEN_ENSURE_HEADER_RULES`, `OFFSCREEN_PROGRESS`, `OFFSCREEN_BLOB_READY`, `OFFSCREEN_JOB_ERROR`

- [ ] **Step 1: Initialize `package.json` and install dependencies**
  - Scripts: `"build": "vite build && vite build --config vite.content.config.ts"`, `"typecheck": "tsc --noEmit"`, `"test": "vitest run"` (chained cleanly via Node/cross-platform or npm scripts; in `package.json` scripts run inside `cmd.exe` on Windows where `&&` works!).
  - Dependencies: `m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`.
  - DevDependencies: `typescript`, `vite`, `vitest`, `happy-dom`, `@types/chrome`, `@types/node`, `@types/m3u8-parser`.
  - Run `npm.cmd install` and verify exit code 0.

- [ ] **Step 2: Create `tsconfig.json`, `vitest.config.ts`, `vite.config.ts`, `vite.content.config.ts`, `src/types/vendor.d.ts`, `public/*`, and `src/shared/types.ts`**
  - `vite.config.ts` bundles `background`, `offscreen`, and `popup` as ESM into `dist/` and copies `public/` (`emptyOutDir: true`).
  - `vite.content.config.ts` bundles `src/content/detector.ts` into `dist/content.js` as a self-contained IIFE (`emptyOutDir: false`) so Chrome MV3 content scripts never hit ESM chunk-import issues.
  - `vitest.config.ts` sets `environment: 'happy-dom'`.
  - `public/manifest.json` includes `manifest_version: 3`, permissions `["webRequest", "downloads", "offscreen", "storage", "tabs", "declarativeNetRequest"]`, `host_permissions: ["<all_urls>"]`, `background: { "service_worker": "background.js", "type": "module" }`, `action.default_popup: "popup.html"`, `content_scripts` at `document_idle` loading `content.js`.

- [ ] **Step 3: Write failing build verification test `tests/build.test.ts`**
  - Verify `dist/manifest.json`, `dist/background.js`, `dist/offscreen.js`, `dist/content.js`, `dist/popup.js`, `dist/popup.html`, `dist/offscreen.html` exist after build and `dist/manifest.json` parses with `manifest_version === 3`.

- [ ] **Step 4: Run `npm.cmd run typecheck`, `npm.cmd run build`, and `npm.cmd test`**
  - Expected: TypeScript clean, Vite build succeeds, `tests/build.test.ts` passes.

- [ ] **Step 5: Commit scaffold**
  - `git add -A && git commit -m "chore: scaffold MV3 extension build and shared types"`

---

### Task 2: Shared Pure Utilities (`filename.ts` & `mediaClassifier.ts`)

**Files:**
- Create: `src/shared/filename.ts`
- Create: `src/shared/mediaClassifier.ts`
- Test: `tests/filename.test.ts`
- Test: `tests/mediaClassifier.test.ts`

**Interfaces:**
- Consumes: `MediaKind` from `src/shared/types.ts`
- Produces:
  - `sanitizeFilename(rawTitle: string, extension: string, fallback?: string): string`
  - `parseContentRangeTotal(contentRange?: string): number | undefined`
  - `classifyMediaCandidate(input: { url: string; contentType?: string; contentLength?: number; contentRange?: string; statusCode?: number }): { kind: MediaKind; extension: string; mimeType?: string; totalSizeBytes?: number } | null`
  - `normalizeMediaUrl(rawUrl: string): string`

- [ ] **Step 1: Write failing tests in `tests/filename.test.ts` and `tests/mediaClassifier.test.ts`**
  - `tests/filename.test.ts`:
    - Strips Windows-illegal characters `<>:"/\|?*`, leading slashes, and control characters (`\x00-\x1f`).
    - Trims trailing dots and spaces, collapses whitespace, caps stem length (120 chars), falls back to `"video"` when empty.
    - Appends `.mp4` / `.webm` / `.mp3` cleanly without doubling `.mp4.mp4`.
  - `tests/mediaClassifier.test.ts`:
    - Classifies `.m3u8`, `application/vnd.apple.mpegurl`, `application/x-mpegurl` (case-insensitive, with `; charset=utf-8`) as `hls`.
    - Classifies `.mpd`, `application/dash+xml` as `dash`.
    - Classifies direct video/audio extensions (`.mp4`, `.webm`, `.mov`, `.m4v`, `.mkv`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.wav`, `.flac`) and `video/*` / `audio/*` MIME types even without URL extension as `direct`.
    - Rejects `.ts` / `.m4s` / `.cmf` / `video/mp2t` segment chunks, `blob:` / `data:` URLs, non-media MIME types (`text/html`, `application/json`, `image/*`), and direct files `< 10240` bytes (`10 KB`) UNLESS status is `206` with `Content-Range` total >= `10240` (or unknown total `*`), or explicit audio MIME.
    - `normalizeMediaUrl` strips hash fragments (`#...`) while preserving meaningful query params.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/filename.test.ts tests/mediaClassifier.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/shared/filename.ts` and `src/shared/mediaClassifier.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/filename.test.ts tests/mediaClassifier.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/shared/filename.ts src/shared/mediaClassifier.ts tests/filename.test.ts tests/mediaClassifier.test.ts && git commit -m "feat: add filename sanitizer and media classifier"`

---

### Task 3: Concurrency Fetch Pool & AES-128 Decryptor

**Files:**
- Create: `src/lib/fetchPool.ts`
- Create: `src/lib/aes128.ts`
- Test: `tests/fetchPool.test.ts`
- Test: `tests/aes128.test.ts`

**Interfaces:**
- Produces:
  - `fetchBytesWithRetry(url: string, options?: { signal?: AbortSignal; maxRetries?: number; fetchImpl?: typeof fetch; credentials?: RequestCredentials }): Promise<Uint8Array>`
  - `fetchTextWithRetry(url: string, options?: { signal?: AbortSignal; maxRetries?: number; fetchImpl?: typeof fetch; credentials?: RequestCredentials }): Promise<string>`
  - `runFetchPool<T>(items: T[], worker: (item: T, index: number) => Promise<void>, options?: { concurrency?: number; signal?: AbortSignal }): Promise<void>`
  - `buildSequenceIv(sequenceNumber: number): Uint8Array`
  - `parseHexIv(hex: string): Uint8Array`
  - `decryptAes128Segment(encrypted: Uint8Array, keyBytes: Uint8Array, iv: Uint8Array): Promise<Uint8Array>`

- [ ] **Step 1: Write failing tests in `tests/fetchPool.test.ts` and `tests/aes128.test.ts`**
  - `tests/fetchPool.test.ts`:
    - `runFetchPool` bounds simultaneous in-flight tasks to `concurrency` (default `4`).
    - `fetchBytesWithRetry` passes `credentials: 'include'` by default, retries HTTP 5xx / network errors up to `maxRetries` (default `2`), does NOT retry HTTP 403/404 or `AbortError`.
    - Rejects promptly on `AbortSignal`.
  - `tests/aes128.test.ts`:
    - `buildSequenceIv(42)` produces 16-byte big-endian `Uint8Array` ending in `[0, 0, 0, 42]`.
    - `parseHexIv("0x000102030405060708090a0b0c0d0e0f")` returns exact 16 bytes.
    - `decryptAes128Segment` round-trips AES-CBC ciphertext back to plaintext for both explicit IV and sequence IV.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/fetchPool.test.ts tests/aes128.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/fetchPool.ts` and `src/lib/aes128.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/fetchPool.test.ts tests/aes128.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/lib/fetchPool.ts src/lib/aes128.ts tests/fetchPool.test.ts tests/aes128.test.ts && git commit -m "feat: add bounded fetch pool and AES-128 segment decryptor"`

---

### Task 4: HLS & DASH Manifest Parsers

**Files:**
- Create: `src/lib/hlsParser.ts`
- Create: `src/lib/dashParser.ts`
- Test: `tests/hlsParser.test.ts`
- Test: `tests/dashParser.test.ts`

**Interfaces:**
- Consumes: `StreamVariant`, `ManifestInspectionResult` from `src/shared/types.ts`, `buildSequenceIv` & `parseHexIv` from `src/lib/aes128.ts`
- Produces:
  - `HlsSegment`: `{ url: string; initUrl?: string; duration: number; key?: { method: 'AES-128'; uri: string; iv: Uint8Array } }`
  - `HlsMediaPlaylist`: `{ isLive: boolean; isDrm: boolean; drmMethod?: string; container: 'ts' | 'fmp4'; segments: HlsSegment[] }`
  - `inspectHlsManifest(manifestText: string, baseUrl: string): ManifestInspectionResult`
  - `parseHlsMediaPlaylist(manifestText: string, baseUrl: string): HlsMediaPlaylist`
  - `DashTrackPlan`: `{ videoInitUrl?: string; videoSegmentUrls: string[]; audioInitUrl?: string; audioSegmentUrls: string[]; container: 'fmp4' | 'webm' }`
  - `inspectDashManifest(mpdXml: string, baseUrl: string): ManifestInspectionResult`
  - `buildDashTrackPlan(mpdXml: string, baseUrl: string, variantId: string): DashTrackPlan`

- [ ] **Step 1: Write failing tests in `tests/hlsParser.test.ts` and `tests/dashParser.test.ts`**
  - `tests/hlsParser.test.ts`:
    - Parses master playlist into sorted `StreamVariant[]` (highest resolution/bandwidth first) with resolved relative URLs and paired `#EXT-X-MEDIA:TYPE=AUDIO` `audioUrl`.
    - Parses single media playlist (`#EXT-X-ENDLIST` present) into 1 default variant (`inspectHlsManifest`) and segments (`parseHlsMediaPlaylist`) with `EXT-X-MAP` initUrl and `AES-128` key + explicit/sequence IV (`mediaSequence + idx`).
    - Rejects live playlist (missing `#EXT-X-ENDLIST`) with `isLive: true`.
    - Rejects DRM (`METHOD=SAMPLE-AES` or `SAMPLE-AES-CTR`) with `isDrm: true`.
  - `tests/dashParser.test.ts`:
    - Parses static `.mpd` with `SegmentTemplate` and `SegmentList`/`SegmentBase`, extracting sorted video variants paired with best audio track.
    - Prefers ISO-BMFF/fMP4 representations over WebM when both exist; marks split WebM-only track pairs as `supported: false` with `unsupportedReason` containing `"WebM"`, while allowing single-track `.webm` (`supported: true`, `container: 'webm'`).
    - Rejects `type="dynamic"` live manifests (`isLive: true`) and `<ContentProtection>` DRM manifests (`isDrm: true`).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/hlsParser.test.ts tests/dashParser.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/hlsParser.ts` and `src/lib/dashParser.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/hlsParser.test.ts tests/dashParser.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/lib/hlsParser.ts src/lib/dashParser.ts tests/hlsParser.test.ts tests/dashParser.test.ts && git commit -m "feat: add HLS and DASH VOD manifest parsers"`

---

### Task 5: Pure-JS Container Remuxer

**Files:**
- Create: `src/lib/remuxer.ts`
- Test: `tests/remuxer.test.ts`

**Interfaces:**
- Produces:
  - `remuxTsSegmentsToMp4(segments: Uint8Array[]): Uint8Array`
  - `mergeFmp4TracksToMp4(input: { videoInit?: Uint8Array; videoSegments: Uint8Array[]; audioInit?: Uint8Array; audioSegments: Uint8Array[] }): Uint8Array`
  - `concatRawSegments(segments: Uint8Array[]): Uint8Array`

- [ ] **Step 1: Write failing tests in `tests/remuxer.test.ts`**
  - `remuxTsSegmentsToMp4`: builds a minimal valid MPEG-TS H.264/AAC packet stream in test helper (or loads fixture bytes) and verifies output starts with ISO-BMFF `ftyp` box and contains `moov` and `mdat` boxes.
  - `mergeFmp4TracksToMp4`: constructs real minimal fMP4 video (`ftyp`+`moov` with `avc1`/`avcC` + `moof`+`mdat`) and audio (`ftyp`+`moov` with `mp4a`/`esds` + `moof`+`mdat`) buffers in test helper, verifies merged `.mp4` contains `ftyp`, `moov` with **two** `trak` boxes (distinct track IDs `1` and `2`), and `moof`/`mdat` boxes, and verifies single-track fMP4 input produces a valid `.mp4` with one `trak`.
  - Throws a descriptive error on empty segment input.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/remuxer.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/remuxer.ts`**
  - Use `mux.js` (`muxjs.mp4.Transmuxer`) for MPEG-TS → MP4.
  - Use `mp4box` (or clean ISO-BMFF sample/box merger verified against `mp4box`) to merge separate video + audio fMP4 tracks into a single valid `.mp4` with distinct track IDs (`1`, `2`) and valid sample tables / fragments. (Verify `mp4box` sample extraction + `addTrack`/`addSample` or ISO-BMFF fragment track merging works cleanly with the real fixture test in Step 4!)

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/remuxer.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/lib/remuxer.ts tests/remuxer.test.ts && git commit -m "feat: add pure-JS MPEG-TS and fMP4 MP4 remuxer"`

---

### Task 6: Offscreen Stream Downloader & Document Handler

**Files:**
- Create: `src/lib/streamDownloader.ts`
- Modify: `src/offscreen/index.ts`
- Test: `tests/streamDownloader.test.ts`

**Interfaces:**
- Consumes: `hlsParser.ts`, `dashParser.ts`, `fetchPool.ts`, `aes128.ts`, `remuxer.ts`, `filename.ts`, `RuntimeMessage`, `ManifestInspectionResult`, `DownloadProgress`
- Produces:
  - `inspectStream(input: { url: string; kind: 'hls' | 'dash'; fetchImpl?: typeof fetch }): Promise<ManifestInspectionResult>`
  - `downloadAndAssembleStream(input: { jobId: string; url: string; kind: 'hls' | 'dash'; variantId?: string; title: string; referer?: string; origin?: string; ensureHeaderRules?: (urls: string[]) => Promise<void>; signal: AbortSignal; onProgress: (progress: Omit<DownloadProgress, 'itemId' | 'tabId'>) => void; fetchImpl?: typeof fetch }): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }>`

- [ ] **Step 1: Write failing tests in `tests/streamDownloader.test.ts`**
  - Tests `inspectStream` for master HLS, live HLS, and static DASH using mocked `fetchImpl`.
  - Tests `downloadAndAssembleStream` for:
    - Master HLS → calls `ensureHeaderRules` with resolved segment/key/audio URLs (covering cross-host CDNs), downloads segments, remuxes, reports monotonic progress (`downloading` → `remuxing`), returns `.mp4` bytes & sanitized filename.
    - AES-128 HLS → fetches key, decrypts segments, remuxes.
    - DASH → calls `ensureHeaderRules` with video/audio URLs, downloads segments, merges fMP4 tracks into `.mp4` (or returns `.webm` for single-track WebM).
    - Cancellation via `AbortController` rejects with abort error.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/streamDownloader.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/streamDownloader.ts` and `src/offscreen/index.ts`**
  - `src/offscreen/index.ts` listens on `chrome.runtime.onMessage`, ignores any message where `message?.target !== 'offscreen'`, and handles:
    - `OFFSCREEN_INSPECT_STREAM` → calls `inspectStream(...)`
    - `OFFSCREEN_START_DOWNLOAD` → tracks `AbortController` by `jobId`, calls `ensureHeaderRules` via `OFFSCREEN_ENSURE_HEADER_RULES` message to background when segment/key URLs span new hosts, runs `downloadAndAssembleStream`, wraps `bytes` in `new Blob([bytes], { type: mimeType })`, stores `blobUrl = URL.createObjectURL(blob)` in `blobUrls` map, sends `OFFSCREEN_BLOB_READY` (`target: 'background'`).
    - `OFFSCREEN_CANCEL_DOWNLOAD` → aborts active `AbortController` for `jobId`.
    - `OFFSCREEN_REVOKE_BLOB` → calls `URL.revokeObjectURL` and deletes from map.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/streamDownloader.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/lib/streamDownloader.ts src/offscreen/index.ts tests/streamDownloader.test.ts && git commit -m "feat: add offscreen stream downloader and message handler"`

---

### Task 7: Background Tab State, Network Sniffer & Scoped Header Rules

**Files:**
- Create: `src/background/tabState.ts`
- Create: `src/background/sniffer.ts`
- Create: `src/background/headerRules.ts`
- Test: `tests/tabState.test.ts`
- Test: `tests/sniffer.test.ts`
- Test: `tests/headerRules.test.ts`

**Interfaces:**
- Consumes: `MediaItem`, `ActiveDownloadJob` from `src/shared/types.ts`, `classifyMediaCandidate` and `normalizeMediaUrl` from `src/shared/mediaClassifier.ts`
- Produces:
  - `TabStateStore`: `addMediaItem(item)`, `getTabItems(tabId)`, `clearTab(tabId)`, `updateTabTitle(tabId, title)`, `syncBadge(tabId)`
  - `JobStateStore`: `saveJob(job)`, `getJob(jobId)`, `findJobByDownloadId(downloadId)`, `getTabJobs(tabId)`, `getAllActiveJobs()`, `deleteJob(jobId)` (persisted in `chrome.storage.session` so Service Worker restarts never lose `downloadId` or `ruleIds`)
  - `createSniffer(deps)`: `onBeforeSendHeaders` (with `"extraHeaders"` in registration) capturing `Referer`/`Origin` in short-lived LRU map (`max 500`), `onHeadersReceived` filtering `initiator` starting with `chrome-extension://<selfId>`, classifying media (including `206` `Content-Range` check), deduplicating, storing in `TabStateStore`
  - `HeaderRuleManager`: `acquireForUrls(opts: { urls: string[]; referer?: string; origin?: string }): Promise<number[]>`, `releaseRuleIds(ruleIds: number[]): Promise<void>`

- [ ] **Step 1: Write failing tests in `tests/tabState.test.ts`, `tests/sniffer.test.ts`, `tests/headerRules.test.ts`**
  - `tests/tabState.test.ts`: isolates items per `tabId` in mocked `chrome.storage.session`, caps at 50 items, updates badge text (`""` when 0, `"3"` when 3), clears on `clearTab`; `JobStateStore` persists and recovers `ActiveDownloadJob` by `jobId` and `downloadId`.
  - `tests/sniffer.test.ts`: ignores requests whose `initiator` starts with `chrome-extension://<selfId>`, ignores `tabId < 0`, captures `Referer`/`Origin` from `onBeforeSendHeaders`, handles `206 Partial Content` with `Content-Range`, deduplicates normalized URLs, updates `mimeType`/`sizeBytes`.
  - `tests/headerRules.test.ts`: creates session-scoped `declarativeNetRequest.updateSessionRules` entries deduplicated by domain (`requestDomains`) with `tabIds: [-1]` and explicit `resourceTypes: ['xmlhttprequest', 'other', 'media', 'main_frame', 'sub_frame']` (no `initiatorDomains`), and guarantees `removeRuleIds` cleanup via `releaseRuleIds`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/tabState.test.ts tests/sniffer.test.ts tests/headerRules.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `tabState.ts`, `sniffer.ts`, and `headerRules.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/tabState.test.ts tests/sniffer.test.ts tests/headerRules.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/background/tabState.ts src/background/sniffer.ts src/background/headerRules.ts tests/tabState.test.ts tests/sniffer.test.ts tests/headerRules.test.ts && git commit -m "feat: add background tab state, sniffer, and scoped header rules"`

---

### Task 8: Background Coordinator, Content Detector & Popup UI

**Files:**
- Create: `src/background/downloader.ts`
- Modify: `src/background/index.ts`
- Modify: `src/content/detector.ts`
- Modify: `src/popup/index.ts`
- Modify: `src/popup/popup.css`
- Test: `tests/downloader.test.ts`
- Test: `tests/detector.test.ts`
- Test: `tests/popup.test.ts`

**Interfaces:**
- Consumes: `TabStateStore`, `JobStateStore`, `HeaderRuleManager`, `RuntimeMessage`, `sanitizeFilename`
- Produces:
  - `DownloadCoordinator` in `src/background/downloader.ts`: `inspectStream`, `startDownload`, `cancelDownload`, `ensureJobHeaderRules`, `handleDownloadChanged`, `handleBlobReady`, `handleProgress`, `handleJobError`, `getTabJobs`
  - Complete `src/background/index.ts` (wires `webRequest` with `["requestHeaders", "extraHeaders"]`, `tabs.onRemoved`, `tabs.onUpdated` ignoring hash-only URL changes, `downloads.onChanged`, `runtime.onMessage` ignoring `target !== 'background'`)
  - Complete `src/content/detector.ts` (zero runtime imports; `import type` only)
  - Complete `src/popup/index.ts` & `src/popup/popup.css` (ignores `target !== 'popup'`)

- [ ] **Step 1: Write failing tests in `tests/downloader.test.ts`, `tests/detector.test.ts`, `tests/popup.test.ts`**
  - `tests/downloader.test.ts`:
    - Direct download acquires header rule if `referer`/`origin` present, calls `chrome.downloads.download`, releases rule on `onChanged` `complete`/`interrupted` (and on immediate error).
    - `inspectStream` ensures Offscreen Document (using `getContexts` + single in-flight mutex), acquires temporary header rules for manifest URL, and releases rules in `finally`.
    - Stream download acquires manifest header rules, appends extra rules via `ensureJobHeaderRules`, handles `OFFSCREEN_BLOB_READY` → `chrome.downloads.download({ url: blobUrl, filename })`, sends `OFFSCREEN_REVOKE_BLOB`, releases all `ruleIds` when `onChanged` reports `complete`/`interrupted`, and closes Offscreen when active jobs reach `0`.
  - `tests/detector.test.ts`: extracts unique `http:`/`https:` URLs from `<video>`, `<audio>`, `<source>`, ignores `blob:`/`data:`, sends `PAGE_MEDIA_FOUND` (`target: 'background'`) with `document.title`.
  - `tests/popup.test.ts`: renders empty state, renders sorted items (`HLS`/`DASH` + video before audio), never calls `INSPECT_STREAM` on open, calls `INSPECT_STREAM` (`target: 'background'`) only when **Load qualities** is clicked, renders variant dropdown, progress/cancel state, copy URL, Clear button, and inline error banner.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `downloader.ts`, `src/background/index.ts`, `src/content/detector.ts`, `src/popup/index.ts`, and `src/popup/popup.css`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/background/ src/content/ src/popup/ tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts && git commit -m "feat: add download coordinator, DOM detector, and popup UI"`

---

### Task 9: Full Build, Privacy/Bundle Audit & Final Verification

**Files:**
- Create: `README.md` (load-unpacked instructions for Chrome)
- Modify: `tests/build.test.ts` (add privacy/bundle audit assertions on `dist/`)

**Interfaces:**
- Verifies complete `dist/` output and full test suite.

- [ ] **Step 1: Add `dist/` bundle audit assertions to `tests/build.test.ts`**
  - Assert `dist/manifest.json` has exact expected permissions and no `externally_connectable` or remote CSP URLs.
  - Assert no built `.js` or `.html` file in `dist/` contains external `<script src="http` or CDN/telemetry URLs (`cdn.`, `unpkg.com`, `jsdelivr.net`, `google-analytics`).
  - Assert `dist/content.js` has no `import ` statements (self-contained IIFE).
  - Assert total JS size in `dist/` is `< 1 MB` (`1048576` bytes).

- [ ] **Step 2: Run full verification**
  - Run: `npm.cmd run typecheck && npm.cmd run build && npm.cmd test`
  - Expected: 0 type errors, clean Vite build, all Vitest suites passing with pristine output.

- [ ] **Step 3: Commit final verification & README**
  - `git add README.md tests/build.test.ts && git commit -m "docs: add unpacked installation guide and bundle audit tests"`
