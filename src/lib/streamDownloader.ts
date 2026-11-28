import type {
  DownloadProgress,
  ManifestInspectionResult,
  StreamVariant,
} from '../shared/types';
import { sanitizeFilename } from '../shared/filename';
import { decryptAes128Segment } from './aes128';
import { buildDashTrackPlan, inspectDashManifest } from './dashParser';
import { fetchTextWithRetry, fetchBytesWithRetry, runFetchPool } from './fetchPool';
import {
  type HlsByteRange,
  type HlsMediaPlaylist,
  type HlsSegment,
  inspectHlsManifest,
  parseHlsMediaPlaylist,
} from './hlsParser';
import {
  concatRawSegments,
  mergeFmp4TracksToMp4Chunks,
  remuxTsSegmentsToMp4Chunks,
} from './remuxer';

export interface InspectStreamInput {
  url: string;
  kind: 'hls' | 'dash';
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface DownloadAndAssembleStreamInput {
  jobId: string;
  url: string;
  kind: 'hls' | 'dash' | 'youtube';
  variantId?: string;
  variants?: StreamVariant[];
  title: string;
  referer?: string;
  origin?: string;
  ensureHeaderRules?: (urls: string[]) => Promise<void>;
  signal: AbortSignal;
  onProgress: (progress: Omit<DownloadProgress, 'itemId' | 'tabId'>) => void;
  fetchImpl?: typeof fetch;
}

export interface AssembledStreamResult {
  chunks: Uint8Array[];
  filename: string;
  mimeType: string;
}

const SEGMENT_CONCURRENCY = 4;
const MAX_DOWNLOAD_PERCENT = 85;
const REMUX_PERCENT = 90;

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function createProgressReporter(
  jobId: string,
  onProgress: (progress: Omit<DownloadProgress, 'itemId' | 'tabId'>) => void,
) {
  let lastPercent = 0;

  return {
    reportDownloading(completed: number, total: number, detail?: string): void {
      const raw =
        total > 0
          ? Math.floor((completed / total) * MAX_DOWNLOAD_PERCENT)
          : 0;
      const clamped = Math.max(0, Math.min(MAX_DOWNLOAD_PERCENT, raw));
      lastPercent = Math.max(lastPercent, clamped);
      onProgress({
        jobId,
        status: 'downloading',
        percent: lastPercent,
        ...(detail ? { detail } : {}),
      });
    },
    reportRemuxing(detail?: string): void {
      lastPercent = Math.max(lastPercent, REMUX_PERCENT);
      onProgress({
        jobId,
        status: 'remuxing',
        percent: lastPercent,
        ...(detail ? { detail } : {}),
      });
    },
  };
}

function getHostKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).host.toLowerCase();
  } catch {
    return rawUrl;
  }
}

function createHeaderRuleEnsurer(
  ensureHeaderRules?: (urls: string[]) => Promise<void>,
  signal?: AbortSignal,
) {
  const ensuredHosts = new Set<string>();
  const ensuredUrls = new Set<string>();

  return async (candidateUrls: Array<string | undefined>): Promise<void> => {
    throwIfAborted(signal);
    if (!ensureHeaderRules) {
      return;
    }

    const newUrls: string[] = [];
    const newHosts = new Set<string>();

    for (const url of candidateUrls) {
      if (!url || ensuredUrls.has(url)) {
        continue;
      }
      const host = getHostKey(url);
      if (!ensuredHosts.has(host)) {
        ensuredUrls.add(url);
        newUrls.push(url);
        newHosts.add(host);
      }
    }

    if (newUrls.length === 0) {
      return;
    }

    for (const host of newHosts) {
      ensuredHosts.add(host);
    }

    await ensureHeaderRules(newUrls);
    throwIfAborted(signal);
  };
}

function selectVariant(
  inspection: ManifestInspectionResult,
  variantId?: string,
): StreamVariant {
  if (inspection.isDrm) {
    throw new Error(
      inspection.error ?? 'DRM-protected streams are not supported.',
    );
  }
  if (inspection.isLive) {
    throw new Error(
      inspection.error ?? 'Live streams are not supported (VOD only).',
    );
  }

  if (variantId !== undefined) {
    const chosen = inspection.variants.find((v) => v.id === variantId);
    if (!chosen) {
      throw new Error(`Stream variant not found: ${variantId}`);
    }
    if (!chosen.supported) {
      throw new Error(
        chosen.unsupportedReason ??
          `Stream variant "${variantId}" is not supported.`,
      );
    }
    return chosen;
  }

  const firstSupported = inspection.variants.find((v) => v.supported);
  if (!firstSupported) {
    throw new Error(
      inspection.variants[0]?.unsupportedReason ??
        inspection.error ??
        'No downloadable stream variants found.',
    );
  }
  return firstSupported;
}

function validateHlsMediaPlaylist(
  playlist: HlsMediaPlaylist,
  label: string,
): void {
  if (playlist.isDrm) {
    throw new Error(
      `DRM-protected HLS streams (${playlist.drmMethod ?? 'encrypted'}) are not supported.`,
    );
  }
  if (playlist.isLive) {
    throw new Error('Live HLS streams are not supported (VOD only).');
  }
  if (playlist.segments.length === 0) {
    throw new Error(`HLS ${label} playlist contains no media segments.`);
  }
}

function getInitCacheKey(initUrl: string, range?: HlsByteRange): string {
  return `${initUrl}#${range?.offset ?? ''}:${range?.length ?? ''}`;
}

function getSegmentInitKey(seg?: HlsSegment): string | undefined {
  if (!seg?.initUrl) {
    return undefined;
  }
  return getInitCacheKey(seg.initUrl, seg.initByterange);
}

function buildHlsFmp4TrackInput(
  playlist: HlsMediaPlaylist,
  segments: Uint8Array[],
  initMap: Map<string, Uint8Array>,
): { init?: Uint8Array; segments: Uint8Array[] } {
  const firstInitKey = playlist.segments.map((seg) => getSegmentInitKey(seg)).find(Boolean);
  const init = firstInitKey ? initMap.get(firstInitKey) : undefined;
  let lastInitKey = firstInitKey;

  const preparedSegments = segments.map((segBytes, idx) => {
    const segInitKey = getSegmentInitKey(playlist.segments[idx]);
    if (segInitKey && segInitKey !== lastInitKey) {
      lastInitKey = segInitKey;
      const newInit = initMap.get(segInitKey);
      if (newInit) {
        return concatRawSegments([newInit, segBytes]);
      }
    }
    return segBytes;
  });

  return { init, segments: preparedSegments };
}

function toFmp4TrackFromHls(
  playlist: HlsMediaPlaylist,
  segments: Uint8Array[],
  initMap: Map<string, Uint8Array>,
): { init?: Uint8Array; segments: Uint8Array[] } {
  if (playlist.container === 'fmp4') {
    return buildHlsFmp4TrackInput(playlist, segments, initMap);
  }
  return {
    segments: remuxTsSegmentsToMp4Chunks(segments),
  };
}

async function downloadHlsStream(
  input: DownloadAndAssembleStreamInput,
  masterOrMediaText: string,
  ensureRules: (urls: Array<string | undefined>) => Promise<void>,
  progress: ReturnType<typeof createProgressReporter>,
): Promise<AssembledStreamResult> {
  const { signal, fetchImpl } = input;
  const inspection = inspectHlsManifest(masterOrMediaText, input.url);
  const variant = selectVariant(inspection, input.variantId);

  let videoPlaylistText: string;
  let audioPlaylistText: string | undefined;

  if (variant.url === input.url && !variant.audioUrl) {
    videoPlaylistText = masterOrMediaText;
  } else {
    await ensureRules([variant.url, variant.audioUrl]);
    const [vText, aText] = await Promise.all([
      fetchTextWithRetry(variant.url, { signal, fetchImpl }),
      variant.audioUrl
        ? fetchTextWithRetry(variant.audioUrl, { signal, fetchImpl })
        : Promise.resolve(undefined),
    ]);
    videoPlaylistText = vText;
    audioPlaylistText = aText;
  }

  const videoPlaylist = parseHlsMediaPlaylist(videoPlaylistText, variant.url);
  validateHlsMediaPlaylist(videoPlaylist, 'video');

  const audioPlaylist =
    audioPlaylistText !== undefined && variant.audioUrl
      ? parseHlsMediaPlaylist(audioPlaylistText, variant.audioUrl)
      : undefined;
  if (audioPlaylist) {
    validateHlsMediaPlaylist(audioPlaylist, 'audio');
  }

  const allSegments = [
    ...videoPlaylist.segments,
    ...(audioPlaylist?.segments ?? []),
  ];

  const uniqueKeyUris = Array.from(
    new Set(
      allSegments
        .map((seg) => seg.key?.uri)
        .filter((uri): uri is string => Boolean(uri)),
    ),
  );
  const uniqueInitRequests = new Map<
    string,
    { key: string; uri: string; range?: HlsByteRange }
  >();
  for (const seg of allSegments) {
    if (!seg.initUrl) {
      continue;
    }
    const cacheKey = getInitCacheKey(seg.initUrl, seg.initByterange);
    if (!uniqueInitRequests.has(cacheKey)) {
      uniqueInitRequests.set(cacheKey, {
        key: cacheKey,
        uri: seg.initUrl,
        ...(seg.initByterange ? { range: seg.initByterange } : {}),
      });
    }
  }

  await ensureRules([
    ...uniqueKeyUris,
    ...Array.from(uniqueInitRequests.values(), (req) => req.uri),
    ...allSegments.map((seg) => seg.url),
  ]);

  const totalUnits =
    uniqueKeyUris.length + uniqueInitRequests.size + allSegments.length;
  let completedUnits = 0;

  progress.reportDownloading(0, totalUnits, 'Starting HLS download...');

  const keyCache = new Map<string, Uint8Array>();
  const initCache = new Map<string, Uint8Array>();

  const auxiliaryRequests: Array<{
    cacheKey: string;
    uri: string;
    range?: HlsByteRange;
    target: Map<string, Uint8Array>;
  }> = [
    ...uniqueKeyUris.map((uri) => ({ cacheKey: uri, uri, target: keyCache })),
    ...Array.from(uniqueInitRequests.values(), (req) => ({
      cacheKey: req.key,
      uri: req.uri,
      ...(req.range ? { range: req.range } : {}),
      target: initCache,
    })),
  ];

  await runFetchPool(
    auxiliaryRequests,
    async (req) => {
      const bytes = await fetchBytesWithRetry(req.uri, {
        signal,
        fetchImpl,
        ...(req.range ? { range: req.range } : {}),
      });
      req.target.set(req.cacheKey, bytes);
      completedUnits += 1;
      progress.reportDownloading(completedUnits, totalUnits);
    },
    { concurrency: SEGMENT_CONCURRENCY, signal },
  );

  const videoBytes = new Array<Uint8Array>(videoPlaylist.segments.length);
  const audioBytes = new Array<Uint8Array>(audioPlaylist?.segments.length ?? 0);

  const segmentTasks = [
    ...videoPlaylist.segments.map((seg, index) => ({
      seg,
      assign: (bytes: Uint8Array) => {
        videoBytes[index] = bytes;
      },
    })),
    ...(audioPlaylist?.segments ?? []).map((seg, index) => ({
      seg,
      assign: (bytes: Uint8Array) => {
        audioBytes[index] = bytes;
      },
    })),
  ];

  await runFetchPool(
    segmentTasks,
    async (task) => {
      let bytes = await fetchBytesWithRetry(task.seg.url, {
        signal,
        fetchImpl,
        ...(task.seg.byterange ? { range: task.seg.byterange } : {}),
      });
      if (task.seg.key) {
        const keyBytes = keyCache.get(task.seg.key.uri);
        if (!keyBytes) {
          throw new Error(`Missing AES-128 key for ${task.seg.key.uri}`);
        }
        bytes = await decryptAes128Segment(bytes, keyBytes, task.seg.key.iv);
      }
      task.assign(bytes);
      completedUnits += 1;
      progress.reportDownloading(completedUnits, totalUnits);
    },
    { concurrency: SEGMENT_CONCURRENCY, signal },
  );

  throwIfAborted(signal);
  progress.reportRemuxing('Remuxing HLS stream to MP4...');

  let outputChunks: Uint8Array[];
  if (!audioPlaylist) {
    if (videoPlaylist.container === 'fmp4') {
      const vTrack = buildHlsFmp4TrackInput(videoPlaylist, videoBytes, initCache);
      outputChunks = mergeFmp4TracksToMp4Chunks({
        videoInit: vTrack.init,
        videoSegments: vTrack.segments,
        audioSegments: [],
      });
    } else {
      outputChunks = remuxTsSegmentsToMp4Chunks(videoBytes);
    }
  } else {
    const vTrack = toFmp4TrackFromHls(videoPlaylist, videoBytes, initCache);
    const aTrack = toFmp4TrackFromHls(audioPlaylist, audioBytes, initCache);
    outputChunks = mergeFmp4TracksToMp4Chunks({
      videoInit: vTrack.init,
      videoSegments: vTrack.segments,
      audioInit: aTrack.init,
      audioSegments: aTrack.segments,
    });
  }

  videoBytes.length = 0;
  audioBytes.length = 0;
  initCache.clear();

  return {
    chunks: outputChunks,
    filename: sanitizeFilename(input.title, 'mp4'),
    mimeType: 'video/mp4',
  };
}

async function downloadDashStream(
  input: DownloadAndAssembleStreamInput,
  mpdXml: string,
  ensureRules: (urls: Array<string | undefined>) => Promise<void>,
  progress: ReturnType<typeof createProgressReporter>,
): Promise<AssembledStreamResult> {
  const { signal, fetchImpl } = input;
  const inspection = inspectDashManifest(mpdXml, input.url);
  const variant = selectVariant(inspection, input.variantId);
  const plan = buildDashTrackPlan(mpdXml, input.url, variant.id);

  await ensureRules([
    plan.videoInitUrl,
    plan.audioInitUrl,
    ...plan.videoSegmentUrls,
    ...plan.audioSegmentUrls,
  ]);

  const uniqueInitUrls = Array.from(
    new Set(
      [plan.videoInitUrl, plan.audioInitUrl].filter((u): u is string =>
        Boolean(u),
      ),
    ),
  );

  const totalUnits =
    uniqueInitUrls.length +
    plan.videoSegmentUrls.length +
    plan.audioSegmentUrls.length;
  let completedUnits = 0;

  progress.reportDownloading(0, totalUnits, 'Starting DASH download...');

  const initMap = new Map<string, Uint8Array>();
  const videoSegments = new Array<Uint8Array>(plan.videoSegmentUrls.length);
  const audioSegments = new Array<Uint8Array>(plan.audioSegmentUrls.length);

  const fetchTasks: Array<() => Promise<void>> = [
    ...uniqueInitUrls.map((uri) => async () => {
      initMap.set(uri, await fetchBytesWithRetry(uri, { signal, fetchImpl }));
    }),
    ...plan.videoSegmentUrls.map((uri, idx) => async () => {
      videoSegments[idx] = await fetchBytesWithRetry(uri, { signal, fetchImpl });
    }),
    ...plan.audioSegmentUrls.map((uri, idx) => async () => {
      audioSegments[idx] = await fetchBytesWithRetry(uri, { signal, fetchImpl });
    }),
  ];

  await runFetchPool(
    fetchTasks,
    async (runTask) => {
      await runTask();
      completedUnits += 1;
      progress.reportDownloading(completedUnits, totalUnits);
    },
    { concurrency: SEGMENT_CONCURRENCY, signal },
  );

  throwIfAborted(signal);
  const videoInit = plan.videoInitUrl ? initMap.get(plan.videoInitUrl) : undefined;
  const audioInit = plan.audioInitUrl ? initMap.get(plan.audioInitUrl) : undefined;

  if (plan.container === 'webm') {
    progress.reportRemuxing('Assembling WebM stream...');
    const chunks = [
      ...(videoInit ? [videoInit] : []),
      ...videoSegments,
    ].filter((chunk) => chunk.byteLength > 0);
    return {
      chunks,
      filename: sanitizeFilename(input.title, 'webm'),
      mimeType: 'video/webm',
    };
  }

  progress.reportRemuxing('Merging DASH tracks to MP4...');
  const chunks = mergeFmp4TracksToMp4Chunks({
    videoInit,
    videoSegments,
    audioInit,
    audioSegments,
  });
  videoSegments.length = 0;
  audioSegments.length = 0;
  initMap.clear();

  return {
    chunks,
    filename: sanitizeFilename(input.title, 'mp4'),
    mimeType: 'video/mp4',
  };
}

function selectYoutubeVariant(
  variants: StreamVariant[] | undefined,
  variantId?: string,
): StreamVariant {
  if (!variants || variants.length === 0) {
    throw new Error('No downloadable YouTube stream variants found.');
  }

  if (variantId !== undefined) {
    const chosen = variants.find((v) => v.id === variantId);
    if (!chosen) {
      throw new Error(`Stream variant not found: ${variantId}`);
    }
    if (!chosen.supported) {
      throw new Error(
        chosen.unsupportedReason ?? `Stream variant "${variantId}" is not supported.`,
      );
    }
    return chosen;
  }

  const supported = variants.filter((v) => v.supported);
  if (supported.length === 0) {
    throw new Error(
      variants[0]?.unsupportedReason ?? 'No downloadable YouTube stream variants found.',
    );
  }

  const ranked = [...supported].sort((a, b) => {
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

  return ranked[0];
}

async function downloadYoutubeStream(
  input: DownloadAndAssembleStreamInput,
  ensureRules: (urls: Array<string | undefined>) => Promise<void>,
  progress: ReturnType<typeof createProgressReporter>,
): Promise<AssembledStreamResult> {
  const { signal, fetchImpl } = input;
  const variant = selectYoutubeVariant(input.variants, input.variantId);

  if (variant.audioUrl && variant.container === 'webm') {
    throw new Error(
      'Split WebM YouTube tracks are not supported; MP4 remuxing requires MP4 tracks.',
    );
  }

  await ensureRules([variant.url, variant.audioUrl]);

  const totalUnits = variant.audioUrl ? 2 : 1;
  let completedUnits = 0;

  progress.reportDownloading(0, totalUnits, 'Starting YouTube download...');

  let videoBytes: Uint8Array | undefined;
  let audioBytes: Uint8Array | undefined;

  const tasks: Array<() => Promise<void>> = [
    async () => {
      videoBytes = await fetchBytesWithRetry(variant.url, { signal, fetchImpl });
    },
  ];
  if (variant.audioUrl) {
    const audioUrl = variant.audioUrl;
    tasks.push(async () => {
      audioBytes = await fetchBytesWithRetry(audioUrl, { signal, fetchImpl });
    });
  }

  await runFetchPool(
    tasks,
    async (runTask) => {
      await runTask();
      completedUnits += 1;
      progress.reportDownloading(completedUnits, totalUnits);
    },
    { concurrency: 2, signal },
  );

  throwIfAborted(signal);

  if (!videoBytes || videoBytes.byteLength === 0) {
    throw new Error('Downloaded YouTube media stream is empty.');
  }

  if (variant.audioUrl) {
    if (!audioBytes || audioBytes.byteLength === 0) {
      throw new Error('Downloaded YouTube audio stream is empty.');
    }
    progress.reportRemuxing('Merging YouTube tracks to MP4...');
    const chunks = mergeFmp4TracksToMp4Chunks({
      videoSegments: [videoBytes],
      audioSegments: [audioBytes],
    });
    videoBytes = undefined;
    audioBytes = undefined;
    return {
      chunks,
      filename: sanitizeFilename(input.title, 'mp4'),
      mimeType: 'video/mp4',
    };
  }

  const isWebm = variant.container === 'webm';
  return {
    chunks: [videoBytes],
    filename: sanitizeFilename(input.title, isWebm ? 'webm' : 'mp4'),
    mimeType: isWebm ? 'video/webm' : 'video/mp4',
  };
}

/**
 * Fetches and inspects an HLS or DASH manifest on demand without storing
 * playlist state globally.
 */
export async function inspectStream(
  input: InspectStreamInput,
): Promise<ManifestInspectionResult> {
  const manifestText = await fetchTextWithRetry(input.url, {
    fetchImpl: input.fetchImpl,
    signal: input.signal,
  });

  if (input.kind === 'hls') {
    return inspectHlsManifest(manifestText, input.url);
  }
  return inspectDashManifest(manifestText, input.url);
}

/**
 * Downloads, optionally decrypts, and remuxes/merges an HLS, DASH, or YouTube stream
 * into an MP4 (or single-track WebM) buffer.
 */
export async function downloadAndAssembleStream(
  input: DownloadAndAssembleStreamInput,
): Promise<AssembledStreamResult> {
  const { signal, fetchImpl } = input;
  throwIfAborted(signal);

  const ensureRules = createHeaderRuleEnsurer(input.ensureHeaderRules, signal);
  const progress = createProgressReporter(input.jobId, input.onProgress);

  if (input.kind === 'youtube') {
    return downloadYoutubeStream(input, ensureRules, progress);
  }

  const manifestText = await fetchTextWithRetry(input.url, {
    signal,
    fetchImpl,
  });
  throwIfAborted(signal);

  if (input.kind === 'hls') {
    return downloadHlsStream(input, manifestText, ensureRules, progress);
  }
  return downloadDashStream(input, manifestText, ensureRules, progress);
}
