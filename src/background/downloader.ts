import { sanitizeFilename } from '../shared/filename';
import type {
  ActiveDownloadJob,
  DownloadJobStatus,
  DownloadProgress,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
  StreamVariant,
} from '../shared/types';
import type { HeaderRuleManager } from './headerRules';
import type { JobStateStore, SessionStorageLike, TabStateStore } from './tabState';

class KeyedMutex {
  private readonly queues = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, settled);
    void settled.finally(() => {
      if (this.queues.get(key) === settled) {
        this.queues.delete(key);
      }
    });
    return result;
  }
}

export interface RuntimeApiLike {
  getURL?: (path: string) => string;
  getContexts?: (
    filter: chrome.runtime.ContextFilter,
  ) => Promise<chrome.runtime.ExtensionContext[]>;
  sendMessage: (message: RuntimeMessage) => Promise<unknown>;
}

export interface OffscreenApiLike {
  createDocument: (params: chrome.offscreen.CreateParameters) => Promise<void>;
  closeDocument?: () => Promise<void>;
  hasDocument?: () => Promise<boolean>;
}

export interface DownloadsApiLike {
  download: (options: chrome.downloads.DownloadOptions) => Promise<number>;
  cancel?: (downloadId: number) => Promise<void>;
  search?: (
    query: chrome.downloads.DownloadQuery,
  ) => Promise<chrome.downloads.DownloadItem[]>;
}

export interface DownloadCoordinatorDeps {
  tabState: TabStateStore;
  jobState: JobStateStore;
  headerRules: HeaderRuleManager;
  storage?: SessionStorageLike;
  runtime?: RuntimeApiLike;
  offscreen?: OffscreenApiLike;
  downloads?: DownloadsApiLike;
  generateJobId?: () => string;
  directProgressPollMs?: number;
}

const ACTIVE_PREVIEW_RULES_STORAGE_KEY = 'active_preview_rules';

interface PreviewRuleEntry {
  itemUrls: string[];
  referer?: string;
  origin?: string;
  ruleIds: number[];
}

const ACTIVE_STATUSES = new Set<DownloadJobStatus>([
  'queued',
  'downloading',
  'remuxing',
  'saving',
]);

function extractHttpDomain(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    const hostname = parsed.hostname.trim().toLowerCase();
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

function uniqueNonEmptyStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = val.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function extractRawUrlFilename(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const lastSegment = parsed.pathname.split('/').pop() ?? '';
    return decodeURIComponent(lastSegment);
  } catch {
    return '';
  }
}

function extractExtensionFromFilename(filename: string, fallback = 'mp4'): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(filename.trim());
  return match?.[1]?.toLowerCase() ?? fallback;
}

const DEFAULT_DIRECT_PROGRESS_POLL_MS = 400;
const BYTES_PER_MB = 1024 * 1024;

function formatProgressDetail(bytesReceived: number, totalBytes: number): string {
  const safeReceived =
    typeof bytesReceived === 'number' && Number.isFinite(bytesReceived) && bytesReceived > 0
      ? bytesReceived
      : 0;
  const receivedMb = (safeReceived / BYTES_PER_MB).toFixed(1);
  if (typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0) {
    const totalMb = (totalBytes / BYTES_PER_MB).toFixed(1);
    return `${receivedMb} / ${totalMb} MB`;
  }
  return `${receivedMb} MB`;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Coordinates stream inspection, direct and offscreen HLS/DASH downloads,
 * dynamic `declarativeNetRequest` header rules, and Offscreen lifecycle.
 */
export class DownloadCoordinator {
  private readonly tabState: TabStateStore;
  private readonly jobState: JobStateStore;
  private readonly headerRules: HeaderRuleManager;
  private readonly storageOverride?: SessionStorageLike;
  private readonly runtimeOverride?: RuntimeApiLike;
  private readonly offscreenOverride?: OffscreenApiLike;
  private readonly downloadsOverride?: DownloadsApiLike;
  private readonly generateJobId: () => string;
  private readonly directProgressPollMs: number;

  private readonly jobMutex = new KeyedMutex();
  private readonly jobHeaders = new Map<string, { referer?: string; origin?: string }>();
  private readonly blobJobIds = new Set<string>();
  private readonly directJobIds = new Set<string>();
  private readonly unmatchedTerminalDeltas = new Map<
    number,
    chrome.downloads.DownloadDelta
  >();

  private offscreenCreated = false;
  private activeInspections = 0;
  private pendingStreamStarts = 0;
  private pendingDownloadCreations = 0;
  private directPollTimer: ReturnType<typeof setInterval> | null = null;
  private isDirectSyncing = false;
  private disposed = false;

  constructor(deps: DownloadCoordinatorDeps) {
    this.tabState = deps.tabState;
    this.jobState = deps.jobState;
    this.headerRules = deps.headerRules;
    this.storageOverride = deps.storage;
    this.runtimeOverride = deps.runtime;
    this.offscreenOverride = deps.offscreen;
    this.downloadsOverride = deps.downloads;
    this.generateJobId = deps.generateJobId ?? (() => crypto.randomUUID());
    this.directProgressPollMs =
      deps.directProgressPollMs !== undefined &&
      Number.isFinite(deps.directProgressPollMs) &&
      deps.directProgressPollMs > 0
        ? deps.directProgressPollMs
        : DEFAULT_DIRECT_PROGRESS_POLL_MS;
  }

  private get storage(): SessionStorageLike {
    return this.storageOverride ?? chrome.storage.session;
  }

  private get runtime(): RuntimeApiLike {
    return this.runtimeOverride ?? chrome.runtime;
  }

  private get offscreen(): OffscreenApiLike {
    return this.offscreenOverride ?? chrome.offscreen;
  }

  private getDownloadsApi(): DownloadsApiLike {
    if (this.downloadsOverride) {
      return this.downloadsOverride;
    }
    return {
      download: chrome.downloads.download.bind(chrome.downloads),
      cancel: chrome.downloads.cancel?.bind(chrome.downloads),
      search: chrome.downloads.search?.bind(chrome.downloads),
    };
  }

  private get downloads(): DownloadsApiLike {
    return this.getDownloadsApi();
  }

  dispose(): void {
    this.disposed = true;
    this.stopDirectPollTimer();
  }

  private isDirectPollCandidate(job: ActiveDownloadJob): boolean {
    if (job.downloadId === undefined || job.status !== 'downloading') {
      return false;
    }
    if (this.blobJobIds.has(job.jobId)) {
      return false;
    }
    if (job.detail === 'Saving...' || job.detail === 'Saving file...') {
      return false;
    }
    return true;
  }

  private startDirectPollTimer(): void {
    if (
      this.disposed ||
      this.directPollTimer !== null ||
      typeof this.downloads.search !== 'function'
    ) {
      return;
    }
    this.directPollTimer = setInterval(() => {
      if (!this.isDirectSyncing) {
        void this.syncDirectDownloadProgress();
      }
    }, this.directProgressPollMs);
  }

  private stopDirectPollTimer(): void {
    if (this.directPollTimer !== null) {
      clearInterval(this.directPollTimer);
      this.directPollTimer = null;
    }
  }

  private async stopDirectPollTimerIfIdle(): Promise<void> {
    if (this.directPollTimer === null) {
      return;
    }
    const activeJobs = await this.jobState.getAllActiveJobs();
    if (!activeJobs.some((job) => this.isDirectPollCandidate(job))) {
      this.stopDirectPollTimer();
    }
  }

  async syncDirectDownloadProgress(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const search = this.downloads.search;
    if (typeof search !== 'function') {
      return;
    }

    await this.jobMutex.run('direct-poll', async () => {
      if (this.disposed) {
        return;
      }
      this.isDirectSyncing = true;
      try {
        const allJobs = await this.jobState.getAllActiveJobs();
        const candidates = allJobs.filter((job) => this.isDirectPollCandidate(job));
        if (candidates.length === 0) {
          this.stopDirectPollTimer();
          return;
        }

        let activeDirectRemaining = 0;

        for (const job of candidates) {
          if (this.disposed || job.downloadId === undefined) {
            continue;
          }

          if (!this.directJobIds.has(job.jobId)) {
            const mediaItem = await this.findMediaItem(job.tabId, job.itemId);
            if (mediaItem && (mediaItem.kind === 'hls' || mediaItem.kind === 'dash')) {
              this.blobJobIds.add(job.jobId);
              continue;
            }
            if (mediaItem?.kind === 'direct') {
              this.directJobIds.add(job.jobId);
            }
          }

          let results: chrome.downloads.DownloadItem[];
          try {
            results = await search({ id: job.downloadId });
          } catch {
            activeDirectRemaining += 1;
            continue;
          }

          const item = results[0];
          if (!item) {
            activeDirectRemaining += 1;
            continue;
          }

          if (!this.directJobIds.has(job.jobId)) {
            if (item.url?.startsWith('blob:')) {
              this.blobJobIds.add(job.jobId);
              continue;
            }
            this.directJobIds.add(job.jobId);
          }

          if (item.state === 'complete' || item.state === 'interrupted') {
            await this.handleDownloadChanged({
              id: item.id,
              state: { current: item.state },
              ...(item.error ? { error: { current: item.error } } : {}),
            });
            continue;
          }

          if (item.state === 'in_progress') {
            activeDirectRemaining += 1;
            await this.jobMutex.run(`job:${job.jobId}`, async () => {
              const currentJob = await this.jobState.getJob(job.jobId);
              if (!currentJob || currentJob.status !== 'downloading') {
                return;
              }
              const received =
                typeof item.bytesReceived === 'number' && Number.isFinite(item.bytesReceived)
                  ? Math.max(0, item.bytesReceived)
                  : 0;
              const percent =
                typeof item.totalBytes === 'number' &&
                Number.isFinite(item.totalBytes) &&
                item.totalBytes > 0
                  ? Math.min(99, Math.max(0, Math.round((received / item.totalBytes) * 100)))
                  : currentJob.percent;
              const detail = formatProgressDetail(received, item.totalBytes);
              if (percent !== currentJob.percent || detail !== currentJob.detail) {
                currentJob.percent = percent;
                currentJob.detail = detail;
                await this.jobState.saveJob(currentJob);
                this.broadcastProgress({
                  jobId: currentJob.jobId,
                  itemId: currentJob.itemId,
                  tabId: currentJob.tabId,
                  status: 'downloading',
                  percent,
                  detail,
                });
              }
            });
          } else {
            activeDirectRemaining += 1;
          }
        }

        if (activeDirectRemaining === 0) {
          await this.stopDirectPollTimerIfIdle();
        }
      } finally {
        this.isDirectSyncing = false;
      }
    });
  }

  private async safeSendMessage(message: RuntimeMessage): Promise<unknown> {
    try {
      return await this.runtime.sendMessage(message);
    } catch {
      return undefined;
    }
  }

  private broadcastProgress(progress: DownloadProgress): void {
    void this.safeSendMessage({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress,
    });
  }

  private cleanupJobMaps(jobId: string): void {
    this.jobHeaders.delete(jobId);
    this.blobJobIds.delete(jobId);
    this.directJobIds.delete(jobId);
  }

  private async hasOffscreenDocument(): Promise<boolean> {
    if (typeof this.runtime.getContexts === 'function') {
      const contexts = await this.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
      });
      return contexts.length > 0;
    }
    if (typeof this.offscreen.hasDocument === 'function') {
      return Boolean(await this.offscreen.hasDocument());
    }
    return false;
  }

  private async ensureOffscreenDocument(): Promise<void> {
    await this.jobMutex.run('offscreen', async () => {
      if (await this.hasOffscreenDocument()) {
        this.offscreenCreated = true;
        return;
      }

      const url = this.runtime.getURL?.('offscreen.html') ?? 'offscreen.html';
      await this.offscreen.createDocument({
        url,
        reasons: ['BLOBS' as chrome.offscreen.Reason],
        justification:
          'Fetch, decrypt, and remux HLS/DASH media streams into local MP4 blobs.',
      });
      this.offscreenCreated = true;
    });
  }

  private async closeOffscreenIfIdle(): Promise<void> {
    await this.jobMutex.run('offscreen', async () => {
      if (this.activeInspections > 0 || this.pendingStreamStarts > 0) {
        return;
      }
      const activeJobs = await this.jobState.getAllActiveJobs();
      if (
        activeJobs.length > 0 ||
        this.activeInspections > 0 ||
        this.pendingStreamStarts > 0
      ) {
        return;
      }
      const exists = this.offscreenCreated || (await this.hasOffscreenDocument());
      if (!exists) {
        return;
      }
      this.offscreenCreated = false;
      try {
        await this.offscreen.closeDocument?.();
      } catch {
        // Ignore if already closed.
      }
    });
  }

  private async findMediaItem(
    tabId: number,
    itemId: string,
  ): Promise<MediaItem | undefined> {
    const items = await this.tabState.getTabItems(tabId);
    return items.find((item) => item.id === itemId);
  }

  private async isBlobJob(job: ActiveDownloadJob): Promise<boolean> {
    if (this.blobJobIds.has(job.jobId)) {
      return true;
    }
    if (this.directJobIds.has(job.jobId)) {
      return false;
    }
    const item = await this.findMediaItem(job.tabId, job.itemId);
    if (item) {
      if (item.kind === 'hls' || item.kind === 'dash') {
        return true;
      }
      if (item.kind === 'direct') {
        return false;
      }
    }
    if (job.downloadId !== undefined && typeof this.downloads.search === 'function') {
      try {
        const results = await this.downloads.search({ id: job.downloadId });
        if (results[0]?.url) {
          return results[0].url.startsWith('blob:');
        }
      } catch {
        // Fallback below.
      }
    }
    return job.status === 'saving' || job.status === 'remuxing' || job.status === 'queued';
  }

  async inspectStream(
    tabId: number,
    itemId: string,
  ): Promise<ManifestInspectionResult> {
    const item = await this.findMediaItem(tabId, itemId);
    if (!item) {
      return {
        isLive: false,
        isDrm: false,
        variants: [],
        error: 'Media item not found.',
      };
    }
    if (item.kind === 'youtube') {
      return {
        isLive: false,
        isDrm: false,
        ...(item.durationSeconds !== undefined
          ? { durationSeconds: item.durationSeconds }
          : {}),
        variants: item.youtubeVariants ?? [],
        ...(item.cipheredOnly
          ? {
              error:
                'YouTube encrypted this stream (signatureCipher); pure-browser download without yt-dlp is unavailable for this video.',
            }
          : {}),
      };
    }
    if (item.kind !== 'hls' && item.kind !== 'dash') {
      return {
        isLive: false,
        isDrm: false,
        variants: [],
        error: 'Only HLS and DASH streams can be inspected.',
      };
    }

    this.activeInspections += 1;
    let ruleIds: number[] = [];

    try {
      ruleIds = await this.headerRules.acquireForUrls({
        urls: [item.url],
        referer: item.referer,
        origin: item.origin,
      });
      await this.ensureOffscreenDocument();

      const response = (await this.runtime.sendMessage({
        type: 'OFFSCREEN_INSPECT_STREAM',
        target: 'offscreen',
        url: item.url,
        kind: item.kind,
      })) as ManifestInspectionResult | undefined;

      if (!response || typeof response !== 'object') {
        return {
          isLive: false,
          isDrm: false,
          variants: [],
          error: 'No response from stream inspector.',
        };
      }
      return response;
    } catch (error) {
      return {
        isLive: false,
        isDrm: false,
        variants: [],
        error: toErrorMessage(error),
      };
    } finally {
      await this.headerRules.releaseRuleIds(ruleIds).catch(() => undefined);
      this.activeInspections -= 1;
      await this.closeOffscreenIfIdle();
    }
  }

  async startDownload(
    tabId: number,
    itemId: string,
    variantId?: string,
  ): Promise<ActiveDownloadJob> {
    return this.jobMutex.run(`start:${tabId}:${itemId}`, async () => {
      const item = await this.findMediaItem(tabId, itemId);
      if (!item) {
        throw new Error(`Media item not found: ${itemId}`);
      }

      const existingJobs = await this.jobState.getTabJobs(tabId);
      const activeExisting = existingJobs.find(
        (job) => job.itemId === itemId && ACTIVE_STATUSES.has(job.status),
      );
      if (activeExisting) {
        return activeExisting;
      }

      const tabTitle = item.title || (await this.tabState.getTabTitle(tabId));
      const rawTitle = tabTitle || extractRawUrlFilename(item.url);

      if (item.kind === 'direct') {
        return this.startDirectDownload(tabId, item, rawTitle);
      }
      if (item.kind === 'youtube') {
        if (item.cipheredOnly) {
          throw new Error(
            'YouTube encrypted this stream (signatureCipher); pure-browser download without yt-dlp is unavailable for this video.',
          );
        }
        const variants = item.youtubeVariants ?? [];
        if (variants.length === 0) {
          throw new Error('No downloadable YouTube stream variants found.');
        }
        let chosen: StreamVariant | undefined;
        if (variantId !== undefined) {
          chosen = variants.find((v) => v.id === variantId);
          if (!chosen) {
            throw new Error(`Stream variant not found: ${variantId}`);
          }
          if (!chosen.supported) {
            throw new Error(
              chosen.unsupportedReason ??
                `Stream variant "${variantId}" is not supported.`,
            );
          }
        } else {
          chosen = variants.find((v) => v.supported);
          if (!chosen) {
            throw new Error(
              variants[0]?.unsupportedReason ??
                'No downloadable YouTube stream variants found.',
            );
          }
        }

        if (!chosen.audioUrl) {
          const isAudioOnly =
            chosen.id.startsWith('yt-audio-') ||
            (!chosen.height &&
              !chosen.width &&
              Boolean(chosen.codecs && /mp4a/i.test(chosen.codecs)));
          const extension =
            chosen.container === 'webm' ? 'webm' : isAudioOnly ? 'm4a' : 'mp4';
          return this.startDirectDownload(
            tabId,
            {
              ...item,
              kind: 'direct',
              url: chosen.url,
              extension,
            },
            rawTitle,
          );
        }

        return this.startStreamDownload(
          tabId,
          { ...item, kind: 'youtube' },
          rawTitle,
          chosen.id,
          [chosen.url, chosen.audioUrl],
        );
      }
      if (item.kind !== 'hls' && item.kind !== 'dash') {
        throw new Error(`Unsupported stream download kind: ${item.kind}`);
      }
      return this.startStreamDownload(
        tabId,
        { ...item, kind: item.kind },
        rawTitle,
        variantId,
      );
    });
  }

  private async startDirectDownload(
    tabId: number,
    item: MediaItem,
    rawTitle: string,
  ): Promise<ActiveDownloadJob> {
    const filename = sanitizeFilename(rawTitle, item.extension || 'mp4');
    const ruleIds = await this.headerRules.acquireForUrls({
      urls: [item.url],
      referer: item.referer,
      origin: item.origin,
    });

    const job: ActiveDownloadJob = {
      jobId: this.generateJobId(),
      itemId: item.id,
      tabId,
      filename,
      ruleIds,
      status: 'downloading',
      percent: 0,
    };

    this.directJobIds.add(job.jobId);
    this.jobHeaders.set(job.jobId, {
      referer: item.referer,
      origin: item.origin,
    });
    await this.jobState.saveJob(job);

    this.pendingDownloadCreations += 1;
    let earlyDelta: chrome.downloads.DownloadDelta | undefined;
    let cancelledWhileStarting = false;

    try {
      const downloadId = await this.downloads.download({
        url: item.url,
        filename,
      });

      await this.jobMutex.run(`job:${job.jobId}`, async () => {
        const latest = await this.jobState.getJob(job.jobId);
        if (!latest) {
          cancelledWhileStarting = true;
          await this.downloads.cancel?.(downloadId).catch(() => undefined);
          this.unmatchedTerminalDeltas.delete(downloadId);
          return;
        }
        latest.downloadId = downloadId;
        job.downloadId = downloadId;
        await this.jobState.saveJob(latest);
        earlyDelta = this.unmatchedTerminalDeltas.get(downloadId);
        if (earlyDelta) {
          this.unmatchedTerminalDeltas.delete(downloadId);
        }
      });
    } catch (error) {
      await this.headerRules.releaseRuleIds(ruleIds).catch(() => undefined);
      this.cleanupJobMaps(job.jobId);
      await this.jobState.deleteJob(job.jobId).catch(() => undefined);
      this.broadcastProgress({
        jobId: job.jobId,
        itemId: item.id,
        tabId,
        status: 'error',
        percent: 0,
        error: toErrorMessage(error),
      });
      throw error;
    } finally {
      this.pendingDownloadCreations -= 1;
      if (this.pendingDownloadCreations === 0) {
        this.unmatchedTerminalDeltas.clear();
      }
    }

    if (cancelledWhileStarting) {
      return { ...job, status: 'cancelled' };
    }

    if (earlyDelta) {
      await this.handleDownloadChanged(earlyDelta);
    } else {
      this.broadcastProgress({
        jobId: job.jobId,
        itemId: item.id,
        tabId,
        status: 'downloading',
        percent: 0,
      });
      if (this.directJobIds.has(job.jobId)) {
        this.startDirectPollTimer();
      }
    }

    return job;
  }

  private async startStreamDownload(
    tabId: number,
    item: MediaItem & { kind: 'hls' | 'dash' | 'youtube' },
    rawTitle: string,
    variantId?: string,
    headerUrls?: string[],
  ): Promise<ActiveDownloadJob> {
    const filename = sanitizeFilename(rawTitle, 'mp4');
    this.pendingStreamStarts += 1;
    let job: ActiveDownloadJob | undefined;
    let ruleIds: number[] = [];

    try {
      try {
        ruleIds = await this.headerRules.acquireForUrls({
          urls: headerUrls && headerUrls.length > 0 ? headerUrls : [item.url],
          referer: item.referer,
          origin: item.origin,
        });

        job = {
          jobId: this.generateJobId(),
          itemId: item.id,
          tabId,
          filename,
          ruleIds,
          status: 'queued',
          percent: 0,
        };

        this.blobJobIds.add(job.jobId);
        this.jobHeaders.set(job.jobId, {
          referer: item.referer,
          origin: item.origin,
        });
        await this.jobState.saveJob(job);
      } finally {
        this.pendingStreamStarts -= 1;
      }

      await this.ensureOffscreenDocument();

      const startedJob = job;
      const stillActive = await this.jobMutex.run(
        `job:${startedJob.jobId}`,
        async () => {
          const current = await this.jobState.getJob(startedJob.jobId);
          if (!current) {
            return false;
          }
          await this.runtime.sendMessage({
            type: 'OFFSCREEN_START_DOWNLOAD',
            target: 'offscreen',
            jobId: startedJob.jobId,
            itemId: item.id,
            tabId,
            url: item.url,
            kind: item.kind,
            ...(variantId !== undefined ? { variantId } : {}),
            ...(item.kind === 'youtube' && item.youtubeVariants
              ? { variants: item.youtubeVariants }
              : {}),
            title: rawTitle || 'video',
            ...(item.referer ? { referer: item.referer } : {}),
            ...(item.origin ? { origin: item.origin } : {}),
          });
          return true;
        },
      );

      if (!stillActive) {
        await this.headerRules
          .releaseRuleIds(startedJob.ruleIds)
          .catch(() => undefined);
        this.cleanupJobMaps(startedJob.jobId);
        await this.closeOffscreenIfIdle();
        return { ...startedJob, status: 'cancelled' };
      }

      this.broadcastProgress({
        jobId: startedJob.jobId,
        itemId: item.id,
        tabId,
        status: 'queued',
        percent: 0,
      });

      return startedJob;
    } catch (error) {
      await this.headerRules.releaseRuleIds(ruleIds).catch(() => undefined);
      if (job) {
        this.cleanupJobMaps(job.jobId);
        await this.jobState.deleteJob(job.jobId).catch(() => undefined);
      }
      await this.closeOffscreenIfIdle();
      this.broadcastProgress({
        jobId: job?.jobId ?? this.generateJobId(),
        itemId: item.id,
        tabId,
        status: 'error',
        percent: 0,
        error: toErrorMessage(error),
      });
      throw error;
    }
  }

  async ensureJobHeaderRules(jobId: string, urls: string[]): Promise<void> {
    if (urls.length === 0) {
      return;
    }

    await this.jobMutex.run(`job:${jobId}`, async () => {
      const job = await this.jobState.getJob(jobId);
      if (!job) {
        return;
      }

      let headers = this.jobHeaders.get(jobId);
      if (!headers) {
        const item = await this.findMediaItem(job.tabId, job.itemId);
        if (item) {
          headers = { referer: item.referer, origin: item.origin };
          this.jobHeaders.set(jobId, headers);
        }
      }

      if (!headers?.referer && !headers?.origin) {
        return;
      }

      const newRuleIds = await this.headerRules.acquireForUrls({
        urls,
        referer: headers.referer,
        origin: headers.origin,
      });
      if (newRuleIds.length === 0) {
        return;
      }

      const latest = await this.jobState.getJob(jobId);
      if (!latest) {
        await this.headerRules.releaseRuleIds(newRuleIds).catch(() => undefined);
        return;
      }

      latest.ruleIds = Array.from(new Set([...latest.ruleIds, ...newRuleIds]));
      await this.jobState.saveJob(latest);
    });
  }

  async handleProgress(progress: DownloadProgress): Promise<void> {
    const shouldBroadcast = await this.jobMutex.run(
      `job:${progress.jobId}`,
      async () => {
        const job = await this.jobState.getJob(progress.jobId);
        if (!job) {
          return false;
        }
        job.status = progress.status;
        job.percent = progress.percent;
        job.detail = progress.detail;
        job.error = progress.error;
        await this.jobState.saveJob(job);
        return true;
      },
    );

    if (shouldBroadcast) {
      this.broadcastProgress(progress);
    }
  }

  async handleBlobReady(
    jobId: string,
    blobUrl: string,
    filename: string,
  ): Promise<void> {
    let earlyDelta: chrome.downloads.DownloadDelta | undefined;

    await this.jobMutex.run(`job:${jobId}`, async () => {
      const job = await this.jobState.getJob(jobId);
      if (!job) {
        await this.safeSendMessage({
          type: 'OFFSCREEN_REVOKE_BLOB',
          target: 'offscreen',
          jobId,
        });
        await this.closeOffscreenIfIdle();
        return;
      }

      this.blobJobIds.add(jobId);
      const safeFilename = sanitizeFilename(
        filename,
        extractExtensionFromFilename(filename, 'mp4'),
      );

      this.pendingDownloadCreations += 1;
      try {
        const downloadId = await this.downloads.download({
          url: blobUrl,
          filename: safeFilename,
        });

        job.filename = safeFilename;
        job.downloadId = downloadId;
        job.status = 'saving';
        job.percent = 95;
        job.detail = 'Saving file...';
        await this.jobState.saveJob(job);

        earlyDelta = this.unmatchedTerminalDeltas.get(downloadId);
        if (earlyDelta) {
          this.unmatchedTerminalDeltas.delete(downloadId);
        }

        if (!earlyDelta) {
          this.broadcastProgress({
            jobId,
            itemId: job.itemId,
            tabId: job.tabId,
            status: 'saving',
            percent: 95,
            detail: 'Saving file...',
          });
        }
      } catch (error) {
        await this.safeSendMessage({
          type: 'OFFSCREEN_REVOKE_BLOB',
          target: 'offscreen',
          jobId,
        });
        await this.headerRules.releaseRuleIds(job.ruleIds).catch(() => undefined);
        this.cleanupJobMaps(jobId);
        await this.jobState.deleteJob(jobId);
        this.broadcastProgress({
          jobId,
          itemId: job.itemId,
          tabId: job.tabId,
          status: 'error',
          percent: job.percent,
          error: toErrorMessage(error),
        });
        await this.closeOffscreenIfIdle();
      } finally {
        this.pendingDownloadCreations -= 1;
        if (this.pendingDownloadCreations === 0) {
          this.unmatchedTerminalDeltas.clear();
        }
      }
    });

    if (earlyDelta) {
      await this.handleDownloadChanged(earlyDelta);
    }
  }

  async handleJobError(jobId: string, error: string): Promise<void> {
    await this.jobMutex.run(`job:${jobId}`, async () => {
      const job = await this.jobState.getJob(jobId);
      if (!job) {
        return;
      }

      if (await this.isBlobJob(job)) {
        await this.safeSendMessage({
          type: 'OFFSCREEN_REVOKE_BLOB',
          target: 'offscreen',
          jobId,
        });
      }
      await this.headerRules.releaseRuleIds(job.ruleIds).catch(() => undefined);
      this.cleanupJobMaps(jobId);
      await this.jobState.deleteJob(jobId);
      await this.stopDirectPollTimerIfIdle();

      this.broadcastProgress({
        jobId,
        itemId: job.itemId,
        tabId: job.tabId,
        status: 'error',
        percent: job.percent,
        error,
      });

      await this.closeOffscreenIfIdle();
    });
  }

  async cancelDownload(jobId: string): Promise<void> {
    await this.jobMutex.run(`job:${jobId}`, async () => {
      const job = await this.jobState.getJob(jobId);
      if (!job) {
        return;
      }

      const isBlob = await this.isBlobJob(job);
      if (job.downloadId !== undefined) {
        await this.downloads.cancel?.(job.downloadId).catch(() => undefined);
      } else {
        await this.safeSendMessage({
          type: 'OFFSCREEN_CANCEL_DOWNLOAD',
          target: 'offscreen',
          jobId,
        });
      }

      if (isBlob) {
        await this.safeSendMessage({
          type: 'OFFSCREEN_REVOKE_BLOB',
          target: 'offscreen',
          jobId,
        });
      }

      await this.headerRules.releaseRuleIds(job.ruleIds).catch(() => undefined);
      this.cleanupJobMaps(jobId);
      await this.jobState.deleteJob(jobId);
      await this.stopDirectPollTimerIfIdle();

      this.broadcastProgress({
        jobId,
        itemId: job.itemId,
        tabId: job.tabId,
        status: 'cancelled',
        percent: job.percent,
      });

      await this.closeOffscreenIfIdle();
    });
  }

  async handleDownloadChanged(
    delta: chrome.downloads.DownloadDelta,
  ): Promise<void> {
    const state = delta.state?.current;
    if (state !== 'complete' && state !== 'interrupted') {
      return;
    }

    const hadPendingAtEntry = this.pendingDownloadCreations > 0;
    let job = await this.jobState.findJobByDownloadId(delta.id);
    if (!job && (hadPendingAtEntry || this.pendingDownloadCreations > 0)) {
      this.unmatchedTerminalDeltas.set(delta.id, delta);
      job = await this.jobState.findJobByDownloadId(delta.id);
      if (!job) {
        if (this.pendingDownloadCreations === 0) {
          this.unmatchedTerminalDeltas.delete(delta.id);
        }
        return;
      }
      this.unmatchedTerminalDeltas.delete(delta.id);
    }
    if (!job) {
      return;
    }

    await this.jobMutex.run(`job:${job.jobId}`, async () => {
      const currentJob = await this.jobState.getJob(job.jobId);
      if (!currentJob) {
        return;
      }

      const isBlob = await this.isBlobJob(currentJob);
      if (isBlob) {
        await this.safeSendMessage({
          type: 'OFFSCREEN_REVOKE_BLOB',
          target: 'offscreen',
          jobId: currentJob.jobId,
        });
      }

      await this.headerRules
        .releaseRuleIds(currentJob.ruleIds)
        .catch(() => undefined);
      this.cleanupJobMaps(currentJob.jobId);
      await this.jobState.deleteJob(currentJob.jobId);
      await this.stopDirectPollTimerIfIdle();

      const errorReason = delta.error?.current;
      const isCancelled = errorReason === 'USER_CANCELED';
      const status: DownloadJobStatus =
        state === 'complete'
          ? 'completed'
          : isCancelled
            ? 'cancelled'
            : 'error';

      this.broadcastProgress({
        jobId: currentJob.jobId,
        itemId: currentJob.itemId,
        tabId: currentJob.tabId,
        status,
        percent: state === 'complete' ? 100 : currentJob.percent,
        ...(status === 'error'
          ? {
              error: errorReason
                ? `Download interrupted: ${errorReason}`
                : 'Download interrupted.',
            }
          : {}),
      });

      await this.closeOffscreenIfIdle();
    });
  }

  private async readPreviewRulesMap(): Promise<Record<string, PreviewRuleEntry>> {
    const stored = await this.storage.get(ACTIVE_PREVIEW_RULES_STORAGE_KEY);
    const raw = stored[ACTIVE_PREVIEW_RULES_STORAGE_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    return raw as Record<string, PreviewRuleEntry>;
  }

  private async writePreviewRulesMap(
    map: Record<string, PreviewRuleEntry>,
  ): Promise<void> {
    if (Object.keys(map).length === 0) {
      await this.storage.remove(ACTIVE_PREVIEW_RULES_STORAGE_KEY);
      return;
    }
    await this.storage.set({ [ACTIVE_PREVIEW_RULES_STORAGE_KEY]: map });
  }

  async startPreview(
    tabId: number,
    itemId: string,
    extraUrls?: string[],
  ): Promise<{ previewId: string; ruleIds: number[] }> {
    const previewId = `preview-${this.generateJobId()}`;

    return this.jobMutex.run('preview-rules', async () => {
      const item = await this.findMediaItem(tabId, itemId);
      if (!item) {
        return { previewId, ruleIds: [] };
      }

      const itemUrls = uniqueNonEmptyStrings([item.url, ...(extraUrls ?? [])]);
      const hasHeaders = Boolean(item.referer?.trim() || item.origin?.trim());

      const ruleIds = hasHeaders
        ? await this.headerRules.acquireForUrls({
            urls: itemUrls,
            referer: item.referer,
            origin: item.origin,
          })
        : [];

      try {
        const map = await this.readPreviewRulesMap();
        map[previewId] = {
          itemUrls,
          ...(item.referer ? { referer: item.referer } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
          ruleIds: [...ruleIds],
        };
        await this.writePreviewRulesMap(map);
        return { previewId, ruleIds };
      } catch (error) {
        await this.headerRules.releaseRuleIds(ruleIds).catch(() => undefined);
        throw error;
      }
    });
  }

  async ensurePreviewHeaderRules(
    previewId: string,
    urls: string[],
  ): Promise<void> {
    const candidateUrls = uniqueNonEmptyStrings(urls);
    if (candidateUrls.length === 0) {
      return;
    }

    await this.jobMutex.run('preview-rules', async () => {
      const map = await this.readPreviewRulesMap();
      const entry = map[previewId];
      if (!entry || (!entry.referer?.trim() && !entry.origin?.trim())) {
        return;
      }

      const coveredDomains = new Set<string>();
      if (Array.isArray(entry.ruleIds) && entry.ruleIds.length > 0) {
        for (const existingUrl of entry.itemUrls ?? []) {
          const domain = extractHttpDomain(existingUrl);
          if (domain) {
            coveredDomains.add(domain);
          }
        }
      }

      const newUrls: string[] = [];
      for (const candidateUrl of candidateUrls) {
        const domain = extractHttpDomain(candidateUrl);
        if (!domain || coveredDomains.has(domain)) {
          continue;
        }
        coveredDomains.add(domain);
        newUrls.push(candidateUrl);
      }

      if (newUrls.length === 0) {
        return;
      }

      const newRuleIds = await this.headerRules.acquireForUrls({
        urls: newUrls,
        referer: entry.referer,
        origin: entry.origin,
      });
      if (newRuleIds.length === 0) {
        return;
      }

      try {
        entry.itemUrls = uniqueNonEmptyStrings([
          ...(entry.itemUrls ?? []),
          ...newUrls,
        ]);
        entry.ruleIds = Array.from(
          new Set([...(entry.ruleIds ?? []), ...newRuleIds]),
        );
        await this.writePreviewRulesMap(map);
      } catch (error) {
        await this.headerRules
          .releaseRuleIds(newRuleIds)
          .catch(() => undefined);
        throw error;
      }
    });
  }

  async stopPreview(previewId: string): Promise<void> {
    await this.jobMutex.run('preview-rules', async () => {
      const map = await this.readPreviewRulesMap();
      const entry = map[previewId];
      if (!entry) {
        return;
      }
      delete map[previewId];
      await this.writePreviewRulesMap(map);
      await this.headerRules
        .releaseRuleIds(Array.isArray(entry.ruleIds) ? entry.ruleIds : [])
        .catch(() => undefined);
    });
  }

  async stopAllPreviews(): Promise<void> {
    await this.jobMutex.run('preview-rules', async () => {
      const map = await this.readPreviewRulesMap();
      const entries = Object.values(map);
      if (entries.length === 0) {
        return;
      }
      const allRuleIds: number[] = [];
      for (const entry of entries) {
        if (entry && typeof entry === 'object' && Array.isArray(entry.ruleIds)) {
          allRuleIds.push(...entry.ruleIds);
        }
      }
      await this.writePreviewRulesMap({});
      await this.headerRules.releaseRuleIds(allRuleIds).catch(() => undefined);
    });
  }

  async getTabJobs(tabId: number): Promise<ActiveDownloadJob[]> {
    if (typeof this.downloads.search === 'function') {
      await this.syncDirectDownloadProgress();
      const jobs = await this.jobState.getTabJobs(tabId);
      if (jobs.some((job) => this.isDirectPollCandidate(job))) {
        this.startDirectPollTimer();
      }
      return jobs;
    }
    return this.jobState.getTabJobs(tabId);
  }
}
