import { Parser, type Manifest, type Segment } from 'm3u8-parser';
import type { ManifestInspectionResult, StreamVariant } from '../shared/types';
import { buildSequenceIv, parseHexIv } from './aes128';

export interface HlsSegment {
  url: string;
  initUrl?: string;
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
  segments: HlsSegment[];
}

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

function pickAudioFromGroup(
  group: Record<
    string,
    {
      default: boolean;
      autoselect: boolean;
      uri?: string;
    }
  >,
): string | undefined {
  const entries = Object.values(group).filter((item) => Boolean(item.uri));
  if (entries.length === 0) {
    return undefined;
  }
  const preferred =
    entries.find((item) => item.default) ??
    entries.find((item) => item.autoselect) ??
    entries[0];
  return preferred?.uri;
}

function resolvePairedAudioUrl(
  manifest: Manifest,
  audioGroupId: string | undefined,
  baseUrl: string,
): string | undefined {
  const audioGroups = manifest.mediaGroups?.AUDIO;
  if (!audioGroups) {
    return undefined;
  }

  if (audioGroupId && audioGroups[audioGroupId]) {
    const uri = pickAudioFromGroup(audioGroups[audioGroupId]);
    return uri ? resolveUrl(uri, baseUrl) : undefined;
  }

  if (!audioGroupId) {
    for (const group of Object.values(audioGroups)) {
      const defaultEntry = Object.values(group).find(
        (item) => item.default && Boolean(item.uri),
      );
      if (defaultEntry?.uri) {
        return resolveUrl(defaultEntry.uri, baseUrl);
      }
    }
  }

  return undefined;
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

  const segments: HlsSegment[] = rawSegments.map((segment, index) => {
    const entry: HlsSegment = {
      url: resolveUrl(segment.uri, baseUrl),
      duration: segment.duration ?? 0,
    };

    if (segment.map?.uri) {
      entry.initUrl = resolveUrl(segment.map.uri, baseUrl);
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

  return {
    isLive,
    isDrm,
    ...(drmMethod ? { drmMethod } : {}),
    container,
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
        const audioUrl = resolvePairedAudioUrl(manifest, audioGroupId, baseUrl);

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
    variants: [
      {
        id: 'default',
        label: 'Default',
        container: media.container,
        url: baseUrl,
        supported: true,
      },
    ],
  };
}
