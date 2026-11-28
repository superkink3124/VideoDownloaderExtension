import type {
  PageMediaEntry,
  RuntimeMessage,
  VideoPreviewMedia,
} from '../shared/types.js';
import { parseYouTubePlayerResponse } from '../shared/youtubeFormats.js';

const DEFAULT_DEBOUNCE_MS = 250;
const MAX_THUMBNAIL_WIDTH = 160;
const MAX_THUMBNAIL_HEIGHT = 90;
const THUMBNAIL_JPEG_QUALITY = 0.65;
const FOCUS_HIGHLIGHT_OUTLINE = '3px solid #2563eb';
const FOCUS_HIGHLIGHT_DURATION_MS = 1500;
const YT_PATH_VIDEO_RE = /^\/(?:shorts|embed|live)\/([^/?#]+)/;

const activeFocusHighlights = new WeakMap<
  HTMLVideoElement,
  { timer: ReturnType<typeof setTimeout>; previousOutline: string }
>();

function resolveUrlWithProtocols(
  raw: string | null | undefined,
  baseUri: string,
  allowedProtocols: ReadonlySet<string>,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = baseUri ? new URL(trimmed, baseUri) : new URL(trimmed);
    if (!allowedProtocols.has(parsed.protocol)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const POSTER_PROTOCOLS = new Set(['http:', 'https:', 'data:']);

function resolveHttpUrl(raw: string | null | undefined, baseUri: string): string | null {
  return resolveUrlWithProtocols(raw, baseUri, HTTP_PROTOCOLS);
}

function getDocBaseUri(doc?: Document | null): string {
  return doc?.baseURI || (typeof location !== 'undefined' ? location.href : '');
}

function getNormalizedPageUrl(doc?: Document | null): string {
  const raw =
    doc?.location?.href ||
    (typeof location !== 'undefined' ? location.href : '') ||
    doc?.baseURI ||
    '';
  if (!raw) {
    return '';
  }
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const hashIdx = raw.indexOf('#');
    return hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  }
}

function isYouTubeHost(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    return /(?:^|\.)youtube\.com$/i.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function isYouTubeVideoPageUrl(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (!/(?:^|\.)youtube\.com$/i.test(parsed.hostname)) {
      return false;
    }
    return /^\/(?:watch|shorts|embed|live)(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function extractYouTubeVideoIdFromUrl(rawUrl: string): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (/^(?:www\.|m\.)?youtu\.be$/i.test(parsed.hostname)) {
      const shortId = parsed.pathname.split('/').filter(Boolean)[0]?.trim();
      return shortId || null;
    }
    if (!/(?:^|\.)youtube\.com$/i.test(parsed.hostname)) {
      return null;
    }
    const vParam = parsed.searchParams.get('v')?.trim();
    if (vParam) {
      return vParam;
    }
    const pathMatch = YT_PATH_VIDEO_RE.exec(parsed.pathname);
    return pathMatch?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function extractBackgroundImageUrl(rawValue: string | null | undefined, baseUri: string): string | null {
  if (!rawValue) {
    return null;
  }
  const match = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(rawValue);
  if (!match?.[2]) {
    return null;
  }
  return resolveHttpUrl(match[2], baseUri);
}

function extractPageFallbackThumbnailUrl(doc: Document, baseUri: string): string | null {
  const pageUrl = getNormalizedPageUrl(doc) || baseUri;
  const urlVideoId = extractYouTubeVideoIdFromUrl(pageUrl);
  if (urlVideoId) {
    return `https://i.ytimg.com/vi/${encodeURIComponent(urlVideoId)}/hqdefault.jpg`;
  }

  if (isYouTubeVideoPageUrl(pageUrl)) {
    const flexyVideoId = doc
      .querySelector('ytd-watch-flexy[video-id]')
      ?.getAttribute('video-id')
      ?.trim();
    if (flexyVideoId) {
      return `https://i.ytimg.com/vi/${encodeURIComponent(flexyVideoId)}/hqdefault.jpg`;
    }
  }

  const overlayEl = doc.querySelector('.ytp-cued-thumbnail-overlay-image');
  if (overlayEl) {
    const inlineStyle = (overlayEl as HTMLElement).style?.backgroundImage;
    const styleAttr = overlayEl.getAttribute('style');
    const styleBgMatch = styleAttr
      ? /background-image\s*:\s*([^;]+)/i.exec(styleAttr)?.[1]
      : undefined;
    const overlayUrl =
      extractBackgroundImageUrl(inlineStyle, baseUri) ??
      extractBackgroundImageUrl(styleBgMatch, baseUri);
    if (overlayUrl) {
      return overlayUrl;
    }
  }

  const metaSelectors: Array<[string, string]> = [
    ['meta[property="og:image"]', 'content'],
    ['meta[name="og:image"]', 'content'],
    ['meta[name="twitter:image"]', 'content'],
    ['meta[property="twitter:image"]', 'content'],
    ['link[itemprop="thumbnailUrl"]', 'href'],
    ['meta[itemprop="thumbnailUrl"]', 'content'],
    ['link[rel="image_src"]', 'href'],
  ];

  for (const [selector, attr] of metaSelectors) {
    const el = doc.querySelector(selector);
    const resolved = resolveHttpUrl(el?.getAttribute(attr), baseUri);
    if (resolved) {
      return resolved;
    }
  }

  return null;
}

function previewKey(preview?: VideoPreviewMedia): string {
  if (!preview) {
    return '';
  }
  return `${preview.thumbnailDataUrl ?? ''}\0${preview.posterUrl ?? ''}\0${preview.durationSeconds ?? ''}`;
}

/**
 * Captures a scaled (`<=160x90`, JPEG `0.65`) frame thumbnail when video frame
 * data is ready and untainted, and extracts any `http:`/`https:`/`data:` poster.
 */
export function captureVideoThumbnail(video: HTMLVideoElement): VideoPreviewMedia {
  const result: VideoPreviewMedia = {};
  const doc = video.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  const posterResolved = resolveUrlWithProtocols(
    video.getAttribute('poster'),
    getDocBaseUri(doc),
    POSTER_PROTOCOLS,
  );
  if (posterResolved) {
    if (posterResolved.startsWith('data:')) {
      if (/^data:image\//i.test(posterResolved)) {
        result.thumbnailDataUrl = posterResolved;
      }
    } else {
      result.posterUrl = posterResolved;
    }
  }

  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && doc) {
    const scale = Math.min(
      MAX_THUMBNAIL_WIDTH / video.videoWidth,
      MAX_THUMBNAIL_HEIGHT / video.videoHeight,
      1,
    );
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = doc.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    try {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', THUMBNAIL_JPEG_QUALITY);
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:') && dataUrl !== 'data:,') {
          result.thumbnailDataUrl = dataUrl;
        }
      }
    } catch {
      // Cross-origin tainted canvases throw SecurityError; keep any poster fallback.
    }
  }

  const duration = video.duration;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    result.durationSeconds = duration;
  }

  return result;
}

/**
 * Scans `<video>`, `<audio>`, and `<source>` elements for unique `http:`/`https:` URLs,
 * ignoring `blob:`, `data:`, and `mediastream:` sources.
 */
export function collectMediaUrls(doc: Document = document): string[] {
  const seen = new Set<string>();
  const baseUri = getDocBaseUri(doc);
  const elements = doc.querySelectorAll('video, audio, source');

  for (const el of elements) {
    const candidates: Array<string | null | undefined> = [];
    if ('currentSrc' in el && typeof (el as HTMLMediaElement).currentSrc === 'string') {
      candidates.push((el as HTMLMediaElement).currentSrc);
    }
    candidates.push(el.getAttribute('src'));

    for (const candidate of candidates) {
      const resolved = resolveHttpUrl(candidate, baseUri);
      if (resolved) {
        seen.add(resolved);
      }
    }
  }

  return Array.from(seen);
}

/**
 * Collects unique media URLs, per-entry thumbnail/poster metadata, and the
 * best page-level `<video>` preview alongside the document title.
 */
export function collectPageMediaSnapshot(doc: Document = document): {
  urls: string[];
  entries: PageMediaEntry[];
  pagePreview?: VideoPreviewMedia;
  title: string;
} {
  const baseUri = getDocBaseUri(doc);
  const videoPreviews = new Map<Element, VideoPreviewMedia>();
  let bestThumb: { preview: VideoPreviewMedia; area: number } | null = null;
  let bestPoster: { preview: VideoPreviewMedia; area: number } | null = null;
  let bestDuration: { duration: number; area: number } | null = null;

  for (const video of doc.querySelectorAll('video')) {
    const preview = captureVideoThumbnail(video);
    videoPreviews.set(video, preview);
    const area =
      video.videoWidth > 0 && video.videoHeight > 0
        ? video.videoWidth * video.videoHeight
        : 0;
    if (preview.durationSeconds !== undefined) {
      if (!bestDuration || area > bestDuration.area) {
        bestDuration = { duration: preview.durationSeconds, area };
      }
    }
    if (preview.thumbnailDataUrl) {
      if (!bestThumb || area > bestThumb.area) {
        bestThumb = { preview, area };
      }
    } else if (preview.posterUrl) {
      if (!bestPoster || area > bestPoster.area) {
        bestPoster = { preview, area };
      }
    }
  }

  let pagePreview: VideoPreviewMedia | undefined =
    bestThumb?.preview ?? bestPoster?.preview;
  if (!pagePreview) {
    const fallbackPoster = extractPageFallbackThumbnailUrl(doc, baseUri);
    if (fallbackPoster || bestDuration) {
      pagePreview = {
        ...(fallbackPoster ? { posterUrl: fallbackPoster } : {}),
        ...(bestDuration ? { durationSeconds: bestDuration.duration } : {}),
      };
    }
  } else if (pagePreview.durationSeconds === undefined && bestDuration) {
    pagePreview = {
      ...pagePreview,
      durationSeconds: bestDuration.duration,
    };
  }

  const entries: PageMediaEntry[] = [];
  const entryByUrl = new Map<string, PageMediaEntry>();
  const elements = doc.querySelectorAll('video, audio, source');

  for (const el of elements) {
    let preview: VideoPreviewMedia | undefined;
    if (el.tagName === 'VIDEO') {
      preview = videoPreviews.get(el);
    } else if (el.tagName === 'SOURCE' && el.parentElement?.tagName === 'VIDEO') {
      preview = videoPreviews.get(el.parentElement);
    }

    const candidates: Array<string | null | undefined> = [];
    if ('currentSrc' in el && typeof (el as HTMLMediaElement).currentSrc === 'string') {
      candidates.push((el as HTMLMediaElement).currentSrc);
    }
    candidates.push(el.getAttribute('src'));

    for (const candidate of candidates) {
      const resolved = resolveHttpUrl(candidate, baseUri);
      if (!resolved) {
        continue;
      }
      const existing = entryByUrl.get(resolved);
      if (!existing) {
        const entry: PageMediaEntry = { url: resolved };
        if (preview?.thumbnailDataUrl) {
          entry.thumbnailDataUrl = preview.thumbnailDataUrl;
        }
        if (preview?.posterUrl) {
          entry.posterUrl = preview.posterUrl;
        }
        if (preview?.durationSeconds !== undefined) {
          entry.durationSeconds = preview.durationSeconds;
        }
        entryByUrl.set(resolved, entry);
        entries.push(entry);
      } else if (preview) {
        if (!existing.thumbnailDataUrl && preview.thumbnailDataUrl) {
          existing.thumbnailDataUrl = preview.thumbnailDataUrl;
        }
        if (!existing.posterUrl && preview.posterUrl) {
          existing.posterUrl = preview.posterUrl;
        }
        if (existing.durationSeconds === undefined && preview.durationSeconds !== undefined) {
          existing.durationSeconds = preview.durationSeconds;
        }
      }
    }
  }

  const urls = entries.map((entry) => entry.url);
  const title = doc.title ?? '';
  return pagePreview ? { urls, entries, pagePreview, title } : { urls, entries, title };
}

function findMatchingVideo(
  videos: HTMLVideoElement[],
  url: string,
  baseUri: string,
): HTMLVideoElement | undefined {
  for (const video of videos) {
    const rawSrc = video.getAttribute('src');
    if (
      video.currentSrc === url ||
      rawSrc === url ||
      resolveHttpUrl(rawSrc, baseUri) === url
    ) {
      return video;
    }
    for (const source of video.querySelectorAll('source')) {
      const sourceRaw = source.getAttribute('src');
      if (sourceRaw === url || resolveHttpUrl(sourceRaw, baseUri) === url) {
        return video;
      }
    }
  }
  return undefined;
}

/**
 * Scrolls to and briefly highlights the matching `<video>` element (or the
 * largest `<video>` on the page when `url` is omitted or uses MSE `blob:`).
 */
export function focusPageVideo(doc: Document, url?: string): boolean {
  const videos = Array.from(doc.querySelectorAll('video'));
  if (videos.length === 0) {
    return false;
  }

  const baseUri = getDocBaseUri(doc);
  let target = url ? findMatchingVideo(videos, url, baseUri) : undefined;
  if (!target) {
    target = videos[0];
    let bestArea = -1;
    for (const video of videos) {
      const rect = video.getBoundingClientRect?.();
      const rectArea = rect && rect.width > 0 && rect.height > 0 ? rect.width * rect.height : 0;
      const mediaArea =
        video.videoWidth > 0 && video.videoHeight > 0
          ? video.videoWidth * video.videoHeight
          : 0;
      const area = rectArea || mediaArea;
      if (area > bestArea) {
        bestArea = area;
        target = video;
      }
    }
  }

  target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });

  const existingHighlight = activeFocusHighlights.get(target);
  const previousOutline = existingHighlight ? existingHighlight.previousOutline : target.style.outline;
  if (existingHighlight) {
    clearTimeout(existingHighlight.timer);
  }
  target.style.outline = FOCUS_HIGHLIGHT_OUTLINE;
  const timer = setTimeout(() => {
    target.style.outline = previousOutline;
    activeFocusHighlights.delete(target);
  }, FOCUS_HIGHLIGHT_DURATION_MS);
  activeFocusHighlights.set(target, { timer, previousOutline });

  return true;
}

export interface MediaDetectorOptions {
  doc?: Document;
  win?: Window;
  debounceMs?: number;
  sendMessage?: (message: RuntimeMessage) => Promise<unknown>;
}

export interface MediaDetectorHandle {
  rescan: () => void;
  disconnect: () => void;
}

/**
 * Starts lightweight, debounced DOM media and title detection for the active document.
 */
export function startMediaDetector(
  options: MediaDetectorOptions = {},
): MediaDetectorHandle {
  const doc = options.doc ?? document;
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const sendMessage =
    options.sendMessage ??
    ((message: RuntimeMessage) =>
      chrome.runtime.sendMessage(message).catch(() => undefined));

  const reportedUrls = new Set<string>();
  const reportedEntryPreviews = new Map<string, string>();
  let lastPagePreviewKey = '';
  let lastReportedTitle: string | null = null;
  let lastYoutubeKey = '';
  let reportedYouTubePosterUrl = '';
  let currentPageUrl = getNormalizedPageUrl(doc);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  function checkUrlChangeAndReset(): boolean {
    const nextPageUrl = getNormalizedPageUrl(doc);
    if (nextPageUrl && nextPageUrl !== currentPageUrl) {
      currentPageUrl = nextPageUrl;
      reportedUrls.clear();
      reportedEntryPreviews.clear();
      lastPagePreviewKey = '';
      lastReportedTitle = null;
      lastYoutubeKey = '';
      reportedYouTubePosterUrl = '';
      return true;
    }
    return false;
  }

  function scanAndReport(): void {
    checkUrlChangeAndReset();

    const snapshot = collectPageMediaSnapshot(doc);
    let effectiveSnapshotPreview = snapshot.pagePreview;
    if (
      reportedYouTubePosterUrl &&
      effectiveSnapshotPreview &&
      !effectiveSnapshotPreview.thumbnailDataUrl &&
      (!effectiveSnapshotPreview.posterUrl ||
        /^https:\/\/i\.ytimg\.com\/vi\/[^/]+\/hqdefault\.jpg$/i.test(
          effectiveSnapshotPreview.posterUrl,
        ))
    ) {
      effectiveSnapshotPreview = {
        ...effectiveSnapshotPreview,
        posterUrl: reportedYouTubePosterUrl,
      };
    } else if (reportedYouTubePosterUrl && !effectiveSnapshotPreview) {
      effectiveSnapshotPreview = { posterUrl: reportedYouTubePosterUrl };
    }

    const newEntries = snapshot.entries.filter((entry) => !reportedUrls.has(entry.url));

    if (newEntries.length > 0) {
      for (const entry of newEntries) {
        reportedUrls.add(entry.url);
        reportedEntryPreviews.set(entry.url, previewKey(entry));
      }
      if (effectiveSnapshotPreview) {
        lastPagePreviewKey = previewKey(effectiveSnapshotPreview);
      }
      lastReportedTitle = snapshot.title;
      void sendMessage({
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: newEntries.map((entry) => entry.url),
        entries: newEntries,
        ...(effectiveSnapshotPreview ? { pagePreview: effectiveSnapshotPreview } : {}),
        title: snapshot.title,
      });
    }

    if (snapshot.title !== lastReportedTitle) {
      lastReportedTitle = snapshot.title;
      void sendMessage({
        type: 'PAGE_TITLE_UPDATED',
        target: 'background',
        title: snapshot.title,
      });
    }

    const changedEntries: PageMediaEntry[] = [];
    for (const entry of snapshot.entries) {
      const nextEntryKey = previewKey(entry);
      const hasPreview = Boolean(
        entry.thumbnailDataUrl ||
          entry.posterUrl ||
          entry.durationSeconds !== undefined,
      );
      if (hasPreview && nextEntryKey !== reportedEntryPreviews.get(entry.url)) {
        changedEntries.push(entry);
      }
    }

    const nextPagePreviewKey = previewKey(effectiveSnapshotPreview);
    const pagePreviewChanged =
      Boolean(effectiveSnapshotPreview) && nextPagePreviewKey !== lastPagePreviewKey;

    if (pagePreviewChanged || changedEntries.length > 0) {
      if (effectiveSnapshotPreview) {
        lastPagePreviewKey = nextPagePreviewKey;
      }
      for (const entry of changedEntries) {
        reportedEntryPreviews.set(entry.url, previewKey(entry));
      }
      const effectivePagePreview: VideoPreviewMedia =
        effectiveSnapshotPreview ?? {
          ...(changedEntries[0]?.thumbnailDataUrl
            ? { thumbnailDataUrl: changedEntries[0].thumbnailDataUrl }
            : {}),
          ...(changedEntries[0]?.posterUrl
            ? { posterUrl: changedEntries[0].posterUrl }
            : {}),
          ...(changedEntries[0]?.durationSeconds !== undefined
            ? { durationSeconds: changedEntries[0].durationSeconds }
            : {}),
        };
      void sendMessage({
        type: 'PAGE_PREVIEW_UPDATED',
        target: 'background',
        pagePreview: effectivePagePreview,
        ...(changedEntries.length > 0 ? { entries: changedEntries } : {}),
      });
    }
  }

  function scheduleScan(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      scanAndReport();
    }, debounceMs);
  }

  scanAndReport();

  let observer: MutationObserver | null = null;
  const rootNode = doc.documentElement ?? doc.body;
  if (typeof MutationObserver !== 'undefined' && rootNode) {
    observer = new MutationObserver(() => {
      scheduleScan();
    });
    observer.observe(rootNode, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster'],
    });
  }

  const onMediaEvent = () => {
    scheduleScan();
  };
  doc.addEventListener('loadstart', onMediaEvent, true);
  doc.addEventListener('loadeddata', onMediaEvent, true);
  doc.addEventListener('loadedmetadata', onMediaEvent, true);
  doc.addEventListener('durationchange', onMediaEvent, true);

  const onNavigate = () => {
    checkUrlChangeAndReset();
    scheduleScan();
  };
  doc.addEventListener('yt-navigate-finish', onNavigate);
  win?.addEventListener('yt-navigate-finish', onNavigate);
  win?.addEventListener('popstate', onNavigate);

  const onWindowMessage = (event: MessageEvent) => {
    if (!win || event.source !== win) {
      return;
    }
    const data = event.data as { source?: unknown; payload?: unknown } | null;
    if (!data || typeof data !== 'object' || data.source !== 'vde-yt-player') {
      return;
    }

    checkUrlChangeAndReset();

    const pageUrl = getNormalizedPageUrl(doc);
    if (!isYouTubeHost(pageUrl)) {
      return;
    }

    const parsed = parseYouTubePlayerResponse(data.payload);
    if (!parsed) {
      return;
    }

    const expectedVideoId = extractYouTubeVideoIdFromUrl(pageUrl);
    if (expectedVideoId && parsed.videoId !== expectedVideoId) {
      return;
    }

    const ytKey = `${parsed.videoId}\0${parsed.title}\0${parsed.durationSeconds ?? ''}\0${parsed.variants.length}\0${parsed.cipheredOnly ? 1 : 0}`;
    if (ytKey === lastYoutubeKey) {
      return;
    }
    lastYoutubeKey = ytKey;
    if (parsed.thumbnailUrl) {
      reportedYouTubePosterUrl = parsed.thumbnailUrl;
    }

    const ytPreview: VideoPreviewMedia | undefined =
      parsed.thumbnailUrl || parsed.durationSeconds !== undefined
        ? {
            ...(parsed.thumbnailUrl ? { posterUrl: parsed.thumbnailUrl } : {}),
            ...(parsed.durationSeconds !== undefined
              ? { durationSeconds: parsed.durationSeconds }
              : {}),
          }
        : undefined;
    if (ytPreview) {
      lastPagePreviewKey = previewKey(ytPreview);
    }

    void sendMessage({
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: [],
      ...(ytPreview ? { pagePreview: ytPreview } : {}),
      title: parsed.title || doc.title || '',
      youtubeData: parsed,
    });
  };
  win?.addEventListener('message', onWindowMessage);

  return {
    rescan: scanAndReport,
    disconnect: () => {
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      observer?.disconnect();
      observer = null;
      doc.removeEventListener('loadstart', onMediaEvent, true);
      doc.removeEventListener('loadeddata', onMediaEvent, true);
      doc.removeEventListener('loadedmetadata', onMediaEvent, true);
      doc.removeEventListener('durationchange', onMediaEvent, true);
      doc.removeEventListener('yt-navigate-finish', onNavigate);
      win?.removeEventListener('yt-navigate-finish', onNavigate);
      win?.removeEventListener('popstate', onNavigate);
      win?.removeEventListener('message', onWindowMessage);
    },
  };
}

/**
 * Handles synchronous `GET_PAGE_METADATA` and `CONTENT_FOCUS_VIDEO` queries
 * while ignoring messages targeted at other extension contexts.
 */
export function createDetectorMessageHandler(doc: Document = document) {
  return (
    message: unknown,
    _sender: unknown,
    sendResponse: (response?: unknown) => void,
  ): boolean => {
    if (!message || typeof message !== 'object') {
      return false;
    }
    const candidate = message as { type?: unknown; target?: unknown; url?: unknown };
    if (candidate.target !== undefined && candidate.target !== 'content') {
      return false;
    }
    if (candidate.type === 'GET_PAGE_METADATA') {
      sendResponse(collectPageMediaSnapshot(doc));
    } else if (candidate.type === 'CONTENT_FOCUS_VIDEO') {
      const focused = focusPageVideo(
        doc,
        typeof candidate.url === 'string' ? candidate.url : undefined,
      );
      sendResponse({ ok: true, focused });
    }
    return false;
  };
}

if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  typeof chrome.runtime?.sendMessage === 'function'
) {
  chrome.runtime.onMessage?.addListener(createDetectorMessageHandler(document));
  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        startMediaDetector({ doc: document });
      },
      { once: true },
    );
  } else {
    startMediaDetector({ doc: document });
  }
}
