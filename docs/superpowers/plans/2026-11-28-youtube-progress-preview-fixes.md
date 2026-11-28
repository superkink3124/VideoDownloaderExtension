# YouTube, HLS Audio, Hover Preview & Direct Download Progress Fixes Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Fix all issues found during real YouTube & 30 MB direct-download testing: live progress polling for direct downloads, HLS audio-group fallback + byte-range + multi-init TS remuxing, YouTube/site thumbnail (`og:image`/YouTube overlay/ID) & duration (`MM:SS`) capture, thumbnail hover-to-play preview, distinct stream URL labels, and best-effort YouTube `streamingData` adaptive MP4+audio merging.

**Architecture:** Extends existing MV3 modules without breaking privacy/CSP boundaries: (1) `DownloadCoordinator` polls `chrome.downloads.search` while direct jobs are active; (2) `hlsParser` + `dashParser` + `fetchPool` + `streamDownloader` + `remuxer` fix audio group fallbacks, byte ranges, duration extraction, and multi-track TS init segments; (3) `detector.ts` + a tiny `world: "MAIN"` `youtubeMain.ts` extract `video.duration`, fallback thumbnails (`og:image`, YouTube overlay/videoId), SPA navigation resets, and unencrypted YouTube adaptive formats; (4) `popup/index.ts` displays duration badges, hover-to-play thumbnails, distinguishing URL labels, and YouTube quality selectors.

**Tech Stack:** TypeScript, Vite, Vitest (`happy-dom`), Chrome MV3 APIs, `m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`, `hls.js/light`.

## Global Constraints
- Platform: Chrome MV3; Windows toolchain (`npm.cmd` / `node` / `npx.cmd`; `;` in PowerShell; git commands use `BypassSandbox: true` if `.git` lock hits sandbox).
- Strict CSP & Privacy: zero remote CDNs/scripts, zero `eval()`, zero telemetry, `chrome.storage.session` only, `< 1 MB` total `dist/` JS target.
- Content scripts (`content.js` and `youtube-main.js`): standalone IIFEs with zero runtime imports (`import type` only).

---

### Task 1: Direct Download Live Progress Polling (`src/background/downloader.ts`, `tests/downloader.test.ts`)
- Extend `DownloadsApiLike` with `search?: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>`.
- Add bounded polling (`DEFAULT_DIRECT_PROGRESS_POLL_MS = 400`) in `DownloadCoordinator` active ONLY while direct jobs with `downloadId !== undefined` exist (cleared immediately when none remain, and cleaned up via `dispose()` if needed).
- Compute `percent` and MB `detail` (`12.4 / 30.0 MB`), save updated job, broadcast `DOWNLOAD_PROGRESS`, synthesize `handleDownloadChanged` if `search` reveals `complete`/`interrupted`, and trigger an immediate sync in `getTabJobs(tabId)`.

### Task 2: HLS Audio Fallback, Byte-Range Support, Duration Extraction & Remuxer Multi-Init Fix
- Update `src/shared/types.ts` (`durationSeconds?`, `hasAudio?`, `MediaKind = 'direct' | 'hls' | 'dash' | 'youtube'`, `youtubeVariants?` on `MediaItem` and `PageMediaEntry`).
- `src/lib/fetchPool.ts`: support optional `range?: { offset: number; length: number }` sending `Range: bytes=start-end` header.
- `src/lib/hlsParser.ts`: add direct line-level `#EXT-X-MEDIA:TYPE=AUDIO` fallback (handles missing `NAME` and `AUTOSELECT=YES` / default-group fallback), parse `segment.byterange` + `segment.map.byterange`, sum `#EXTINF` into `durationSeconds`, and annotate `hasAudio` (`false` when video-only codec & no `audioUrl`).
- `src/lib/dashParser.ts`: parse ISO-8601 `MPD@mediaPresentationDuration` into `durationSeconds`.
- `src/lib/remuxer.ts`: fix `remuxTsSegmentsToMp4` so if `mux.js` emits multiple `'data'` events with separate `video` and `audio` `initSegment`s, both tracks are collected and merged via `mergeFmp4TracksToMp4` instead of dropping the second `initSegment`.
- `src/lib/streamDownloader.ts`: forward `byterange` for HLS segments & `EXT-X-MAP` init segments (cache key `${uri}#${offset}:${length}`), propagate `durationSeconds` if needed, and support `kind: 'youtube'` paired video+audio MP4 merging via `mergeFmp4TracksToMp4`.

### Task 3: YouTube & Page Thumbnail/Duration Capture, SPA Navigation & YouTube `streamingData` Extractor
- Create `src/shared/youtubeFormats.ts`: pure parser turning raw YouTube `playerResponse` (`videoDetails` + `streamingData`) into `durationSeconds`, `thumbnailUrl`, `title`, and `StreamVariant[]` (unencrypted muxed `formats` + paired `video/mp4` & `audio/mp4` `adaptiveFormats`, plus honest `cipheredOnly` flag if all use `signatureCipher`).
- Create `src/content/youtubeMain.ts` (`world: "MAIN"`, `import type` only) + Vite build config (`vite.youtube.config.ts`) + `public/manifest.json` `content_scripts` entry for `*://*.youtube.com/*` -> `youtube-main.js`.
- Update `src/content/detector.ts`: capture `video.duration` on `loadedmetadata`/`durationchange`; add fallback thumbnails (`.ytp-cued-thumbnail-overlay-image`, `og:image`, `twitter:image`, `itemprop="thumbnailUrl"`, `image_src`, and YouTube `videoId` -> `i.ytimg.com/vi/<id>/hqdefault.jpg`); handle YouTube SPA navigation resets (`yt-navigate-finish`, `popstate`, URL change); listen for validated `vde-yt-player` `window.postMessage` and emit YouTube media item/variants via `PAGE_MEDIA_FOUND`.
- Update `src/background/tabState.ts`, `src/background/downloader.ts`, `src/background/index.ts` to store & pass `durationSeconds`, `youtubeVariants`, handle `kind: 'youtube'` inspection & download (direct muxed vs offscreen paired MP4 merge), and update `tests/build.test.ts` for `dist/youtube-main.js`.

### Task 4: Popup Duration Badge, Thumbnail Hover-to-Play, Distinct URL Labels & YouTube Card Support
- Update `src/popup/index.ts` and `src/popup/popup.css`:
  - Render formatted `MM:SS` / `H:MM:SS` `.thumb-duration` badge on thumbnails (and inline metadata when no thumbnail, or audio).
  - Add `.thumb-play-badge` overlay + **hover-to-preview** (200ms hover intent delay on `.thumb-wrap` for `direct` non-audio & `hls`, suppressed until `mouseleave` after explicit **Close**), plus click-thumbnail toggle.
  - Disambiguate duplicate `hostname/lastSegment` URLs in `extractUrlLabel` (preserving differentiating query params like `itag` or short query summary when paths collide, plus showing `Video-only` warning when `hasAudio === false`).
  - Support `kind: 'youtube'` cards (badge `YT`, pre-populated quality dropdown when `youtubeVariants` present, inline ciphered warning if `cipheredOnly`, Download & Copy URL).
- Run `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`, verify `< 1 MB` total `dist/` JS, and push updated `feat/video-preview`.
