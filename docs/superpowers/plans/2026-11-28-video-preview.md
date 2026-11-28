# Video Preview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add zero-request page-captured video thumbnails, an on-demand inline `<video>` preview player for Direct and HLS (`hls.js`) streams with scoped DNR header support, and a Focus-in-tab action for DASH streams.

**Architecture:** `content/detector.ts` captures scaled `160x90` JPEG frames (via `<canvas>`) and `poster` URLs from `<video>` elements and handles `CONTENT_FOCUS_VIDEO`. `TabStateStore` stores per-item thumbnails and a tab-level `pagePreview` in `chrome.storage.session`. `DownloadCoordinator` (or preview rule helpers inside it) manages transient `HeaderRuleManager` rules for popup previews and cleans them up on `STOP_PREVIEW` or `popup-preview` port disconnect. `src/popup/previewPlayer.ts` wraps native `<video>` and `hls.js` with cross-host DNR rule registration, and `src/popup/index.ts` renders thumbnails, **Preview**/**Close**, and **Focus** controls without interrupting active playback on progress updates.

**Tech Stack:** TypeScript, Vite, Vitest (`happy-dom`), Chrome MV3 APIs, `hls.js`.

**Spec:** `docs/superpowers/specs/2026-11-28-video-preview-design.md`

## Global Constraints
- Platform: Chrome MV3; Windows toolchain (`npm.cmd` / `node` / `npx.cmd`; `;` in PowerShell).
- Strict CSP & Privacy: zero remote CDNs/scripts, zero `eval()`, zero telemetry, `chrome.storage.session` only, `content/detector.ts` free of runtime imports (`import type` only).
- Message routing: every `RuntimeMessage` has `target: 'background' | 'offscreen' | 'popup' | 'content'`; listeners ignore unrelated targets cleanly.
- On-demand preview only: no automatic video/manifest fetching on popup open; all preview DNR rules released on stop or popup port disconnect.

---

### Task 1: Dependencies (`hls.js`), Shared Types & Bundle Verification

**Files:**
- Modify: `package.json`, `package-lock.json`
- Modify: `src/shared/types.ts`
- Modify: `tests/build.test.ts` (update bundle size limit if needed after measuring `hls.light.mjs`, keeping strictly as small as possible and verifying zero remote URLs)

**Interfaces:**
- Add to `src/shared/types.ts`:
  - `VideoPreviewMedia`: `{ thumbnailDataUrl?: string; posterUrl?: string }`
  - `PageMediaEntry`: `{ url: string; thumbnailDataUrl?: string; posterUrl?: string }`
  - `MediaItem`: add optional `thumbnailDataUrl?: string; posterUrl?: string`
  - `MessageTarget`: add `'content'` (`'background' | 'offscreen' | 'popup' | 'content'`)
  - `RuntimeMessage`:
    - Update `PAGE_MEDIA_FOUND`: `{ type: 'PAGE_MEDIA_FOUND'; target: 'background'; urls: string[]; entries?: PageMediaEntry[]; pagePreview?: VideoPreviewMedia; title: string }`
    - Add `PAGE_PREVIEW_UPDATED`: `{ type: 'PAGE_PREVIEW_UPDATED'; target: 'background'; pagePreview: VideoPreviewMedia; entries?: PageMediaEntry[] }`
    - Add `START_PREVIEW`: `{ type: 'START_PREVIEW'; target: 'background'; tabId: number; itemId: string; extraUrls?: string[] }`
    - Add `ENSURE_PREVIEW_HEADER_RULES`: `{ type: 'ENSURE_PREVIEW_HEADER_RULES'; target: 'background'; previewId: string; urls: string[] }`
    - Add `STOP_PREVIEW`: `{ type: 'STOP_PREVIEW'; target: 'background'; previewId: string }`
    - Add `FOCUS_PAGE_VIDEO`: `{ type: 'FOCUS_PAGE_VIDEO'; target: 'background'; tabId: number; url?: string }`
    - Add `CONTENT_FOCUS_VIDEO`: `{ type: 'CONTENT_FOCUS_VIDEO'; target: 'content'; url?: string }`

- [ ] **Step 1:** Install `hls.js` (`npm.cmd install hls.js`, using `BypassSandbox: true` if needed for network), verify `hls.js/dist/hls.light.mjs` exports and TypeScript types.
- [ ] **Step 2:** Update `src/shared/types.ts` and adjust `tests/build.test.ts` bundle budget assertion only if `hls.light.mjs` pushes `dist/` JS over 1 MB (measure exact built bytes first; prefer `< 1 MB` if `hls.light.mjs` fits!).
- [ ] **Step 3:** Run `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`, and commit (`feat: add hls.js dependency and video preview message types`).

---

### Task 2: Content Script Thumbnail Capture, Focus-in-Tab & Tab Preview Storage

**Files:**
- Modify: `src/content/detector.ts`
- Modify: `src/background/tabState.ts`
- Modify: `tests/detector.test.ts`
- Modify: `tests/tabState.test.ts`

**Interfaces:**
- `src/content/detector.ts`:
  - `captureVideoThumbnail(video: HTMLVideoElement): VideoPreviewMedia` (scales up to `160x90`, draws onto `canvas`, exports `image/jpeg` quality `0.65`, catches `SecurityError` on cross-origin tainted canvases, falls back to resolved `poster` URL).
  - `collectPageMediaSnapshot(doc?: Document): { urls: string[]; entries: PageMediaEntry[]; pagePreview?: VideoPreviewMedia; title: string }` (retaining `collectMediaUrls(doc)` export for compatibility).
  - `focusPageVideo(doc: Document, url?: string): boolean` (finds matching `<video>` by `currentSrc`/`src`/`<source>` or largest visible `<video>`, calls `scrollIntoView({ behavior: 'smooth', block: 'center' })` and briefly pulses an outline).
  - `startMediaDetector`: listens to `loadeddata` (capture phase, debounced) in addition to `loadstart` and `MutationObserver` so decoded frames trigger `PAGE_PREVIEW_UPDATED`.
  - `createDetectorMessageHandler`: handles `CONTENT_FOCUS_VIDEO` in addition to `GET_PAGE_METADATA`.
- `src/background/tabState.ts`:
  - `mergeMediaItem`: upgrades `thumbnailDataUrl` and `posterUrl`.
  - `TabStateStore`: adds `setTabPreview(tabId, preview)` and `getTabPreview(tabId)` persisted in `chrome.storage.session` (`tab_preview:<tabId>`), cleared in `clearTab(tabId)`.

- [ ] **Step 1:** Write failing tests in `tests/detector.test.ts` and `tests/tabState.test.ts`.
- [ ] **Step 2:** Run `npx.cmd vitest run tests/detector.test.ts tests/tabState.test.ts` -> verify RED.
- [ ] **Step 3:** Implement updates in `src/content/detector.ts` and `src/background/tabState.ts`.
- [ ] **Step 4:** Run tests + `npm.cmd run typecheck` -> verify GREEN, then commit.

---

### Task 3: Background Preview DNR Rules & Focus Routing

**Files:**
- Modify: `src/background/downloader.ts`
- Modify: `src/background/index.ts`
- Modify: `tests/downloader.test.ts`

**Interfaces:**
- `src/background/downloader.ts`:
  - `DownloadCoordinator`:
    - `startPreview(tabId: number, itemId: string, extraUrls?: string[]): Promise<{ previewId: string; ruleIds: number[] }>`
    - `ensurePreviewHeaderRules(previewId: string, urls: string[]): Promise<void>`
    - `stopPreview(previewId: string): Promise<void>`
    - `stopAllPreviews(): Promise<void>`
    - Persists `preview_rules` (`Record<string, number[]>`) in `chrome.storage.session` so SW sleep/restart never leaks preview DNR rules.
- `src/background/index.ts`:
  - Updates `PAGE_MEDIA_FOUND` to attach `entries` thumbnails onto `MediaItem`s and save `pagePreview` in `TabStateStore`.
  - Handles `PAGE_PREVIEW_UPDATED` (stores `pagePreview` + updates matching item thumbnails, notifies popup `TAB_STATE_UPDATED`).
  - `GET_TAB_STATE` returns `{ items, jobs, title, preview }`.
  - Handles `START_PREVIEW`, `ENSURE_PREVIEW_HEADER_RULES`, `STOP_PREVIEW`, `FOCUS_PAGE_VIDEO` (calling `chrome.tabs.sendMessage` with `{ type: 'CONTENT_FOCUS_VIDEO', target: 'content', url }`).
  - Subscribes to `chrome.runtime.onConnect` for `'popup-preview'` ports and calls `coordinator.stopAllPreviews()` in `port.onDisconnect`.

- [ ] **Step 1:** Write failing tests in `tests/downloader.test.ts` covering preview rule acquisition, cross-host `ensurePreviewHeaderRules`, `stopPreview`, `popup-preview` port disconnect cleanup, `PAGE_MEDIA_FOUND`/`PAGE_PREVIEW_UPDATED` thumbnails, and `FOCUS_PAGE_VIDEO`.
- [ ] **Step 2:** Run `npx.cmd vitest run tests/downloader.test.ts` -> verify RED.
- [ ] **Step 3:** Implement in `src/background/downloader.ts` and `src/background/index.ts`.
- [ ] **Step 4:** Run tests + `npm.cmd run typecheck` -> verify GREEN, then commit.

---

### Task 4: Popup Thumbnail Cards, On-Demand Preview Player (`hls.js`) & Focus UI

**Files:**
- Create: `src/popup/previewPlayer.ts`
- Modify: `src/popup/index.ts`
- Modify: `src/popup/popup.css`
- Create: `tests/previewPlayer.test.ts`
- Modify: `tests/popup.test.ts`
- Modify: `tests/build.test.ts` (verify final bundle & privacy audit)

**Interfaces:**
- `src/popup/previewPlayer.ts`:
  - `mountVideoPreview(options: { container: HTMLElement; url: string; kind: 'direct' | 'hls'; ensureUrls?: (urls: string[]) => Promise<void>; onError?: (msg: string) => void; HlsImpl?: ... }): { destroy: () => void }`
  - For `'direct'`: mounts `<video controls muted playsinline preload="metadata">` with `src = url`.
  - For `'hls'`: mounts `<video controls muted playsinline>` and attaches `hls.js` (`hls.light.mjs`), wrapping the loader so `ensureUrls([context.url])` runs before `super.load(...)` for manifest, level, key, and segment requests.
- `src/popup/index.ts` & `src/popup/popup.css`:
  - Connects `chrome.runtime.connect({ name: 'popup-preview' })` on init and disconnects in `destroy()`.
  - Renders `88x50` thumbnail slot on video cards (`direct` non-audio, `hls`, `dash`) using `item.thumbnailDataUrl ?? tabPreview?.thumbnailDataUrl ?? item.posterUrl ?? tabPreview?.posterUrl`, with clean SVG/CSS fallback on missing/`onerror`.
  - Adds **Preview** / **Close** toggle button on `direct` (non-audio) and `hls` cards; opens inline player inside `.media-card` (only one active preview at a time; uses selected variant URL if inspected).
  - Adds **Focus** button on `dash` cards calling `FOCUS_PAGE_VIDEO`.
  - Preserves an active inline preview container across `DOWNLOAD_PROGRESS` / `TAB_STATE_UPDATED` updates so active playback doesn't reset mid-preview!

- [ ] **Step 1:** Write failing tests in `tests/previewPlayer.test.ts` and `tests/popup.test.ts`.
- [ ] **Step 2:** Run `npx.cmd vitest run tests/previewPlayer.test.ts tests/popup.test.ts` -> verify RED.
- [ ] **Step 3:** Implement `src/popup/previewPlayer.ts`, `src/popup/index.ts`, and `src/popup/popup.css`.
- [ ] **Step 4:** Run `npm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm.cmd run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm.cmd test` -> verify GREEN, then commit.
- [ ] **Step 5:** Run final whole-branch review, merge/push PR on GitHub!
