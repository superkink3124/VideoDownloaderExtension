import type {
  RawYouTubeFormat,
  RawYouTubePlayerResponse,
  RawYouTubeThumbnail,
} from '../shared/youtubeFormats.js';

const DEFAULT_RETRY_DELAYS_MS = [150, 400, 1000, 2000];
const YT_PATH_VIDEO_RE = /^\/(?:shorts|embed|live)\/([^/?#]+)/;

export interface YouTubeMainBridgeOptions {
  doc?: Document;
  win?: Window;
  retryDelaysMs?: number[];
}

export interface YouTubeMainBridgeHandle {
  publishNow: () => boolean;
  disconnect: () => void;
}

/**
 * Extracts the expected YouTube video ID from a `/watch?v=`, `/shorts/`, `/embed/`,
 * or `/live/` URL, or returns `null` on non-video pages.
 */
export function extractYouTubeVideoIdFromUrl(rawUrl: string): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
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

function sanitizeFormat(raw: unknown): RawYouTubeFormat | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const f = raw as Record<string, unknown>;
  const out: RawYouTubeFormat = {};
  if (typeof f.itag === 'number') out.itag = f.itag;
  if (typeof f.url === 'string') out.url = f.url;
  if (typeof f.signatureCipher === 'string') out.signatureCipher = f.signatureCipher;
  if (typeof f.cipher === 'string') out.cipher = f.cipher;
  if (typeof f.mimeType === 'string') out.mimeType = f.mimeType;
  if (typeof f.bitrate === 'number') out.bitrate = f.bitrate;
  if (typeof f.averageBitrate === 'number') out.averageBitrate = f.averageBitrate;
  if (typeof f.width === 'number') out.width = f.width;
  if (typeof f.height === 'number') out.height = f.height;
  if (typeof f.qualityLabel === 'string') out.qualityLabel = f.qualityLabel;
  if (typeof f.quality === 'string') out.quality = f.quality;
  if (typeof f.contentLength === 'string' || typeof f.contentLength === 'number') {
    out.contentLength = f.contentLength;
  }
  if (typeof f.fps === 'number') out.fps = f.fps;
  return out;
}

function sanitizeThumbnails(raw: unknown): RawYouTubeThumbnail[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: RawYouTubeThumbnail[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const thumb = item as Record<string, unknown>;
    if (typeof thumb.url !== 'string') {
      continue;
    }
    out.push({
      url: thumb.url,
      ...(typeof thumb.width === 'number' ? { width: thumb.width } : {}),
      ...(typeof thumb.height === 'number' ? { height: thumb.height } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePlayerResponse(raw: unknown): RawYouTubePlayerResponse | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const vdRaw = candidate.videoDetails;
  if (!vdRaw || typeof vdRaw !== 'object') {
    return null;
  }
  const vd = vdRaw as Record<string, unknown>;
  const videoId = typeof vd.videoId === 'string' ? vd.videoId.trim() : '';
  if (!videoId) {
    return null;
  }

  const thumbnails = sanitizeThumbnails(
    (vd.thumbnail as { thumbnails?: unknown } | undefined)?.thumbnails,
  );
  const sdRaw = candidate.streamingData as Record<string, unknown> | undefined;
  const formats = Array.isArray(sdRaw?.formats)
    ? sdRaw.formats.map(sanitizeFormat).filter((f): f is RawYouTubeFormat => f !== null)
    : undefined;
  const adaptiveFormats = Array.isArray(sdRaw?.adaptiveFormats)
    ? sdRaw.adaptiveFormats
        .map(sanitizeFormat)
        .filter((f): f is RawYouTubeFormat => f !== null)
    : undefined;

  return {
    videoDetails: {
      videoId,
      ...(typeof vd.title === 'string' ? { title: vd.title } : {}),
      ...(typeof vd.lengthSeconds === 'string' || typeof vd.lengthSeconds === 'number'
        ? { lengthSeconds: vd.lengthSeconds }
        : {}),
      ...(typeof vd.isLiveContent === 'boolean'
        ? { isLiveContent: vd.isLiveContent }
        : {}),
      ...(thumbnails ? { thumbnail: { thumbnails } } : {}),
    },
    ...(formats || adaptiveFormats
      ? {
          streamingData: {
            ...(formats ? { formats } : {}),
            ...(adaptiveFormats ? { adaptiveFormats } : {}),
          },
        }
      : {}),
  };
}

function hasStreamingEntries(res: RawYouTubePlayerResponse | null): boolean {
  if (!res?.streamingData) {
    return false;
  }
  const count =
    (res.streamingData.formats?.length ?? 0) +
    (res.streamingData.adaptiveFormats?.length ?? 0);
  return count > 0;
}

/**
 * Reads the active YouTube player response from `#movie_player.getPlayerResponse()`
 * (preferred on SPA transitions) or `window.ytInitialPlayerResponse`, enforcing
 * video ID alignment when on a watch/shorts URL.
 */
export function readMatchingPlayerResponse(
  doc: Document,
  win: Window,
): RawYouTubePlayerResponse | null {
  const currentUrl = win.location?.href ?? doc.location?.href ?? '';
  const expectedVideoId = extractYouTubeVideoIdFromUrl(currentUrl);
  let isShortsPath = false;
  try {
    isShortsPath = /^\/shorts(?:\/|$)/i.test(new URL(currentUrl).pathname);
  } catch {
    isShortsPath = false;
  }

  const playerIds = isShortsPath
    ? ['shorts-player', 'movie_player']
    : ['movie_player', 'shorts-player'];

  let moviePlayerResponse: RawYouTubePlayerResponse | null = null;
  for (const playerId of playerIds) {
    try {
      const playerEl = doc.getElementById(playerId) as
        | { getPlayerResponse?: () => unknown }
        | null;
      if (playerEl && typeof playerEl.getPlayerResponse === 'function') {
        const candidate = sanitizePlayerResponse(playerEl.getPlayerResponse());
        if (
          candidate &&
          (!expectedVideoId || candidate.videoDetails?.videoId === expectedVideoId)
        ) {
          if (hasStreamingEntries(candidate)) {
            return candidate;
          }
          if (!moviePlayerResponse) {
            moviePlayerResponse = candidate;
          }
        }
      }
    } catch {
      // Ignore page getter exceptions.
    }
  }

  try {
    const initialRaw = (win as unknown as { ytInitialPlayerResponse?: unknown })
      .ytInitialPlayerResponse;
    const initialCandidate = sanitizePlayerResponse(initialRaw);
    if (
      initialCandidate &&
      (!expectedVideoId || initialCandidate.videoDetails?.videoId === expectedVideoId)
    ) {
      if (hasStreamingEntries(initialCandidate) || !moviePlayerResponse) {
        return initialCandidate;
      }
    }
  } catch {
    // Ignore global getter exceptions.
  }

  return moviePlayerResponse;
}

function buildResponseSignature(res: RawYouTubePlayerResponse): string {
  const videoId = res.videoDetails?.videoId ?? '';
  const title = res.videoDetails?.title ?? '';
  const formats = res.streamingData?.formats ?? [];
  const adaptive = res.streamingData?.adaptiveFormats ?? [];
  const directCount = [...formats, ...adaptive].filter((f) => Boolean(f.url)).length;
  return `${videoId}\0${title}\0${formats.length}\0${adaptive.length}\0${directCount}`;
}

function normalizePageUrl(rawUrl: string): string {
  if (!rawUrl) {
    return '';
  }
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.href;
  } catch {
    const hashIndex = rawUrl.indexOf('#');
    return hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  }
}

/**
 * Starts the `world: "MAIN"` YouTube bridge that forwards matching player responses
 * to the isolated-world content detector via `window.postMessage`.
 */
export function startYouTubeMainBridge(
  options: YouTubeMainBridgeOptions = {},
): YouTubeMainBridgeHandle {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  let lastPostedUrl = '';
  let lastPostedSignature = '';
  let retryTimers: Array<ReturnType<typeof setTimeout>> = [];

  function clearRetryTimers(): void {
    for (const timer of retryTimers) {
      clearTimeout(timer);
    }
    retryTimers = [];
  }

  function publishNow(): boolean {
    const currentUrl = normalizePageUrl(
      win.location?.href ?? doc.location?.href ?? '',
    );
    if (currentUrl !== lastPostedUrl) {
      lastPostedUrl = currentUrl;
      lastPostedSignature = '';
    }

    const payload = readMatchingPlayerResponse(doc, win);
    if (!payload) {
      return false;
    }

    const signature = buildResponseSignature(payload);
    if (signature !== lastPostedSignature) {
      lastPostedSignature = signature;
      win.postMessage({ source: 'vde-yt-player', payload }, '*');
    }
    return hasStreamingEntries(payload);
  }

  function triggerWithRetries(): void {
    clearRetryTimers();
    if (publishNow()) {
      return;
    }
    for (const delay of retryDelays) {
      const timer = setTimeout(() => {
        if (publishNow()) {
          clearRetryTimers();
        }
      }, delay);
      retryTimers.push(timer);
    }
  }

  const onNavigate = () => {
    triggerWithRetries();
  };

  win.addEventListener('yt-navigate-finish', onNavigate);
  win.addEventListener('yt-page-data-updated', onNavigate);
  win.addEventListener('popstate', onNavigate);
  doc.addEventListener('yt-navigate-finish', onNavigate);
  doc.addEventListener('yt-page-data-updated', onNavigate);

  triggerWithRetries();

  return {
    publishNow,
    disconnect: () => {
      clearRetryTimers();
      win.removeEventListener('yt-navigate-finish', onNavigate);
      win.removeEventListener('yt-page-data-updated', onNavigate);
      win.removeEventListener('popstate', onNavigate);
      doc.removeEventListener('yt-navigate-finish', onNavigate);
      doc.removeEventListener('yt-page-data-updated', onNavigate);
    },
  };
}

if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  /(?:^|\.)youtube\.com$/i.test(window.location?.hostname ?? '')
) {
  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        startYouTubeMainBridge({ doc: document, win: window });
      },
      { once: true },
    );
  } else {
    startYouTubeMainBridge({ doc: document, win: window });
  }
}
