import { parse as parseMpd, type ParsedManifest } from 'mpd-parser';
import type { ManifestInspectionResult, StreamVariant } from '../shared/types';

export interface DashTrackPlan {
  videoInitUrl?: string;
  videoSegmentUrls: string[];
  audioInitUrl?: string;
  audioSegmentUrls: string[];
  container: 'fmp4' | 'webm';
}

interface RawSegment {
  uri?: string;
  resolvedUri?: string;
  map?: {
    uri?: string;
    resolvedUri?: string;
  };
}

interface RawPlaylist {
  attributes?: Record<string, unknown>;
  resolvedUri?: string;
  endList?: boolean;
  contentProtection?: unknown;
  segments?: RawSegment[];
}

interface XmlRepMeta {
  id?: string;
  mimeType?: string;
  contentType?: string;
  codecs?: string;
  baseUrl: string;
}

interface TrackUrls {
  initUrl?: string;
  segmentUrls: string[];
  representativeUrl: string;
}

interface AudioTrackInfo {
  container: 'fmp4' | 'webm';
  bandwidth: number;
  isDefault: boolean;
  urls: TrackUrls;
}

interface EvaluatedVideoVariant {
  variant: StreamVariant;
  container: 'fmp4' | 'webm';
  videoUrls: TrackUrls;
  pairedAudio?: AudioTrackInfo;
}

interface DashAnalysis {
  isLive: boolean;
  isDrm: boolean;
  durationSeconds?: number;
  error?: string;
  entries: EvaluatedVideoVariant[];
}

const FMP4_EXTENSIONS = new Set(['m4s', 'mp4', 'cmf', 'm4f', 'm4a', 'm4v']);
const ISO_DURATION_RE =
  /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/i;
const AUDIO_CODEC_RE = /\b(?:mp4a|opus|ac-3|ec-3|vorbis|flac|alac|mp3)\b/i;
const VIDEO_CODEC_RE = /\b(?:avc1|avc3|hvc1|hev1|vp08|vp09|vp8|vp9|av01|mp4v|dvh1|dvhe)\b/i;

function parseIso8601Duration(raw?: string): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.endsWith('T') || trimmed.endsWith('t')) {
    return undefined;
  }
  const match = ISO_DURATION_RE.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const hasAnyPart = match.slice(1).some((part) => part !== undefined);
  if (!hasAnyPart) {
    return undefined;
  }
  const years = match[1] ? Number(match[1]) : 0;
  const months = match[2] ? Number(match[2]) : 0;
  if (years > 0 || months > 0) {
    return undefined;
  }
  const parsePart = (value?: string) => (value ? Number(value.replace(',', '.')) : 0);
  const weeks = parsePart(match[3]);
  const days = parsePart(match[4]);
  const hours = parsePart(match[5]);
  const minutes = parsePart(match[6]);
  const seconds = parsePart(match[7]);

  const total =
    weeks * 604800 + days * 86400 + hours * 3600 + minutes * 60 + seconds;
  if (!Number.isFinite(total) || total <= 0) {
    return undefined;
  }
  return Math.round(total * 1e6) / 1e6;
}

function detectDashHasAudio(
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

function localTagName(el: Element): string {
  const name = el.localName || el.tagName || '';
  const colonIdx = name.indexOf(':');
  return (colonIdx >= 0 ? name.slice(colonIdx + 1) : name).toLowerCase();
}

function getAttrCaseInsensitive(el: Element, attrName: string): string | undefined {
  const direct = el.getAttribute(attrName);
  if (direct !== null) {
    return direct;
  }
  const target = attrName.toLowerCase();
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    if (attr.name.toLowerCase() === target) {
      return attr.value;
    }
  }
  return undefined;
}

function findDirectChildren(parent: Element, tagNameLower: string): Element[] {
  const matches: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const node = parent.childNodes[i];
    if (node.nodeType === 1 && localTagName(node as Element) === tagNameLower) {
      matches.push(node as Element);
    }
  }
  return matches;
}

function resolveChainBaseUrl(currentBase: string, parent: Element): string {
  const baseEl = findDirectChildren(parent, 'baseurl')[0];
  const raw = baseEl?.textContent?.trim();
  if (!raw) {
    return currentBase;
  }
  try {
    return new URL(raw, currentBase).toString();
  } catch {
    return currentBase;
  }
}

function parseMpdXmlDoc(mpdXml: string): Document {
  if (!mpdXml.trim()) {
    throw new Error('DASH manifest is empty.');
  }
  const doc = new DOMParser().parseFromString(mpdXml, 'application/xml');
  const root = doc.documentElement;
  if (!root || localTagName(root) !== 'mpd') {
    throw new Error('Invalid DASH MPD XML: missing <MPD> root element.');
  }
  const parserErrors = doc.getElementsByTagName('parsererror');
  if (parserErrors.length > 0) {
    throw new Error('Invalid DASH MPD XML.');
  }
  return doc;
}

function extractXmlRepMetadata(doc: Document, baseUrl: string): Map<string, XmlRepMeta> {
  const byId = new Map<string, XmlRepMeta>();
  const mpdEl = doc.documentElement;
  const mpdBase = resolveChainBaseUrl(baseUrl, mpdEl);

  for (const periodEl of findDirectChildren(mpdEl, 'period')) {
    const periodBase = resolveChainBaseUrl(mpdBase, periodEl);

    for (const asEl of findDirectChildren(periodEl, 'adaptationset')) {
      const asBase = resolveChainBaseUrl(periodBase, asEl);
      const asMime = getAttrCaseInsensitive(asEl, 'mimeType')?.toLowerCase();
      const asContentType = getAttrCaseInsensitive(asEl, 'contentType')?.toLowerCase();
      const asCodecs = getAttrCaseInsensitive(asEl, 'codecs');

      for (const repEl of findDirectChildren(asEl, 'representation')) {
        const repBase = resolveChainBaseUrl(asBase, repEl);
        const id = getAttrCaseInsensitive(repEl, 'id');
        const mimeType =
          getAttrCaseInsensitive(repEl, 'mimeType')?.toLowerCase() ?? asMime;
        const contentType =
          getAttrCaseInsensitive(repEl, 'contentType')?.toLowerCase() ??
          asContentType;
        const codecs = getAttrCaseInsensitive(repEl, 'codecs') ?? asCodecs;

        if (id) {
          byId.set(id, { id, mimeType, contentType, codecs, baseUrl: repBase });
        }
      }
    }
  }

  return byId;
}

function hasXmlContentProtection(doc: Document): boolean {
  const allElements = doc.getElementsByTagName('*');
  for (let i = 0; i < allElements.length; i += 1) {
    if (localTagName(allElements[i]) === 'contentprotection') {
      return true;
    }
  }
  return false;
}

function getExtension(url: string): string | undefined {
  try {
    const pathname = new URL(url).pathname;
    const last = pathname.split('/').pop() ?? '';
    const dot = last.lastIndexOf('.');
    if (dot <= 0 || dot === last.length - 1) {
      return undefined;
    }
    return last.slice(dot + 1).toLowerCase();
  } catch {
    return undefined;
  }
}

function detectContainer(
  mimeType: string | undefined,
  codecs: string | undefined,
  urls: string[],
): 'fmp4' | 'webm' {
  if (mimeType?.includes('webm')) {
    return 'webm';
  }
  if (mimeType?.includes('mp4')) {
    return 'fmp4';
  }
  for (const url of urls) {
    const ext = getExtension(url);
    if (ext === 'webm') {
      return 'webm';
    }
    if (ext && FMP4_EXTENSIONS.has(ext)) {
      return 'fmp4';
    }
  }
  if (codecs && /\b(vp8|vp9|vp09|vorbis)\b/i.test(codecs)) {
    return 'webm';
  }
  return 'fmp4';
}

function extractTrackUrls(
  playlist: RawPlaylist,
  xmlMeta: XmlRepMeta | undefined,
  manifestBaseUrl: string,
): TrackUrls {
  const segments = playlist.segments ?? [];
  if (segments.length > 0) {
    const firstMap = segments[0]?.map;
    const initUrl =
      firstMap?.uri && firstMap.resolvedUri ? firstMap.resolvedUri : undefined;
    const segmentUrls = segments
      .map((seg) => seg.resolvedUri)
      .filter((uri): uri is string => Boolean(uri));
    const representativeUrl =
      initUrl ?? segmentUrls[0] ?? playlist.resolvedUri ?? manifestBaseUrl;
    return { initUrl, segmentUrls, representativeUrl };
  }

  const fallbackUrl =
    xmlMeta?.baseUrl && xmlMeta.baseUrl !== manifestBaseUrl
      ? xmlMeta.baseUrl
      : playlist.resolvedUri && playlist.resolvedUri !== manifestBaseUrl
        ? playlist.resolvedUri
        : undefined;

  if (fallbackUrl) {
    return {
      initUrl: undefined,
      segmentUrls: [fallbackUrl],
      representativeUrl: fallbackUrl,
    };
  }

  return {
    initUrl: undefined,
    segmentUrls: [],
    representativeUrl: manifestBaseUrl,
  };
}

function extractAudioTracks(
  parsed: ParsedManifest,
  xmlById: Map<string, XmlRepMeta>,
  manifestBaseUrl: string,
): { tracks: AudioTrackInfo[]; isLive: boolean; isDrm: boolean } {
  const tracks: AudioTrackInfo[] = [];
  let isLive = false;
  let isDrm = false;

  const mediaGroups = parsed.mediaGroups as
    | {
        AUDIO?: Record<
          string,
          Record<
            string,
            {
              default?: boolean;
              playlists?: RawPlaylist[];
            }
          >
        >;
      }
    | undefined;

  const audioGroupMap = mediaGroups?.AUDIO;
  if (!audioGroupMap) {
    return { tracks, isLive, isDrm };
  }

  for (const groupEntries of Object.values(audioGroupMap)) {
    for (const entry of Object.values(groupEntries)) {
      const isDefault = Boolean(entry.default);
      for (const playlist of entry.playlists ?? []) {
        if (playlist.endList === false) {
          isLive = true;
        }
        if (playlist.contentProtection) {
          isDrm = true;
        }

        const attrs = playlist.attributes ?? {};
        const repId = typeof attrs.NAME === 'string' ? attrs.NAME : undefined;
        const xmlMeta = repId ? xmlById.get(repId) : undefined;
        const codecs =
          typeof attrs.CODECS === 'string' ? attrs.CODECS : xmlMeta?.codecs;
        const bandwidth =
          typeof attrs.BANDWIDTH === 'number' && Number.isFinite(attrs.BANDWIDTH)
            ? attrs.BANDWIDTH
            : 0;
        const urls = extractTrackUrls(playlist, xmlMeta, manifestBaseUrl);
        const probeUrls = [
          ...(urls.initUrl ? [urls.initUrl] : []),
          ...urls.segmentUrls,
          ...(xmlMeta?.baseUrl ? [xmlMeta.baseUrl] : []),
        ];
        const container = detectContainer(xmlMeta?.mimeType, codecs, probeUrls);

        tracks.push({
          container,
          bandwidth,
          isDefault,
          urls,
        });
      }
    }
  }

  return { tracks, isLive, isDrm };
}

function selectBestAudioTrack(
  audioTracks: AudioTrackInfo[],
  container: 'fmp4' | 'webm',
): AudioTrackInfo | undefined {
  const compatible = audioTracks.filter(
    (track) => track.container === container && track.urls.segmentUrls.length > 0,
  );
  if (compatible.length === 0) {
    return undefined;
  }
  compatible.sort((a, b) => {
    if (a.isDefault !== b.isDefault) {
      return a.isDefault ? -1 : 1;
    }
    return b.bandwidth - a.bandwidth;
  });
  return compatible[0];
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

function analyzeDashManifest(mpdXml: string, baseUrl: string): DashAnalysis {
  const doc = parseMpdXmlDoc(mpdXml);
  const mpdType = getAttrCaseInsensitive(doc.documentElement, 'type')?.toLowerCase();
  const durationSeconds = parseIso8601Duration(
    getAttrCaseInsensitive(doc.documentElement, 'mediaPresentationDuration'),
  );
  let isLive = mpdType === 'dynamic';
  let isDrm = hasXmlContentProtection(doc);

  if (isDrm) {
    return {
      isLive,
      isDrm: true,
      error: 'DRM-protected DASH streams are not supported.',
      entries: [],
    };
  }

  if (isLive) {
    return {
      isLive: true,
      isDrm: false,
      error: 'Live DASH streams are not supported (VOD only).',
      entries: [],
    };
  }

  const parsed = parseMpd(mpdXml, { manifestUri: baseUrl });
  if ('suggestedPresentationDelay' in parsed) {
    isLive = true;
  }

  const xmlById = extractXmlRepMetadata(doc, baseUrl);
  const audioInfo = extractAudioTracks(parsed, xmlById, baseUrl);
  if (audioInfo.isLive) {
    isLive = true;
  }
  if (audioInfo.isDrm) {
    isDrm = true;
  }

  const videoPlaylists = (parsed.playlists ?? []) as RawPlaylist[];
  for (const playlist of videoPlaylists) {
    if (playlist.endList === false) {
      isLive = true;
    }
    if (playlist.contentProtection) {
      isDrm = true;
    }
  }

  if (isDrm) {
    return {
      isLive,
      isDrm: true,
      error: 'DRM-protected DASH streams are not supported.',
      entries: [],
    };
  }

  if (isLive) {
    return {
      isLive: true,
      isDrm: false,
      error: 'Live DASH streams are not supported (VOD only).',
      entries: [],
    };
  }

  const hasAnyAudio = audioInfo.tracks.length > 0;
  const usedIds = new Set<string>();
  const entries: EvaluatedVideoVariant[] = videoPlaylists.map((playlist, index) => {
    const attrs = playlist.attributes ?? {};
    const rawName = typeof attrs.NAME === 'string' ? attrs.NAME : undefined;
    let id = rawName || `dash-${index}`;
    if (usedIds.has(id)) {
      id = `${id}-${index}`;
    }
    usedIds.add(id);

    const xmlMeta = rawName ? xmlById.get(rawName) : undefined;
    const resolution = attrs.RESOLUTION as
      | { width?: number; height?: number }
      | undefined;
    const width =
      typeof resolution?.width === 'number' && Number.isFinite(resolution.width)
        ? resolution.width
        : undefined;
    const height =
      typeof resolution?.height === 'number' && Number.isFinite(resolution.height)
        ? resolution.height
        : undefined;
    const bandwidth =
      typeof attrs.BANDWIDTH === 'number' && Number.isFinite(attrs.BANDWIDTH)
        ? attrs.BANDWIDTH
        : undefined;
    const codecs =
      typeof attrs.CODECS === 'string' ? attrs.CODECS : xmlMeta?.codecs;

    const videoUrls = extractTrackUrls(playlist, xmlMeta, baseUrl);
    const probeUrls = [
      ...(videoUrls.initUrl ? [videoUrls.initUrl] : []),
      ...videoUrls.segmentUrls,
      ...(xmlMeta?.baseUrl ? [xmlMeta.baseUrl] : []),
    ];
    const container = detectContainer(xmlMeta?.mimeType, codecs, probeUrls);
    const compatibleAudio = selectBestAudioTrack(audioInfo.tracks, container);

    let supported = true;
    let unsupportedReason: string | undefined;

    if (videoUrls.segmentUrls.length === 0) {
      supported = false;
      unsupportedReason = 'DASH video representation contains no media segments.';
    } else if (container === 'webm') {
      if (hasAnyAudio) {
        supported = false;
        unsupportedReason =
          'Split WebM video and audio DASH tracks are not supported; MP4 remuxing requires fMP4 tracks.';
      }
    } else if (hasAnyAudio && !compatibleAudio) {
      supported = false;
      unsupportedReason =
        'No compatible fMP4 audio track found (only WebM audio available).';
    }

    const pairedAudio =
      container === 'fmp4' ? compatibleAudio : undefined;
    const audioUrl = pairedAudio?.urls.representativeUrl;

    const variant: StreamVariant = {
      id,
      label: formatVariantLabel(width, height, bandwidth, index),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(bandwidth !== undefined ? { bandwidth } : {}),
      ...(codecs ? { codecs } : {}),
      container,
      url: videoUrls.representativeUrl,
      ...(audioUrl ? { audioUrl } : {}),
      hasAudio: detectDashHasAudio(codecs, audioUrl),
      supported,
      ...(unsupportedReason ? { unsupportedReason } : {}),
    };

    return {
      variant,
      container,
      videoUrls,
      pairedAudio,
    };
  });

  entries.sort((a, b) => {
    if (a.variant.supported !== b.variant.supported) {
      return a.variant.supported ? -1 : 1;
    }
    if (a.container !== b.container) {
      return a.container === 'fmp4' ? -1 : 1;
    }
    const heightDiff = (b.variant.height ?? 0) - (a.variant.height ?? 0);
    if (heightDiff !== 0) {
      return heightDiff;
    }
    const bwDiff = (b.variant.bandwidth ?? 0) - (a.variant.bandwidth ?? 0);
    if (bwDiff !== 0) {
      return bwDiff;
    }
    return (b.variant.width ?? 0) - (a.variant.width ?? 0);
  });

  return {
    isLive: false,
    isDrm: false,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    entries,
  };
}

export function inspectDashManifest(
  mpdXml: string,
  baseUrl: string,
): ManifestInspectionResult {
  try {
    const analysis = analyzeDashManifest(mpdXml, baseUrl);
    if (analysis.error) {
      return {
        isLive: analysis.isLive,
        isDrm: analysis.isDrm,
        variants: [],
        error: analysis.error,
      };
    }

    const variants = analysis.entries.map((entry) => entry.variant);
    if (variants.length === 0) {
      return {
        isLive: false,
        isDrm: false,
        variants: [],
        error: 'DASH manifest contains no downloadable video representations.',
      };
    }

    return {
      isLive: false,
      isDrm: false,
      ...(analysis.durationSeconds !== undefined
        ? { durationSeconds: analysis.durationSeconds }
        : {}),
      hasAudio: variants.some((v) => v.hasAudio !== false),
      variants,
    };
  } catch (err) {
    return {
      isLive: false,
      isDrm: false,
      variants: [],
      error: err instanceof Error ? err.message : 'Failed to parse DASH manifest.',
    };
  }
}

export function buildDashTrackPlan(
  mpdXml: string,
  baseUrl: string,
  variantId: string,
): DashTrackPlan {
  const analysis = analyzeDashManifest(mpdXml, baseUrl);
  if (analysis.error) {
    throw new Error(analysis.error);
  }

  const chosen = analysis.entries.find((entry) => entry.variant.id === variantId);
  if (!chosen) {
    throw new Error(`DASH variant not found: ${variantId}`);
  }

  if (!chosen.variant.supported) {
    throw new Error(
      chosen.variant.unsupportedReason ??
        `DASH variant "${variantId}" is not supported.`,
    );
  }

  return {
    videoInitUrl: chosen.videoUrls.initUrl,
    videoSegmentUrls: chosen.videoUrls.segmentUrls,
    audioInitUrl: chosen.pairedAudio?.urls.initUrl,
    audioSegmentUrls: chosen.pairedAudio?.urls.segmentUrls ?? [],
    container: chosen.container,
  };
}
