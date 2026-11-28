# Video Downloader Extension

A local-first Chrome Manifest V3 extension that detects and downloads direct media files, VOD HLS (`.m3u8`) streams, and VOD DASH (`.mpd`) streams directly in the browser.

## Supported Scope & Privacy

- **Supported formats:**
  - Direct video and audio URLs (`.mp4`, `.webm`, `.mov`, `.m4v`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.wav`, `.flac`)
  - VOD **HLS** (`.m3u8`) playlists (master variant selection, TS and fMP4 segments, clear `AES-128` decryption)
  - VOD **DASH** (`.mpd`) manifests (video + audio adaptation/representation selection and local MP4 remuxing)
- **Not supported:** Live streams, DRM-protected streams (Widevine, FairPlay, PlayReady, `SAMPLE-AES`), and MSE blob-only streams without an underlying media/manifest URL.
- **Privacy guarantees:**
  - Zero telemetry, analytics, or tracking.
  - Zero external servers, backend proxies, or remote scripts/CDNs—all parsers and remuxers (`m3u8-parser`, `mpd-parser`, `mux.js`, `mp4box`) are bundled locally in `dist/`.
  - All outbound requests go strictly to the media, manifest, segment, and key URLs for tabs and downloads you initiate.

## Build & Verify Locally

Install dependencies and run typechecking, production build, and tests (on Windows PowerShell, use `npm.cmd`):

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

> On macOS/Linux, use `npm` instead of `npm.cmd`. Make sure `npm.cmd run build` has generated `dist/` before running `npm.cmd test`, as `tests/build.test.ts` audits the built `dist/` bundle.

## Install in Chrome (Load Unpacked)

1. Build the extension so `dist/` is up to date (`npm.cmd run build`).
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** using the toggle in the top-right corner.
4. Click **Load unpacked** and select the `dist/` directory inside this repository.
5. Pin **Video Downloader** from the Chrome toolbar puzzle menu, open a page with media, and click the extension icon to inspect and download detected streams.
