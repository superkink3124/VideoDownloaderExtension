import { sanitizeFilename } from '../shared/filename';
import type {
  ActiveDownloadJob,
  DownloadJobStatus,
  DownloadProgress,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
} from '../shared/types';
import type { HeaderRuleManager } from './headerRules';
import type { JobStateStore, TabStateStore } from './tabState';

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
  runtime?: RuntimeApiLike;
  offscreen?: OffscreenApiLike;
  downloads?: DownloadsApiLike;
  generateJobId?: () => string;
}

const ACTIVE_STATUSES = new Set<DownloadJobStatus>([
  'queued',
  'downloading',
  'remuxing',
  'saving',
]);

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
  private readonly runtimeOverride?: RuntimeApiLike;
  private readonly offscreenOverride?: OffscreenApiLike;
  private readonly downloadsOverride?: DownloadsApiLike;
  private readonly generateJobId: () => string;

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

  constructor(deps: DownloadCoordinatorDeps) {
    this.tabState = deps.tabState;
    this.jobState = deps.jobState;
    this.headerRules = deps.headerRules;
    this.runtimeOverride = deps.runtime;
    this.offscreenOverride = deps.offscreen;
    this.downloadsOverride = deps.downloads;
    this.generateJobId = deps.generateJobId ?? (() => crypto.randomUUID());
  }

  private get runtime(): RuntimeApiLike {
    return this.runtimeOverride ?? chrome.runtime;
  }

  private get offscreen(): OffscreenApiLike {
    return this.offscreenOverride ?? chrome.offscreen;
  }

  private get downloads(): DownloadsApiLike {
    return this.downloadsOverride ?? chrome.downloads;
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
      return item.kind === 'hls' || item.kind === 'dash';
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
    return job.status === 'saving';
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
    }

    return job;
  }

  private async startStreamDownload(
    tabId: number,
    item: MediaItem & { kind: 'hls' | 'dash' },
    rawTitle: string,
    variantId?: string,
  ): Promise<ActiveDownloadJob> {
    const filename = sanitizeFilename(rawTitle, 'mp4');
    this.pendingStreamStarts += 1;
    let job: ActiveDownloadJob | undefined;
    let ruleIds: number[] = [];

    try {
      try {
        ruleIds = await this.headerRules.acquireForUrls({
          urls: [item.url],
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

  async getTabJobs(tabId: number): Promise<ActiveDownloadJob[]> {
    return this.jobState.getTabJobs(tabId);
  }
}
