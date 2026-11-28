import type { StreamVariant } from './types.js';

export interface RawYouTubeThumbnail {
  url?: string;
  width?: number;
  height?: number;
}

export interface RawYouTubeFormat {
  itag?: number;
  url?: string;
  signatureCipher?: string;
  cipher?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number;
  width?: number;
  height?: number;
  qualityLabel?: string;
  quality?: string;
  contentLength?: string | number;
  fps?: number;
  audioQuality?: string;
  audioChannels?: number;
}

export interface RawYouTubePlayerResponse {
  videoDetails?: {
    videoId?: string;
    title?: string;
    lengthSeconds?: string | number;
    isLiveContent?: boolean;
    thumbnail?: {
      thumbnails?: RawYouTubeThumbnail[];
    };
  };
  streamingData?: {
    formats?: RawYouTubeFormat[];
    adaptiveFormats?: RawYouTubeFormat[];
  };
}

export interface ParsedYouTubeData {
  videoId: string;
  title: string;
  durationSeconds?: number;
  thumbnailUrl?: string;
  variants: StreamVariant[];
  cipheredOnly: boolean;
}

function resolveHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parsePositiveDuration(raw: unknown): number | undefined {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return undefined;
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return undefined;
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  return Number.isFinite(num) && num > 0 ? Math.round(num) : undefined;
}

function parseMimeAndCodecs(rawMime: unknown): { baseMime: string; codecs?: string } {
  if (typeof rawMime !== 'string') {
    return { baseMime: '' };
  }
  const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  const codecsMatch = /codecs\s*=\s*"([^"]+)"|codecs\s*=\s*([^;\s]+)/i.exec(rawMime);
  const codecs = (codecsMatch?.[1] ?? codecsMatch?.[2])?.trim();
  return {
    baseMime,
    ...(codecs ? { codecs } : {}),
  };
}

function codecPreferenceScore(codecs?: string): number {
  if (!codecs) {
    return 0;
  }
  const lower = codecs.toLowerCase();
  if (lower.includes('avc1') || lower.includes('h264')) {
    return 3;
  }
  if (lower.includes('vp09') || lower.includes('vp9')) {
    return 2;
  }
  if (lower.includes('av01')) {
    return 1;
  }
  return 0;
}

function shortCodecTag(codecs?: string): string | undefined {
  if (!codecs) {
    return undefined;
  }
  const lower = codecs.toLowerCase();
  if (lower.includes('avc1')) {
    return 'H.264';
  }
  if (lower.includes('vp09') || lower.includes('vp9')) {
    return 'VP9';
  }
  if (lower.includes('av01')) {
    return 'AV1';
  }
  return undefined;
}

function pickBestThumbnail(rawThumbnails: unknown, videoId: string): string {
  let bestUrl: string | undefined;
  let bestScore = -1;

  if (Array.isArray(rawThumbnails)) {
    for (const entry of rawThumbnails) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const thumb = entry as RawYouTubeThumbnail;
      const validUrl = resolveHttpUrl(thumb.url);
      if (!validUrl) {
        continue;
      }
      const width = parsePositiveInt(thumb.width) ?? 0;
      const height = parsePositiveInt(thumb.height) ?? 0;
      const score = width > 0 && height > 0 ? width * height : width || height;
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = validUrl;
      }
    }
  }

  return bestUrl ?? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;
}

function makeUniqueVariantId(prefix: string, itag: unknown, index: number, usedIds: Set<string>): string {
  const itagNum = parsePositiveInt(itag);
  const base = itagNum !== undefined ? `${prefix}-${itagNum}` : `${prefix}-${index}`;
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function buildQualityLabel(fmt: RawYouTubeFormat, height?: number): string {
  if (typeof fmt.qualityLabel === 'string' && fmt.qualityLabel.trim()) {
    return fmt.qualityLabel.trim();
  }
  if (height !== undefined) {
    return `${height}p`;
  }
  if (typeof fmt.quality === 'string' && fmt.quality.trim()) {
    return fmt.quality.trim();
  }
  return 'Video';
}

/**
 * Parses a raw YouTube `playerResponse` payload into normalized metadata and
 * directly downloadable (or adaptive MP4+M4A) stream variants.
 */
export function parseYouTubePlayerResponse(raw: unknown): ParsedYouTubeData | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const response = raw as RawYouTubePlayerResponse;
  const videoDetails = response.videoDetails;
  if (!videoDetails || typeof videoDetails !== 'object') {
    return null;
  }

  const videoId =
    typeof videoDetails.videoId === 'string' ? videoDetails.videoId.trim() : '';
  if (!videoId) {
    return null;
  }

  const title =
    typeof videoDetails.title === 'string' ? videoDetails.title.trim() : '';
  const durationSeconds = parsePositiveDuration(videoDetails.lengthSeconds);
  const thumbnailUrl = pickBestThumbnail(videoDetails.thumbnail?.thumbnails, videoId);

  const streamingData =
    response.streamingData && typeof response.streamingData === 'object'
      ? response.streamingData
      : undefined;
  const rawMuxed = Array.isArray(streamingData?.formats) ? streamingData.formats : [];
  const rawAdaptive = Array.isArray(streamingData?.adaptiveFormats)
    ? streamingData.adaptiveFormats
    : [];
  const allRawFormats = [...rawMuxed, ...rawAdaptive];

  const hasAnyDirectUrl = allRawFormats.some(
    (fmt) => fmt && typeof fmt === 'object' && Boolean(resolveHttpUrl((fmt as RawYouTubeFormat).url)),
  );
  const cipheredOnly = allRawFormats.length > 0 && !hasAnyDirectUrl;

  let bestAudio:
    | {
        fmt: RawYouTubeFormat;
        url: string;
        bitrate: number;
        codecs?: string;
      }
    | undefined;

  for (const entry of rawAdaptive) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const fmt = entry as RawYouTubeFormat;
    const url = resolveHttpUrl(fmt.url);
    if (!url) {
      continue;
    }
    const { baseMime, codecs } = parseMimeAndCodecs(fmt.mimeType);
    if (baseMime !== 'audio/mp4') {
      continue;
    }
    if (codecs && !/mp4a/i.test(codecs)) {
      continue;
    }
    const bitrate = parsePositiveInt(fmt.bitrate) ?? parsePositiveInt(fmt.averageBitrate) ?? 0;
    if (!bestAudio || bitrate > bestAudio.bitrate) {
      bestAudio = { fmt, url, bitrate, codecs };
    }
  }

  const usedIds = new Set<string>();
  const rawVideoVariants: Array<{
    variant: StreamVariant;
    codecCountBucketHeight?: number;
  }> = [];

  rawMuxed.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const fmt = entry as RawYouTubeFormat;
    const url = resolveHttpUrl(fmt.url);
    if (!url) {
      return;
    }
    const { baseMime, codecs } = parseMimeAndCodecs(fmt.mimeType);
    if (baseMime !== 'video/mp4' && baseMime !== 'video/webm') {
      return;
    }
    const container: StreamVariant['container'] = baseMime === 'video/webm' ? 'webm' : 'fmp4';
    const width = parsePositiveInt(fmt.width);
    const height = parsePositiveInt(fmt.height);
    const bandwidth = parsePositiveInt(fmt.bitrate) ?? parsePositiveInt(fmt.averageBitrate);
    const qLabel = buildQualityLabel(fmt, height);
    const containerLabel = container === 'webm' ? 'WebM' : 'MP4';

    rawVideoVariants.push({
      variant: {
        id: makeUniqueVariantId('yt-muxed', fmt.itag, idx, usedIds),
        label: `${qLabel} ${containerLabel}`,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(bandwidth !== undefined ? { bandwidth } : {}),
        ...(codecs ? { codecs } : {}),
        container,
        url,
        hasAudio: true,
        supported: true,
      },
      codecCountBucketHeight: height,
    });
  });

  rawAdaptive.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const fmt = entry as RawYouTubeFormat;
    const url = resolveHttpUrl(fmt.url);
    if (!url) {
      return;
    }
    const { baseMime, codecs } = parseMimeAndCodecs(fmt.mimeType);
    if (baseMime !== 'video/mp4') {
      return;
    }
    const width = parsePositiveInt(fmt.width);
    const height = parsePositiveInt(fmt.height);
    const bandwidth = parsePositiveInt(fmt.bitrate) ?? parsePositiveInt(fmt.averageBitrate);
    const qLabel = buildQualityLabel(fmt, height);

    rawVideoVariants.push({
      variant: {
        id: makeUniqueVariantId('yt-adaptive', fmt.itag, idx, usedIds),
        label: `${qLabel} MP4`,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(bandwidth !== undefined ? { bandwidth } : {}),
        ...(codecs ? { codecs } : {}),
        container: 'fmp4',
        url,
        ...(bestAudio ? { audioUrl: bestAudio.url } : {}),
        hasAudio: Boolean(bestAudio),
        supported: true,
      },
      codecCountBucketHeight: height,
    });
  });

  const heightCodecs = new Map<number, Set<string>>();
  for (const item of rawVideoVariants) {
    if (item.codecCountBucketHeight === undefined) {
      continue;
    }
    const tag = shortCodecTag(item.variant.codecs);
    if (!tag) {
      continue;
    }
    let set = heightCodecs.get(item.codecCountBucketHeight);
    if (!set) {
      set = new Set<string>();
      heightCodecs.set(item.codecCountBucketHeight, set);
    }
    set.add(tag);
  }

  for (const item of rawVideoVariants) {
    if (item.codecCountBucketHeight === undefined) {
      continue;
    }
    const tags = heightCodecs.get(item.codecCountBucketHeight);
    const tag = shortCodecTag(item.variant.codecs);
    if (tags && tags.size > 1 && tag) {
      item.variant.label = `${item.variant.label} (${tag})`;
    }
  }

  rawVideoVariants.sort((a, b) => {
    const heightDiff = (b.variant.height ?? 0) - (a.variant.height ?? 0);
    if (heightDiff !== 0) {
      return heightDiff;
    }
    const codecDiff =
      codecPreferenceScore(b.variant.codecs) - codecPreferenceScore(a.variant.codecs);
    if (codecDiff !== 0) {
      return codecDiff;
    }
    const bwDiff = (b.variant.bandwidth ?? 0) - (a.variant.bandwidth ?? 0);
    if (bwDiff !== 0) {
      return bwDiff;
    }
    return (a.variant.audioUrl ? 1 : 0) - (b.variant.audioUrl ? 1 : 0);
  });

  const variants: StreamVariant[] = rawVideoVariants.map((item) => item.variant);

  if (bestAudio) {
    const kbps = bestAudio.bitrate > 0 ? Math.round(bestAudio.bitrate / 1000) : 0;
    variants.push({
      id: makeUniqueVariantId('yt-audio', bestAudio.fmt.itag, 0, usedIds),
      label: kbps > 0 ? `Audio only (M4A · ${kbps} kbps)` : 'Audio only (M4A)',
      ...(bestAudio.bitrate > 0 ? { bandwidth: bestAudio.bitrate } : {}),
      ...(bestAudio.codecs ? { codecs: bestAudio.codecs } : {}),
      container: 'fmp4',
      url: bestAudio.url,
      hasAudio: true,
      supported: true,
    });
  }

  return {
    videoId,
    title,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    thumbnailUrl,
    variants,
    cipheredOnly,
  };
}
