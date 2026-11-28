import { Parser, type Manifest, type Segment } from 'm3u8-parser';
import type { ManifestInspectionResult, StreamVariant } from '../shared/types';
import { buildSequenceIv, parseHexIv } from './aes128';

export interface HlsByteRange {
  offset: number;
  length: number;
}

export interface HlsSegment {
  url: string;
  initUrl?: string;
  byterange?: HlsByteRange;
  initByterange?: HlsByteRange;
  duration: number;
  key?: {
    method: 'AES-128';
    uri: string;
    iv: Uint8Array;
  };
}

export interface HlsMediaPlaylist {
  isLive: boolean;
  isDrm: boolean;
  drmMethod?: string;
  container: 'ts' | 'fmp4';
  durationSeconds?: number;
  segments: HlsSegment[];
}

interface AudioMediaEntry {
  groupId?: string;
  isDefault: boolean;
  autoselect: boolean;
  uri?: string;
}

const AUDIO_CODEC_RE = /\b(?:mp4a|opus|ac-3|ec-3|vorbis|flac|alac|mp3)\b/i;
const VIDEO_CODEC_RE = /\b(?:avc1|avc3|hvc1|hev1|vp08|vp09|vp8|vp9|av01|mp4v|dvh1|dvhe)\b/i;

const FMP4_EXTENSIONS = new Set(['m4s', 'mp4', 'cmf', 'm4f', 'm4a', 'm4v']);

const DRM_KEYFORMATS = [
  'com.apple.streamingkeydelivery',
  'com.microsoft.playready',
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
];

function resolveUrl(uri: string, baseUrl: string): string {
  return new URL(uri, baseUrl).toString();
}

function parseAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    const key = match[1].toUpperCase();
    let val = match[2].trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    attrs[key] = val;
  }
  return attrs;
}

function detectDrm(
  manifestText: string,
  manifest: Manifest,
): { isDrm: boolean; drmMethod?: string } {
  if (manifest.contentProtection) {
    if (manifest.contentProtection['com.apple.fps.1_0']) {
      return { isDrm: true, drmMethod: 'FairPlay' };
    }
    if (manifest.contentProtection['com.microsoft.playready']) {
      return { isDrm: true, drmMethod: 'PlayReady' };
    }
    if (manifest.contentProtection['com.widevine.alpha']) {
      return { isDrm: true, drmMethod: 'Widevine' };
    }
    if (Object.keys(manifest.contentProtection).length > 0) {
      return { isDrm: true, drmMethod: 'DRM' };
    }
  }

  for (const playlist of manifest.playlists ?? []) {
    if (
      playlist.contentProtection &&
      Object.keys(playlist.contentProtection).length > 0
    ) {
      return { isDrm: true, drmMethod: 'DRM' };
    }
  }

  for (const segment of manifest.segments ?? []) {
    const method = segment.key?.method?.toUpperCase();
    if (method && method !== 'AES-128' && method !== 'NONE') {
      return { isDrm: true, drmMethod: segment.key!.method };
    }
  }

  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const keyMatch = /^#EXT-X-(?:SESSION-)?KEY:(.*)$/i.exec(line);
    if (!keyMatch) {
      continue;
    }
    const attrs = parseAttributeList(keyMatch[1]);
    const method = attrs.METHOD?.toUpperCase();
    const keyFormat = attrs.KEYFORMAT?.toLowerCase();

    if (method && method !== 'NONE' && method !== 'AES-128') {
      return { isDrm: true, drmMethod: attrs.METHOD };
    }
    if (
      keyFormat &&
      keyFormat !== 'identity' &&
      DRM_KEYFORMATS.some((fmt) => keyFormat.includes(fmt))
    ) {
      return { isDrm: true, drmMethod: attrs.METHOD || attrs.KEYFORMAT };
    }
  }

  return { isDrm: false };
}

function ivWordsToBytes(ivWords: Uint32Array): Uint8Array {
  const hex = Array.from(ivWords, (word) =>
    (word >>> 0).toString(16).padStart(8, '0'),
  ).join('');
  return parseHexIv(hex);
}

function getExtension(uri: string, baseUrl: string): string | undefined {
  try {
    const pathname = new URL(uri, baseUrl).pathname;
    const lastSegment = pathname.split('/').pop() ?? '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
      return undefined;
    }
    return lastSegment.slice(dotIndex + 1).toLowerCase();
  } catch {
    return undefined;
  }
}

function detectContainer(
  segments: Segment[],
  baseUrl: string,
): 'ts' | 'fmp4' {
  for (const segment of segments) {
    if (segment.map?.uri) {
      return 'fmp4';
    }
    const ext = getExtension(segment.uri, baseUrl);
    if (ext && FMP4_EXTENSIONS.has(ext)) {
      return 'fmp4';
    }
  }
  return 'ts';
}

function parseWithM3u8Parser(manifestText: string, baseUrl: string): Manifest {
  const parser = new Parser({ uri: baseUrl });
  parser.push(manifestText);
  parser.end();
  return parser.manifest;
}

function normalizeByteRange(
  raw?: { offset?: number; length?: number },
): HlsByteRange | undefined {
  if (
    !raw ||
    typeof raw.length !== 'number' ||
    !Number.isFinite(raw.length) ||
    raw.length <= 0
  ) {
    return undefined;
  }
  const offset =
    typeof raw.offset === 'number' && Number.isFinite(raw.offset) && raw.offset >= 0
      ? raw.offset
      : 0;
  return { offset, length: raw.length };
}

function collectAudioMediaEntries(
  manifestText: string,
  manifest: Manifest,
): AudioMediaEntry[] {
  const entries: AudioMediaEntry[] = [];
  const seen = new Set<string>();

  const addEntry = (entry: AudioMediaEntry) => {
    const key = `${entry.groupId ?? ''}\0${entry.uri ?? ''}\0${entry.isDefault ? '1' : '0'}\0${entry.autoselect ? '1' : '0'}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push(entry);
  };

  const audioGroups = manifest.mediaGroups?.AUDIO;
  if (audioGroups) {
    for (const [groupId, group] of Object.entries(audioGroups)) {
      for (const item of Object.values(group)) {
        addEntry({
          groupId,
          isDefault: Boolean(item.default),
          autoselect: Boolean(item.default || item.autoselect),
          uri: item.uri,
        });
      }
    }
  }

  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^#EXT-X-MEDIA:(.*)$/i.exec(line);
    if (!match) {
      continue;
    }
    const attrs = parseAttributeList(match[1]);
    if (attrs.TYPE?.toUpperCase() !== 'AUDIO') {
      continue;
    }
    const groupId = attrs['GROUP-ID']?.trim() || undefined;
    const uri = attrs.URI?.trim() || undefined;
    const isDefault = /^yes$/i.test(attrs.DEFAULT ?? '');
    const autoselect = isDefault || /^yes$/i.test(attrs.AUTOSELECT ?? '');
    addEntry({
      groupId,
      isDefault,
      autoselect,
      uri,
    });
  }

  return entries;
}

function pickPreferredAudioEntry(entries: AudioMediaEntry[]): AudioMediaEntry | undefined {
  const withUri = entries.filter((item) => Boolean(item.uri));
  if (withUri.length === 0) {
    return undefined;
  }
  return (
    withUri.find((item) => item.isDefault) ??
    withUri.find((item) => item.autoselect) ??
    withUri[0]
  );
}

function resolvePairedAudioUrl(
  audioEntries: AudioMediaEntry[],
  audioGroupId: string | undefined,
  baseUrl: string,
): string | undefined {
  if (audioEntries.length === 0) {
    return undefined;
  }

  if (audioGroupId) {
    const groupEntries = audioEntries.filter((entry) => entry.groupId === audioGroupId);
    const chosen = pickPreferredAudioEntry(groupEntries);
    return chosen?.uri ? resolveUrl(chosen.uri, baseUrl) : undefined;
  }

  const chosen = pickPreferredAudioEntry(audioEntries);
  return chosen?.uri ? resolveUrl(chosen.uri, baseUrl) : undefined;
}

function detectHasAudio(
  codecs: string | undefined,
  audioUrl: string | undefined,
): boolean {
  if (audioUrl) {
    return true;
  }
  if (!codecs || !codecs.trim()) {
    return true;
  }
  if (AUDIO_CODEC_RE.test(codecs)) {
    return true;
  }
  if (VIDEO_CODEC_RE.test(codecs)) {
    return false;
  }
  return true;
}

function formatVariantLabel(
  width: number | undefined,
  height: number | undefined,
  bandwidth: number | undefined,
  index: number,
): string {
  if (height) {
    return `${height}p`;
  }
  if (width) {
    return `${width}w`;
  }
  if (bandwidth) {
    return `${Math.round(bandwidth / 1000)} kbps`;
  }
  return `Variant ${index + 1}`;
}

export function parseHlsMediaPlaylist(
  manifestText: string,
  baseUrl: string,
): HlsMediaPlaylist {
  const manifest = parseWithM3u8Parser(manifestText, baseUrl);
  const { isDrm, drmMethod } = detectDrm(manifestText, manifest);
  const isLive = !manifest.endList;
  const rawSegments = manifest.segments ?? [];
  const container = detectContainer(rawSegments, baseUrl);
  const mediaSequence = manifest.mediaSequence ?? 0;

  let totalDuration = 0;

  const segments: HlsSegment[] = rawSegments.map((segment, index) => {
    const duration =
      typeof segment.duration === 'number' &&
      Number.isFinite(segment.duration) &&
      segment.duration > 0
        ? segment.duration
        : 0;
    totalDuration += duration;

    const byterange = normalizeByteRange(segment.byterange);
    const initByterange = normalizeByteRange(segment.map?.byterange);

    const entry: HlsSegment = {
      url: resolveUrl(segment.uri, baseUrl),
      duration,
      ...(byterange ? { byterange } : {}),
    };

    if (segment.map?.uri) {
      entry.initUrl = resolveUrl(segment.map.uri, baseUrl);
      if (initByterange) {
        entry.initByterange = initByterange;
      }
    }

    const method = (segment.key?.method ?? '').toUpperCase();
    if (segment.key?.uri && method === 'AES-128') {
      const iv = segment.key.iv
        ? ivWordsToBytes(segment.key.iv)
        : buildSequenceIv(mediaSequence + index);
      entry.key = {
        method: 'AES-128',
        uri: resolveUrl(segment.key.uri, baseUrl),
        iv,
      };
    }

    return entry;
  });

  const roundedDuration = Math.round(totalDuration * 1e6) / 1e6;

  return {
    isLive,
    isDrm,
    ...(drmMethod ? { drmMethod } : {}),
    container,
    ...(roundedDuration > 0 ? { durationSeconds: roundedDuration } : {}),
    segments,
  };
}

export function inspectHlsManifest(
  manifestText: string,
  baseUrl: string,
): ManifestInspectionResult {
  const manifest = parseWithM3u8Parser(manifestText, baseUrl);
  const isMaster = Boolean(manifest.playlists && manifest.playlists.length > 0);
  const isLive = !isMaster && !manifest.endList;
  const { isDrm, drmMethod } = detectDrm(manifestText, manifest);

  if (isDrm) {
    return {
      isLive,
      isDrm: true,
      variants: [],
      error: `DRM-protected HLS streams (${drmMethod ?? 'encrypted'}) are not supported.`,
    };
  }

  if (isMaster) {
    const audioEntries = collectAudioMediaEntries(manifestText, manifest);

    const variants: StreamVariant[] = (manifest.playlists ?? [])
      .map((playlist, index): StreamVariant => {
        const attrs = playlist.attributes ?? {};
        const width = attrs.RESOLUTION?.width;
        const height = attrs.RESOLUTION?.height;
        const bandwidth =
          typeof attrs.BANDWIDTH === 'number' && Number.isFinite(attrs.BANDWIDTH)
            ? attrs.BANDWIDTH
            : undefined;
        const codecs = typeof attrs.CODECS === 'string' ? attrs.CODECS : undefined;
        const audioGroupId =
          typeof attrs.AUDIO === 'string' ? attrs.AUDIO : undefined;
        const alreadyMuxedAudio =
          !audioGroupId && Boolean(codecs && AUDIO_CODEC_RE.test(codecs));
        const audioUrl = alreadyMuxedAudio
          ? undefined
          : resolvePairedAudioUrl(audioEntries, audioGroupId, baseUrl);
        const hasAudio = detectHasAudio(codecs, audioUrl);

        return {
          id: `hls-${index}`,
          label: formatVariantLabel(width, height, bandwidth, index),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(bandwidth !== undefined ? { bandwidth } : {}),
          ...(codecs ? { codecs } : {}),
          container: 'unknown',
          url: resolveUrl(playlist.uri, baseUrl),
          ...(audioUrl ? { audioUrl } : {}),
          hasAudio,
          supported: true,
        };
      })
      .sort((a, b) => {
        const heightDiff = (b.height ?? 0) - (a.height ?? 0);
        if (heightDiff !== 0) {
          return heightDiff;
        }
        const bwDiff = (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
        if (bwDiff !== 0) {
          return bwDiff;
        }
        return (b.width ?? 0) - (a.width ?? 0);
      });

    return {
      isLive: false,
      isDrm: false,
      hasAudio:
        variants.length > 0 ? variants.some((v) => v.hasAudio !== false) : true,
      variants,
    };
  }

  const media = parseHlsMediaPlaylist(manifestText, baseUrl);
  if (media.isLive) {
    return {
      isLive: true,
      isDrm: false,
      variants: [],
      error: 'Live HLS streams are not supported (VOD only).',
    };
  }

  if (media.segments.length === 0) {
    return {
      isLive: false,
      isDrm: false,
      variants: [],
      error: 'HLS playlist contains no media segments.',
    };
  }

  return {
    isLive: false,
    isDrm: false,
    ...(media.durationSeconds !== undefined
      ? { durationSeconds: media.durationSeconds }
      : {}),
    hasAudio: true,
    variants: [
      {
        id: 'default',
        label: 'Default',
        container: media.container,
        url: baseUrl,
        hasAudio: true,
        supported: true,
      },
    ],
  };
}
