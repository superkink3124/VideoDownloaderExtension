import type { MediaKind } from './types';

export interface MediaCandidateInput {
  url: string;
  contentType?: string;
  contentLength?: number;
  contentRange?: string;
  statusCode?: number;
}

export interface MediaClassification {
  kind: MediaKind;
  extension: string;
  mimeType?: string;
  totalSizeBytes?: number;
}

const MIN_DIRECT_VIDEO_BYTES = 10240;

const HLS_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
]);

const DASH_MIME_TYPES = new Set(['application/dash+xml']);

const SEGMENT_EXTENSIONS = new Set(['ts', 'm4s', 'cmf']);

const REJECTED_MIME_TYPES = new Set([
  'video/mp2t',
  'text/html',
  'application/json',
  'application/javascript',
  'text/javascript',
  'text/css',
]);

const DIRECT_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv']);
const DIRECT_AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac']);

const MIME_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/x-matroska': 'mkv',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
};

const CONTENT_RANGE_TOTAL_RE = /^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i;
const CONTENT_RANGE_UNKNOWN_TOTAL_RE = /^bytes\s+(?:\d+-\d+|\*)\/\*$/i;

function normalizeMimeType(contentType?: string): string | undefined {
  if (!contentType) {
    return undefined;
  }
  const base = contentType.split(';')[0]?.trim().toLowerCase();
  return base || undefined;
}

function extractUrlExtension(pathname: string): string | undefined {
  const lastSegment = pathname.split('/').pop() ?? '';
  const dotIndex = lastSegment.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
    return undefined;
  }
  return lastSegment.slice(dotIndex + 1).toLowerCase();
}

function isRejectedMimeType(mimeType?: string): boolean {
  if (!mimeType) {
    return false;
  }
  return REJECTED_MIME_TYPES.has(mimeType) || mimeType.startsWith('image/');
}

function resolveDirectExtension(urlExt?: string, mimeType?: string): string {
  if (urlExt && (DIRECT_VIDEO_EXTENSIONS.has(urlExt) || DIRECT_AUDIO_EXTENSIONS.has(urlExt))) {
    return urlExt;
  }
  if (mimeType && MIME_TO_EXTENSION[mimeType]) {
    return MIME_TO_EXTENSION[mimeType];
  }
  if (mimeType?.startsWith('audio/')) {
    return 'mp3';
  }
  return 'mp4';
}

function resolveTotalSizeBytes(input: MediaCandidateInput): number | undefined {
  const rangeTotal = parseContentRangeTotal(input.contentRange);
  if (input.statusCode === 206) {
    return rangeTotal;
  }
  if (
    typeof input.contentLength === 'number' &&
    Number.isFinite(input.contentLength) &&
    input.contentLength >= 0
  ) {
    return input.contentLength;
  }
  return rangeTotal;
}

function passesDirectVideoSizeFilter(
  input: MediaCandidateInput,
  totalSizeBytes: number | undefined,
): boolean {
  if (input.statusCode === 206) {
    if (totalSizeBytes !== undefined) {
      return totalSizeBytes >= MIN_DIRECT_VIDEO_BYTES;
    }
    if (input.contentRange && CONTENT_RANGE_UNKNOWN_TOTAL_RE.test(input.contentRange.trim())) {
      return true;
    }
    if (typeof input.contentLength === 'number' && Number.isFinite(input.contentLength)) {
      return input.contentLength >= MIN_DIRECT_VIDEO_BYTES;
    }
    return true;
  }

  if (totalSizeBytes !== undefined) {
    return totalSizeBytes >= MIN_DIRECT_VIDEO_BYTES;
  }

  return true;
}

/**
 * Parses the total entity length from an HTTP Content-Range header (e.g. `bytes 0-1/20480`).
 * Returns undefined for unknown totals (`*`) or missing/malformed headers.
 */
export function parseContentRangeTotal(contentRange?: string): number | undefined {
  if (!contentRange) {
    return undefined;
  }
  const match = CONTENT_RANGE_TOTAL_RE.exec(contentRange.trim());
  if (!match) {
    return undefined;
  }
  const total = Number(match[1]);
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

/**
 * Strips `#hash` fragments from a media URL while preserving query parameters.
 */
export function normalizeMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const hashIndex = trimmed.indexOf('#');
    return hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  }
}

/**
 * Classifies a detected network or DOM media candidate into `direct`, `hls`, or `dash`,
 * or returns `null` if it is a segment chunk, non-media response, unsupported scheme, or tiny probe.
 */
export function classifyMediaCandidate(input: MediaCandidateInput): MediaClassification | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return null;
  }

  const mimeType = normalizeMimeType(input.contentType);
  const urlExt = extractUrlExtension(parsedUrl.pathname);

  if (isRejectedMimeType(mimeType) || (urlExt && SEGMENT_EXTENSIONS.has(urlExt))) {
    return null;
  }

  const totalSizeBytes = resolveTotalSizeBytes(input);

  if (urlExt === 'm3u8' || (mimeType && HLS_MIME_TYPES.has(mimeType))) {
    return {
      kind: 'hls',
      extension: 'm3u8',
      mimeType,
      totalSizeBytes: undefined,
    };
  }

  if (urlExt === 'mpd' || (mimeType && DASH_MIME_TYPES.has(mimeType))) {
    return {
      kind: 'dash',
      extension: 'mpd',
      mimeType,
      totalSizeBytes: undefined,
    };
  }

  const isDirectVideoExt = Boolean(urlExt && DIRECT_VIDEO_EXTENSIONS.has(urlExt));
  const isDirectAudioExt = Boolean(urlExt && DIRECT_AUDIO_EXTENSIONS.has(urlExt));
  const isVideoMime = Boolean(mimeType?.startsWith('video/'));
  const isAudioMime = Boolean(mimeType?.startsWith('audio/'));

  if (!isDirectVideoExt && !isDirectAudioExt && !isVideoMime && !isAudioMime) {
    return null;
  }

  const isExplicitAudio = isDirectAudioExt || isAudioMime;
  if (!isExplicitAudio && !passesDirectVideoSizeFilter(input, totalSizeBytes)) {
    return null;
  }

  return {
    kind: 'direct',
    extension: resolveDirectExtension(urlExt, mimeType),
    mimeType,
    totalSizeBytes,
  };
}
