# Privacy-First Chrome Video Downloader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a self-contained, zero-telemetry Chrome Manifest V3 video downloader extension supporting direct media, HLS (`.m3u8`), and DASH (`.mpd`) VOD streams with in-browser pure-JS remuxing to `.mp4`.

**Architecture:** A TypeScript + Vite multi-entry MV3 extension with four runtime pieces: (1) a Background Service Worker that sniffs media via `webRequest`, manages per-tab session state, sets temporary `declarativeNetRequest` `Referer`/`Origin` rules during downloads, and triggers `chrome.downloads`; (2) a lightweight Content Script that inspects `<video>`/`<audio>`/`<source>` tags and `document.title`; (3) an Offscreen Document (`reasons: ["BLOBS"]`) that inspects manifests strictly on demand, fetches segments concurrently (`pool = 4`), decrypts AES-128 HLS segments, remuxes MPEG-TS (`mux.js`) or fMP4 (`mp4box`) into `.mp4`, and hands a `blob:` URL back to the Service Worker; and (4) a vanilla TypeScript Toolbar Popup UI.

**Tech Stack:** TypeScript, Vite, Vitest, Chrome Manifest V3 APIs (`@types/chrome`), `m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`.

**Spec:** `docs/superpowers/specs/2026-11-28-video-downloader-design.md`

## Global Constraints

- Platform: Chrome Manifest V3 (`manifest_version: 3`), output bundled to `dist/` for local `Load unpacked`.
- Toolchain on Windows: use `npm.cmd` / `node` (PowerShell blocks `npm.ps1`).
- Strict MV3 CSP & Privacy: all libraries bundled locally at build time (`< 1 MB` JS bundle target); zero remote scripts/CDNs, zero `eval()`, zero telemetry, zero outbound requests except user-initiated media/manifest/segment/key fetches.
- Session-only storage: detected media URLs stored strictly in `chrome.storage.session` keyed by `tabId`; cleared on tab close or top-level navigation; never written to `chrome.storage.local` or `chrome.storage.sync`.
- Offscreen API boundary: Offscreen Document creates `Blob` + `URL.createObjectURL` and returns the `blob:` URL to the Service Worker; Service Worker calls `chrome.downloads.download` and notifies Offscreen to call `URL.revokeObjectURL` when `chrome.downloads.onChanged` reports `complete` or `interrupted`, then closes Offscreen when zero active jobs remain.
- On-demand manifest inspection only: never auto-fetch `.m3u8` / `.mpd` URLs when opening the popup; fetch only when the user clicks **Load qualities** or **Download**.
- VOD-only & `.mp4`-scoped remuxing: reject live HLS (missing `#EXT-X-ENDLIST`) and dynamic DASH (`type="dynamic"`), reject DRM (`SAMPLE-AES`, `ContentProtection`), prefer fMP4 in DASH, download single-track `.webm` directly, and reject split WebM-container DASH tracks with an inline unsupported-container message.
- Network pool: max 4 concurrent segment requests, up to 2 retries per segment, full `AbortController` cancellation support.

## Review Focus

1. **Extension self-sniffing loop:** Segment/manifest `fetch()` requests from the Offscreen Document pass through `chrome.webRequest` and would endlessly re-detect themselves unless filtered by extension initiator/origin (`chrome-extension://<id>`). Tested in Task 7 (`sniffer.test.ts`).
2. **Scoped `declarativeNetRequest` header rule leaks:** CDN segment downloads need transient `Referer`/`Origin` session rules that must be cleaned up on both completion and failure/cancel; leaked rules alter unrelated browsing requests. Tested in Task 7 (`headerRules.test.ts`) and Task 8 (`downloader.test.ts`).
3. **HLS AES-128 implicit sequence IV:** Playlists using `#EXT-X-KEY:METHOD=AES-128` without an `IV=` attribute require deriving a big-endian 128-bit IV from `mediaSequence + segmentIndex` per RFC 8216. Tested in Task 3 (`aes128.test.ts`).
4. **Live/DRM/split-WebM rejection:** Attempting to download live playlists, DRM-protected streams, or split WebM-only DASH manifests must fail cleanly with explicit user-facing errors rather than hanging or producing corrupt files. Tested in Task 4 (`hlsParser.test.ts`, `dashParser.test.ts`).
5. **Windows filename sanitization:** Page titles containing `<>:"/\|?*`, control chars, trailing dots/spaces, or missing extensions must sanitize safely before calling `chrome.downloads.download`. Tested in Task 2 (`filename.test.ts`).

---

### Task 1: Project Scaffold, Dependencies & MV3 Build

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vite.config.ts`
- Create: `public/manifest.json`
- Create: `public/popup.html`
- Create: `public/offscreen.html`
- Create: `public/icons/icon16.png`, `public/icons/icon48.png`, `public/icons/icon128.png` (generated minimal valid PNGs via node script during setup)
- Create: `src/shared/types.ts`
- Create: `src/background/index.ts` (stub entrypoint for build verification)
- Create: `src/offscreen/index.ts` (stub entrypoint for build verification)
- Create: `src/content/detector.ts` (stub entrypoint for build verification)
- Create: `src/popup/index.ts`, `src/popup/popup.css` (stub entrypoints for build verification)
- Test: `tests/build.test.ts`

**Interfaces:**
- Produces in `src/shared/types.ts`:
  - `MediaKind = 'direct' | 'hls' | 'dash'`
  - `MediaItem`: `{ id: string; tabId: number; url: string; kind: MediaKind; mimeType?: string; extension?: string; sizeBytes?: number; title?: string; referer?: string; origin?: string; detectedAt: number; source: 'network' | 'dom' }`
  - `StreamVariant`: `{ id: string; label: string; width?: number; height?: number; bandwidth?: number; codecs?: string; container: 'ts' | 'fmp4' | 'webm' | 'unknown'; url: string; audioUrl?: string; supported: boolean; unsupportedReason?: string }`
  - `ManifestInspectionResult`: `{ isLive: boolean; isDrm: boolean; variants: StreamVariant[]; error?: string }`
  - `DownloadJobStatus = 'queued' | 'downloading' | 'remuxing' | 'saving' | 'completed' | 'cancelled' | 'error'`
  - `DownloadProgress`: `{ jobId: string; itemId: string; tabId: number; status: DownloadJobStatus; percent: number; detail?: string; error?: string }`
  - `RuntimeMessage` discriminated union covering content→background (`PAGE_MEDIA_FOUND`, `GET_PAGE_METADATA`), popup→background (`GET_TAB_STATE`, `CLEAR_TAB_STATE`, `INSPECT_STREAM`, `START_DOWNLOAD`, `CANCEL_DOWNLOAD`), and background↔offscreen (`OFFSCREEN_INSPECT_STREAM`, `OFFSCREEN_START_DOWNLOAD`, `OFFSCREEN_CANCEL_DOWNLOAD`, `OFFSCREEN_PROGRESS`, `OFFSCREEN_BLOB_READY`, `OFFSCREEN_REVOKE_BLOB`).

- [ ] **Step 1: Initialize `package.json` and install dependencies**
  - Create `package.json` with scripts: `"build": "vite build"`, `"typecheck": "tsc --noEmit"`, `"test": "vitest run"`.
  - Dependencies: `m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`.
  - DevDependencies: `typescript`, `vite`, `vitest`, `@types/chrome`, `@types/node`.
  - Run `npm.cmd install` and verify exit code 0.

- [ ] **Step 2: Create `tsconfig.json`, `vite.config.ts`, `public/manifest.json`, `public/popup.html`, `public/offscreen.html`, icons, and `src/shared/types.ts`**
  - `vite.config.ts` bundles 4 MV3 entrypoints (`background`, `offscreen`, `content`, `popup`) into `dist/background.js`, `dist/offscreen.js`, `dist/content.js`, `dist/popup.js` with `public/` copied to `dist/` and no external script references. Note: `content.js` must be built as a self-contained single file (or IIFE/ESM without broken dynamic chunk imports in content scripts) — configure Rollup/Vite so `content.js` has no external chunk imports, or build `content.ts` cleanly with `inlineDynamicImports` / separate pass if shared imports exist.
  - `public/manifest.json` includes `manifest_version: 3`, permissions `["webRequest", "downloads", "offscreen", "storage", "tabs", "declarativeNetRequest"]`, `host_permissions: ["<all_urls>"]`, `background.service_worker: "background.js"`, `action.default_popup: "popup.html"`, `content_scripts` at `document_idle` loading `content.js`.

- [ ] **Step 3: Write failing build verification test `tests/build.test.ts`**
  - Verify `npm.cmd run build` outputs `dist/manifest.json`, `dist/background.js`, `dist/offscreen.js`, `dist/content.js`, `dist/popup.html`, `dist/offscreen.html`, and that `dist/manifest.json` parses as valid JSON with `manifest_version === 3`.

- [ ] **Step 4: Run `npm.cmd run typecheck`, `npm.cmd run build`, and `npm.cmd test`**
  - Expected: TypeScript clean, Vite build succeeds, `tests/build.test.ts` passes.

- [ ] **Step 5: Commit scaffold**
  - `git add ... && git commit -m "chore: scaffold MV3 extension build and shared types"`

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
  - `classifyMediaCandidate(input: { url: string; contentType?: string; contentLength?: number }): { kind: MediaKind; extension: string; mimeType?: string } | null`
  - `normalizeMediaUrl(rawUrl: string): string`

- [ ] **Step 1: Write failing tests in `tests/filename.test.ts` and `tests/mediaClassifier.test.ts`**
  - `tests/filename.test.ts`:
    - Strips Windows-illegal characters `<>:"/\|?*` and control characters (`\x00-\x1f`).
    - Trims trailing dots and spaces, collapses repeated whitespace, caps stem length (e.g. 120 chars), and falls back to `"video"` when title is empty/only symbols.
    - Appends `.mp4` / `.webm` / `.mp3` cleanly without doubling `.mp4.mp4`.
  - `tests/mediaClassifier.test.ts`:
    - Classifies `.m3u8`, `application/vnd.apple.mpegurl`, `application/x-mpegurl` (case-insensitive, with `; charset=utf-8`) as `hls`.
    - Classifies `.mpd`, `application/dash+xml` as `dash`.
    - Classifies direct video/audio extensions (`.mp4`, `.webm`, `.mov`, `.m4v`, `.mkv`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.wav`, `.flac`) and `video/*` / `audio/*` MIME types even without URL extension as `direct`.
    - Rejects `.ts` / `.m4s` / `.cmf` / `video/mp2t` segment chunks, `blob:` / `data:` URLs, non-media MIME types (`text/html`, `application/json`, `image/*`), and direct files smaller than 10240 bytes (`10 KB`) unless `hls`/`dash` or explicit audio MIME.
    - `normalizeMediaUrl` strips hash fragments (`#...`) while preserving meaningful query params so identical URLs deduplicate reliably.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/filename.test.ts tests/mediaClassifier.test.ts` -> Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `src/shared/filename.ts` and `src/shared/mediaClassifier.ts`**
  - Implement clean, pure functions matching the signatures above.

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
  - `fetchWithRetry(url: string, options?: { signal?: AbortSignal; maxRetries?: number; fetchImpl?: typeof fetch }): Promise<Uint8Array>`
  - `runFetchPool<T>(items: T[], worker: (item: T, index: number) => Promise<void>, options?: { concurrency?: number; signal?: AbortSignal }): Promise<void>`
  - `buildSequenceIv(sequenceNumber: number): Uint8Array`
  - `parseHexIv(hex: string): Uint8Array`
  - `decryptAes128Segment(encrypted: Uint8Array, keyBytes: Uint8Array, iv: Uint8Array): Promise<Uint8Array>`

- [ ] **Step 1: Write failing tests in `tests/fetchPool.test.ts` and `tests/aes128.test.ts`**
  - `tests/fetchPool.test.ts`:
    - `runFetchPool` bounds simultaneous in-flight tasks to `concurrency` (default `4`).
    - `fetchWithRetry` retries transient HTTP 5xx / network errors up to `maxRetries` (default `2`) and does NOT retry HTTP 403/404 or `AbortError`.
    - Rejects promptly when `AbortSignal` aborts.
  - `tests/aes128.test.ts`:
    - `buildSequenceIv(42)` produces a 16-byte big-endian `Uint8Array` ending in `[0, 0, 0, 42]`.
    - `parseHexIv("0x000102030405060708090a0b0c0d0e0f")` returns exact 16 bytes.
    - `decryptAes128Segment` round-trips plaintext encrypted with Web Crypto AES-CBC back to identical bytes for both explicit IV and sequence IV.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/fetchPool.test.ts tests/aes128.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/fetchPool.ts` and `src/lib/aes128.ts`**
  - Use standard `crypto.subtle` (works identically in Node 24 Vitest and Chrome Offscreen Document).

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
- Consumes: `StreamVariant`, `ManifestInspectionResult` from `src/shared/types.ts`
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
    - Parses single media playlist (`#EXT-X-ENDLIST` present) into 1 default variant (`inspectHlsManifest`) and segments (`parseHlsMediaPlaylist`) with `EXT-X-MAP` initUrl and `AES-128` key + explicit/sequence IV.
    - Rejects live playlist (missing `#EXT-X-ENDLIST`) with `isLive: true`.
    - Rejects DRM (`METHOD=SAMPLE-AES` or `SAMPLE-AES-CTR`) with `isDrm: true`.
  - `tests/dashParser.test.ts`:
    - Parses static `.mpd` with `SegmentTemplate` and `SegmentList`/`SegmentBase`, extracting sorted video variants paired with best audio track.
    - Prefers `mp4` / ISO-BMFF representations over WebM when both exist; marks split WebM-only track pairs as `supported: false` with `unsupportedReason` containing `"WebM"`, while allowing single-track `.webm` (`supported: true`, `container: 'webm'`).
    - Rejects `type="dynamic"` live manifests (`isLive: true`) and `<ContentProtection>` DRM manifests (`isDrm: true`).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/hlsParser.test.ts tests/dashParser.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/hlsParser.ts` and `src/lib/dashParser.ts`**
  - Wrap `m3u8-parser` and `mpd-parser` with explicit TypeScript types, URL resolution (`new URL(rel, baseUrl).toString()`), and strict VOD/DRM checks.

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
  - `remuxTsSegmentsToMp4`: generate or load a tiny valid MPEG-TS H.264/AAC fixture buffer in test helper and verify output starts with ISO-BMFF `ftyp` box and contains `moov` and `mdat` boxes.
  - `mergeFmp4TracksToMp4`: given minimal valid video fMP4 (`ftyp`+`moov`+`moof`+`mdat`) and audio fMP4 (`ftyp`+`moov`+`moof`+`mdat`) buffers, verify merged output is a valid ISO-BMFF `.mp4` containing `ftyp`, `moov` with **two** `trak` boxes (distinct track IDs), and media boxes (`moof`/`mdat`), and for single-track fMP4 cleanly produces a valid `.mp4` with one `trak`.
  - Throws a descriptive error on empty segment input.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/remuxer.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/remuxer.ts`**
  - Use `mux.js` (`muxjs.mp4.Transmuxer`) for MPEG-TS → MP4.
  - Use `mp4box` (or clean ISO-BMFF box remuxing using `mp4box` / `MP4Box.createFile()`) to combine separate video + audio fMP4 segments into a single `.mp4` with distinct track IDs and proper `moov` + `moof`/`mdat` structure. Verify output boxes in tests!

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
  - `downloadAndAssembleStream(input: { jobId: string; url: string; kind: 'hls' | 'dash'; variantId?: string; title: string; signal: AbortSignal; onProgress: (progress: Omit<DownloadProgress, 'itemId' | 'tabId'>) => void; fetchImpl?: typeof fetch }): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }>`

- [ ] **Step 1: Write failing tests in `tests/streamDownloader.test.ts`**
  - Tests `inspectStream` for master HLS, live HLS, and static DASH using mocked `fetchImpl`.
  - Tests `downloadAndAssembleStream` for:
    - Master HLS → resolves chosen variant + audio rendition (or single TS variant), downloads segments, remuxes, reports monotonic progress (`downloading` → `remuxing`), returns `.mp4` bytes & sanitized filename.
    - AES-128 HLS → fetches key, decrypts segments, remuxes.
    - DASH → resolves video + audio tracks, fetches segments, merges fMP4 tracks into `.mp4` (or passes through single-track `.webm`).
    - Cancellation via `AbortController` rejects with abort error.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/streamDownloader.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/streamDownloader.ts` and `src/offscreen/index.ts`**
  - `src/offscreen/index.ts` listens for `chrome.runtime.onMessage`:
    - `OFFSCREEN_INSPECT_STREAM` → returns `inspectStream(...)`
    - `OFFSCREEN_START_DOWNLOAD` → tracks `AbortController` by `jobId`, runs `downloadAndAssembleStream`, wraps `bytes` in `new Blob([bytes], { type: mimeType })`, calls `URL.createObjectURL(blob)` (stored in `blobUrls` map by `jobId`), sends `OFFSCREEN_BLOB_READY` to background.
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
- Consumes: `MediaItem` from `src/shared/types.ts`, `classifyMediaCandidate` and `normalizeMediaUrl` from `src/shared/mediaClassifier.ts`
- Produces:
  - `TabStateStore`: `addMediaItem(item)`, `getTabItems(tabId)`, `clearTab(tabId)`, `updateTabTitle(tabId, title)`, `syncBadge(tabId)`
  - `createSniffer(deps)`: handles `onBeforeSendHeaders` (short-lived LRU map of `requestId` → `{ referer, origin }`), `onHeadersReceived` (filters extension origin `initiator`, classifies media, deduplicates, stores in `TabStateStore`)
  - `HeaderRuleManager`: `acquireForUrl(opts: { urlPatterns: string[]; referer?: string; origin?: string }): Promise<number[]>`, `releaseRuleIds(ruleIds: number[]): Promise<void>`

- [ ] **Step 1: Write failing tests in `tests/tabState.test.ts`, `tests/sniffer.test.ts`, `tests/headerRules.test.ts`**
  - `tests/tabState.test.ts`: isolates items per `tabId` in mocked `chrome.storage.session`, caps at 50 items, updates badge text (`""` when 0, `"3"` when 3), clears on `clearTab`.
  - `tests/sniffer.test.ts`: ignores requests whose `initiator` starts with `chrome-extension://<selfId>`, ignores `tabId < 0`, attaches captured `Referer`/`Origin` from `onBeforeSendHeaders` onto the stored `MediaItem`, deduplicates normalized URLs, updates `mimeType`/`sizeBytes` if better metadata arrives.
  - `tests/headerRules.test.ts`: creates session-scoped `declarativeNetRequest.updateSessionRules` entries restricted to the target domains/URLs and extension tab/initiator (`tabIds: [-1]` for background/offscreen extension context), and guarantees `removeRuleIds` cleanup via `releaseRuleIds`.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/tabState.test.ts tests/sniffer.test.ts tests/headerRules.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `tabState.ts`, `sniffer.ts`, and `headerRules.ts`**
  - Keep all Chrome API dependencies injectable so tests run cleanly without real Chrome.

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
- Consumes: `TabStateStore`, `HeaderRuleManager`, `RuntimeMessage`, `sanitizeFilename`
- Produces:
  - `DownloadCoordinator` in `src/background/downloader.ts`: `inspectStream`, `startDownload`, `cancelDownload`, `handleDownloadChanged`, `handleBlobReady`, `handleProgress`, `getTabJobs`
  - Complete `src/background/index.ts`, `src/content/detector.ts`, `src/popup/index.ts`, `src/popup/popup.css`

- [ ] **Step 1: Write failing tests in `tests/downloader.test.ts`, `tests/detector.test.ts`, `tests/popup.test.ts`**
  - `tests/downloader.test.ts`:
    - Direct download acquires header rule if `referer`/`origin` present, calls `chrome.downloads.download`, releases rule on `onChanged` `complete` or `interrupted` (and on immediate `download()` failure).
    - Stream download creates offscreen document (`reasons: ['BLOBS']`), acquires header rules for manifest + wildcard host prefix, handles `OFFSCREEN_BLOB_READY` → `chrome.downloads.download({ url: blobUrl, filename })`, sends `OFFSCREEN_REVOKE_BLOB` and releases rules when `onChanged` reports `complete`/`interrupted`, and closes offscreen when `activeJobs === 0`.
  - `tests/detector.test.ts`: extracts unique `http:`/`https:` URLs from `<video>`, `<audio>`, `<source>`, ignores `blob:`/`data:`, includes `document.title`.
  - `tests/popup.test.ts`: renders empty state, renders sorted items (`HLS`/`DASH` + video before audio), only calls `INSPECT_STREAM` when **Load qualities** (or **Download**) is clicked (never on initial render), renders variant dropdown, progress/cancel state, copy URL, and inline error banner.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx.cmd vitest run tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts` -> Expected: FAIL.

- [ ] **Step 3: Implement `downloader.ts`, `src/background/index.ts`, `src/content/detector.ts`, `src/popup/index.ts`, and `src/popup/popup.css`**
  - Clean, accessible dark/light-aware CSS for the popup (400px wide, crisp badges, progress bar, error states).

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx.cmd vitest run tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts` -> Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add src/background/ src/content/ src/popup/ tests/downloader.test.ts tests/detector.test.ts tests/popup.test.ts && git commit -m "feat: add download coordinator, DOM detector, and popup UI"`

---

### Task 9: Full Build, Privacy/Bundle Audit & Final Verification

**Files:**
- Create: `README.md` (brief load-unpacked instructions for Chrome)
- Modify: `tests/build.test.ts` (add privacy/bundle audit assertions on `dist/`)

**Interfaces:**
- Verifies complete `dist/` output and full test suite.

- [ ] **Step 1: Add `dist/` bundle audit assertions to `tests/build.test.ts`**
  - Assert `dist/manifest.json` has exact expected permissions and no `externally_connectable` or remote CSP URLs.
  - Assert no built `.js` or `.html` file in `dist/` contains external `<script src="http` or `fetch("https://` telemetry/CDN endpoints.
  - Assert `dist/` JS assets stay compact (`< 1 MB` total JS bundle).

- [ ] **Step 2: Run full verification**
  - Run: `npm.cmd run typecheck && npm.cmd run build && npm.cmd test`
  - Expected: 0 type errors, clean Vite build, all Vitest suites passing with pristine output.

- [ ] **Step 3: Commit final verification & README**
  - `git add README.md tests/build.test.ts && git commit -m "docs: add unpacked installation guide and bundle audit tests"`
