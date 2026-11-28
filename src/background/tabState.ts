import { normalizeMediaUrl } from '../shared/mediaClassifier';
import type { ActiveDownloadJob, MediaItem, VideoPreviewMedia } from '../shared/types';

export const MAX_ITEMS_PER_TAB = 50;

const TAB_ITEMS_KEY_PREFIX = 'tab_media:';
const TAB_TITLE_KEY_PREFIX = 'tab_title:';
const TAB_URL_KEY_PREFIX = 'tab_url:';
const TAB_PREVIEW_KEY_PREFIX = 'tab_preview:';
const ACTIVE_JOBS_STORAGE_KEY = 'active_download_jobs';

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

export interface SessionStorageLike {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ActionBadgeLike {
  setBadgeText(details: chrome.action.BadgeTextDetails): Promise<void>;
}

function getSessionStorage(override?: SessionStorageLike): SessionStorageLike {
  return override ?? chrome.storage.session;
}

function getActionApi(override?: ActionBadgeLike): ActionBadgeLike | undefined {
  return override ?? globalThis.chrome?.action;
}

function normalizePositiveDuration(duration?: number): number | undefined {
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : undefined;
}

function mergeMediaItem(existing: MediaItem, incoming: MediaItem): MediaItem {
  const thumbnailDataUrl = incoming.thumbnailDataUrl || existing.thumbnailDataUrl;
  const posterUrl = incoming.posterUrl || existing.posterUrl;
  const durationSeconds =
    normalizePositiveDuration(incoming.durationSeconds) ??
    normalizePositiveDuration(existing.durationSeconds);
  const youtubeVariants =
    incoming.youtubeVariants && incoming.youtubeVariants.length > 0
      ? incoming.youtubeVariants
      : incoming.youtubeVariants !== undefined && !existing.youtubeVariants?.length
        ? incoming.youtubeVariants
        : existing.youtubeVariants;
  const cipheredOnly =
    incoming.cipheredOnly !== undefined ? incoming.cipheredOnly : existing.cipheredOnly;
  return {
    id: existing.id,
    tabId: existing.tabId,
    url: existing.url,
    kind:
      incoming.mimeType || incoming.kind === 'youtube'
        ? incoming.kind
        : existing.kind,
    mimeType: incoming.mimeType || existing.mimeType,
    extension: incoming.extension || existing.extension,
    sizeBytes: incoming.sizeBytes !== undefined ? incoming.sizeBytes : existing.sizeBytes,
    title: incoming.title || existing.title,
    referer: incoming.referer || existing.referer,
    origin: incoming.origin || existing.origin,
    detectedAt: Math.max(existing.detectedAt, incoming.detectedAt),
    source: existing.source === 'network' || incoming.source === 'network' ? 'network' : existing.source,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    ...(posterUrl ? { posterUrl } : {}),
    ...(youtubeVariants !== undefined ? { youtubeVariants } : {}),
    ...(cipheredOnly !== undefined ? { cipheredOnly } : {}),
  };
}

/**
 * Manages per-tab detected media items, page titles, and extension badge state
 * strictly in `chrome.storage.session` with per-tab write serialization.
 */
export class TabStateStore {
  private readonly mutex = new KeyedMutex();
  private readonly storageOverride?: SessionStorageLike;
  private readonly actionOverride?: ActionBadgeLike;

  constructor(deps?: { storage?: SessionStorageLike; action?: ActionBadgeLike }) {
    this.storageOverride = deps?.storage;
    this.actionOverride = deps?.action;
  }

  private itemsKey(tabId: number): string {
    return `${TAB_ITEMS_KEY_PREFIX}${tabId}`;
  }

  private titleKey(tabId: number): string {
    return `${TAB_TITLE_KEY_PREFIX}${tabId}`;
  }

  private urlKey(tabId: number): string {
    return `${TAB_URL_KEY_PREFIX}${tabId}`;
  }

  private previewKey(tabId: number): string {
    return `${TAB_PREVIEW_KEY_PREFIX}${tabId}`;
  }

  private async setBadgeCount(tabId: number, count: number): Promise<void> {
    if (tabId < 0) {
      return;
    }
    const action = getActionApi(this.actionOverride);
    if (!action?.setBadgeText) {
      return;
    }
    try {
      await action.setBadgeText({
        tabId,
        text: count > 0 ? String(count) : '',
      });
    } catch {
      // Tab may already be closed before badge update settles.
    }
  }

  async addMediaItem(item: MediaItem): Promise<MediaItem[]> {
    return this.addMediaItems(item.tabId, [item]);
  }

  async addMediaItems(tabId: number, items: MediaItem[]): Promise<MediaItem[]> {
    const key = this.itemsKey(tabId);
    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(key);
      const current = Array.isArray(stored[key]) ? (stored[key] as MediaItem[]) : [];

      if (items.length === 0) {
        return current;
      }

      const nextList = [...current];
      const indexByNormalizedUrl = new Map<string, number>();
      for (let i = 0; i < nextList.length; i += 1) {
        indexByNormalizedUrl.set(normalizeMediaUrl(nextList[i].url), i);
      }

      for (const rawItem of items) {
        const normalizedUrl = normalizeMediaUrl(rawItem.url);
        const normalizedItem: MediaItem = {
          ...rawItem,
          tabId,
          url: normalizedUrl,
        };
        const existingIndex = indexByNormalizedUrl.get(normalizedUrl);
        if (existingIndex !== undefined) {
          nextList[existingIndex] = mergeMediaItem(nextList[existingIndex], normalizedItem);
        } else {
          indexByNormalizedUrl.set(normalizedUrl, nextList.length);
          nextList.push(normalizedItem);
        }
      }

      const bounded =
        nextList.length > MAX_ITEMS_PER_TAB
          ? nextList.slice(nextList.length - MAX_ITEMS_PER_TAB)
          : nextList;

      await storage.set({ [key]: bounded });
      await this.setBadgeCount(tabId, bounded.length);
      return bounded;
    });
  }

  async getTabItems(tabId: number): Promise<MediaItem[]> {
    const key = this.itemsKey(tabId);
    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(key);
      return Array.isArray(stored[key]) ? (stored[key] as MediaItem[]) : [];
    });
  }

  async clearTab(tabId: number): Promise<void> {
    const itemsKey = this.itemsKey(tabId);
    const titleKey = this.titleKey(tabId);
    const urlKey = this.urlKey(tabId);
    const previewKey = this.previewKey(tabId);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      await storage.remove([itemsKey, titleKey, urlKey, previewKey]);
      await this.setBadgeCount(tabId, 0);
    });
  }

  async setTabBaseUrl(tabId: number, rawUrl: string): Promise<void> {
    if (tabId < 0 || !rawUrl.trim()) {
      return;
    }
    const urlKey = this.urlKey(tabId);
    const baseUrl = normalizeMediaUrl(rawUrl);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      await storage.set({ [urlKey]: baseUrl });
    });
  }

  async setTabBaseUrlIfMissing(tabId: number, rawUrl: string): Promise<void> {
    if (tabId < 0 || !rawUrl.trim()) {
      return;
    }
    const urlKey = this.urlKey(tabId);
    const baseUrl = normalizeMediaUrl(rawUrl);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(urlKey);
      if (typeof stored[urlKey] === 'string') {
        return;
      }
      await storage.set({ [urlKey]: baseUrl });
    });
  }

  async getTabBaseUrl(tabId: number): Promise<string | undefined> {
    const urlKey = this.urlKey(tabId);
    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(urlKey);
      return typeof stored[urlKey] === 'string'
        ? (stored[urlKey] as string)
        : undefined;
    });
  }

  /**
   * Compares a tab's updated URL (excluding `#hash`) against its persisted base URL.
   * Returns `true` and clears tab items/title when navigating to a new non-hash URL.
   */
  async handleTabUrlChange(tabId: number, rawUrl: string): Promise<boolean> {
    if (tabId < 0 || !rawUrl.trim()) {
      return false;
    }
    const nextBaseUrl = normalizeMediaUrl(rawUrl);
    const itemsKey = this.itemsKey(tabId);
    const titleKey = this.titleKey(tabId);
    const urlKey = this.urlKey(tabId);
    const previewKey = this.previewKey(tabId);

    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(urlKey);
      const prevBaseUrl =
        typeof stored[urlKey] === 'string'
          ? (stored[urlKey] as string)
          : undefined;
      if (prevBaseUrl === nextBaseUrl) {
        return false;
      }
      if (prevBaseUrl === undefined) {
        await storage.set({ [urlKey]: nextBaseUrl });
        return false;
      }
      await storage.remove([itemsKey, titleKey, previewKey]);
      await storage.set({ [urlKey]: nextBaseUrl });
      await this.setBadgeCount(tabId, 0);
      return true;
    });
  }

  async setTabPreview(tabId: number, preview: VideoPreviewMedia): Promise<void> {
    if (tabId < 0) {
      return;
    }
    const incomingThumb = preview.thumbnailDataUrl;
    const incomingPoster = preview.posterUrl;
    const incomingDuration = normalizePositiveDuration(preview.durationSeconds);
    if (!incomingThumb && !incomingPoster && incomingDuration === undefined) {
      return;
    }
    const previewKey = this.previewKey(tabId);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(previewKey);
      const existing = stored[previewKey] as VideoPreviewMedia | undefined;
      const thumbnailDataUrl = incomingThumb || existing?.thumbnailDataUrl;
      const posterUrl = incomingPoster || existing?.posterUrl;
      const durationSeconds =
        incomingDuration ?? normalizePositiveDuration(existing?.durationSeconds);
      const merged: VideoPreviewMedia = {
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
        ...(posterUrl ? { posterUrl } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      };
      await storage.set({ [previewKey]: merged });
    });
  }

  async getTabPreview(tabId: number): Promise<VideoPreviewMedia | undefined> {
    if (tabId < 0) {
      return undefined;
    }
    const previewKey = this.previewKey(tabId);
    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(previewKey);
      const raw = stored[previewKey];
      if (!raw || typeof raw !== 'object') {
        return undefined;
      }
      const candidate = raw as VideoPreviewMedia;
      const durationSeconds = normalizePositiveDuration(candidate.durationSeconds);
      if (!candidate.thumbnailDataUrl && !candidate.posterUrl && durationSeconds === undefined) {
        return undefined;
      }
      return {
        ...(candidate.thumbnailDataUrl ? { thumbnailDataUrl: candidate.thumbnailDataUrl } : {}),
        ...(candidate.posterUrl ? { posterUrl: candidate.posterUrl } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      };
    });
  }

  async updateTabTitle(tabId: number, title: string): Promise<void> {
    const titleKey = this.titleKey(tabId);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      await storage.set({ [titleKey]: title });
    });
  }

  async getTabTitle(tabId: number): Promise<string | undefined> {
    const titleKey = this.titleKey(tabId);
    return this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(titleKey);
      return typeof stored[titleKey] === 'string' ? (stored[titleKey] as string) : undefined;
    });
  }

  async syncBadge(tabId: number): Promise<void> {
    const key = this.itemsKey(tabId);
    await this.mutex.run(`tab:${tabId}`, async () => {
      const storage = getSessionStorage(this.storageOverride);
      const stored = await storage.get(key);
      const items = Array.isArray(stored[key]) ? (stored[key] as MediaItem[]) : [];
      await this.setBadgeCount(tabId, items.length);
    });
  }
}

/**
 * Persists active download jobs (including Chrome `downloadId` and DNR `ruleIds`)
 * in `chrome.storage.session` so Service Worker restarts never orphan rules or blobs.
 */
export class JobStateStore {
  private readonly mutex = new KeyedMutex();
  private readonly storageOverride?: SessionStorageLike;

  constructor(deps?: { storage?: SessionStorageLike }) {
    this.storageOverride = deps?.storage;
  }

  private async readJobMap(): Promise<Record<string, ActiveDownloadJob>> {
    const storage = getSessionStorage(this.storageOverride);
    const stored = await storage.get(ACTIVE_JOBS_STORAGE_KEY);
    const raw = stored[ACTIVE_JOBS_STORAGE_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    return raw as Record<string, ActiveDownloadJob>;
  }

  async saveJob(job: ActiveDownloadJob): Promise<void> {
    await this.mutex.run('jobs', async () => {
      const storage = getSessionStorage(this.storageOverride);
      const jobs = await this.readJobMap();
      jobs[job.jobId] = {
        ...job,
        ruleIds: [...job.ruleIds],
      };
      await storage.set({ [ACTIVE_JOBS_STORAGE_KEY]: jobs });
    });
  }

  async getJob(jobId: string): Promise<ActiveDownloadJob | undefined> {
    return this.mutex.run('jobs', async () => {
      const jobs = await this.readJobMap();
      return jobs[jobId];
    });
  }

  async findJobByDownloadId(downloadId: number): Promise<ActiveDownloadJob | undefined> {
    return this.mutex.run('jobs', async () => {
      const jobs = await this.readJobMap();
      return Object.values(jobs).find((job) => job.downloadId === downloadId);
    });
  }

  async getTabJobs(tabId: number): Promise<ActiveDownloadJob[]> {
    return this.mutex.run('jobs', async () => {
      const jobs = await this.readJobMap();
      return Object.values(jobs).filter((job) => job.tabId === tabId);
    });
  }

  async getAllActiveJobs(): Promise<ActiveDownloadJob[]> {
    return this.mutex.run('jobs', async () => {
      const jobs = await this.readJobMap();
      return Object.values(jobs);
    });
  }

  async deleteJob(jobId: string): Promise<void> {
    await this.mutex.run('jobs', async () => {
      const storage = getSessionStorage(this.storageOverride);
      const jobs = await this.readJobMap();
      if (!(jobId in jobs)) {
        return;
      }
      delete jobs[jobId];
      await storage.set({ [ACTIVE_JOBS_STORAGE_KEY]: jobs });
    });
  }
}
