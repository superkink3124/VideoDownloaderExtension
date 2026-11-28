import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadCoordinator } from '../src/background/downloader';
import { HeaderRuleManager } from '../src/background/headerRules';
import { setupBackground, type BackgroundRuntimeDeps } from '../src/background/index';
import { JobStateStore, TabStateStore } from '../src/background/tabState';
import type {
  ActiveDownloadJob,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
  VideoPreviewMedia,
} from '../src/shared/types';

function createSessionStorageMock() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
      const out: Record<string, unknown> = {};
      if (keys === undefined || keys === null) {
        for (const [k, v] of data.entries()) out[k] = structuredClone(v);
        return out;
      }
      const keyList = Array.isArray(keys)
        ? keys
        : typeof keys === 'string'
          ? [keys]
          : Object.keys(keys);
      for (const k of keyList) {
        if (data.has(k)) out[k] = structuredClone(data.get(k));
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        data.delete(k);
      }
    }),
  };
}

function createDnrMock() {
  let activeRules: chrome.declarativeNetRequest.Rule[] = [];
  return {
    getActiveRules: () => activeRules,
    getSessionRules: vi.fn(async () => structuredClone(activeRules)),
    updateSessionRules: vi.fn(
      async (options: chrome.declarativeNetRequest.UpdateRuleOptions) => {
        if (options.removeRuleIds?.length) {
          const removeSet = new Set(options.removeRuleIds);
          activeRules = activeRules.filter((r) => !removeSet.has(r.id));
        }
        if (options.addRules?.length) {
          activeRules.push(...structuredClone(options.addRules));
        }
      },
    ),
  };
}

function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    ...overrides,
    id: overrides.id ?? 'item-1',
    tabId: overrides.tabId ?? 10,
    url: overrides.url ?? 'https://cdn.example.com/video.mp4',
    kind: overrides.kind ?? 'direct',
    extension: overrides.extension ?? 'mp4',
    detectedAt: overrides.detectedAt ?? 1000,
    source: overrides.source ?? 'network',
  };
}

function makeHarness(
  opts: {
    hasOffscreenInitially?: boolean;
    omitGetContexts?: boolean;
    search?: (
      query: chrome.downloads.DownloadQuery,
    ) => Promise<chrome.downloads.DownloadItem[]>;
    directProgressPollMs?: number;
  } = {},
) {
  const session = createSessionStorageMock();
  const dnr = createDnrMock();
  const action = { setBadgeText: vi.fn(async () => undefined) };
  const tabState = new TabStateStore({ storage: session, action });
  const jobState = new JobStateStore({ storage: session });
  const headerRules = new HeaderRuleManager({ dnr });

  let offscreenOpen = Boolean(opts.hasOffscreenInitially);
  let nextDownloadId = 100;
  let nextJobSeq = 0;

  const sentMessages: RuntimeMessage[] = [];
  let inspectResponder: (msg: Extract<RuntimeMessage, { type: 'OFFSCREEN_INSPECT_STREAM' }>) => Promise<ManifestInspectionResult> | ManifestInspectionResult = async () => ({
    isLive: false,
    isDrm: false,
    variants: [
      {
        id: 'v-1080',
        label: '1080p',
        height: 1080,
        container: 'ts',
        url: 'https://cdn.example.com/1080.m3u8',
        supported: true,
      },
    ],
  });

  const getContexts = opts.omitGetContexts
    ? undefined
    : vi.fn(async () =>
        offscreenOpen
          ? ([{ contextType: 'OFFSCREEN_DOCUMENT' }] as chrome.runtime.ExtensionContext[])
          : [],
      );

  const hasDocument = vi.fn(async () => offscreenOpen);

  const createDocument = vi.fn(async () => {
    offscreenOpen = true;
  });

  const closeDocument = vi.fn(async () => {
    offscreenOpen = false;
  });

  const sendMessage = vi.fn(async (msg: RuntimeMessage) => {
    sentMessages.push(msg);
    if (msg.type === 'OFFSCREEN_INSPECT_STREAM') {
      return inspectResponder(msg);
    }
    return { ok: true };
  });

  const download = vi.fn(async () => {
    nextDownloadId += 1;
    return nextDownloadId;
  });

  const cancel = vi.fn(async () => undefined);

  const coordinator = new DownloadCoordinator({
    tabState,
    jobState,
    headerRules,
    storage: session,
    runtime: {
      getURL: (p: string) => `chrome-extension://ext-id/${p}`,
      getContexts,
      sendMessage,
    },
    offscreen: {
      createDocument,
      closeDocument,
      hasDocument,
    },
    downloads: {
      download,
      cancel,
      ...(opts.search ? { search: opts.search } : {}),
    },
    ...(opts.directProgressPollMs !== undefined
      ? { directProgressPollMs: opts.directProgressPollMs }
      : {}),
    generateJobId: () => {
      nextJobSeq += 1;
      return `job-${nextJobSeq}`;
    },
  });

  return {
    coordinator,
    tabState,
    jobState,
    headerRules,
    session,
    dnr,
    sentMessages,
    getContexts,
    hasDocument,
    createDocument,
    closeDocument,
    sendMessage,
    download,
    cancel,
    setInspectResponder: (fn: typeof inspectResponder) => {
      inspectResponder = fn;
    },
    isOffscreenOpen: () => offscreenOpen,
    setOffscreenOpen: (value: boolean) => {
      offscreenOpen = value;
    },
  };
}

describe('DownloadCoordinator', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('guards offscreen creation with a single in-flight mutex across concurrent inspections and supports hasDocument fallback', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(1, [
      makeItem({
        id: 'hls-1',
        tabId: 1,
        url: 'https://cdn.example.com/a/master.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
      makeItem({
        id: 'hls-2',
        tabId: 1,
        url: 'https://cdn.example.com/b/master.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
    ]);

    let releaseCreate!: () => void;
    h.createDocument.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCreate = () => {
            h.setOffscreenOpen(true);
            resolve();
          };
        }),
    );

    const p1 = h.coordinator.inspectStream(1, 'hls-1');
    const p2 = h.coordinator.inspectStream(1, 'hls-2');
    await vi.waitFor(() => expect(h.createDocument).toHaveBeenCalledTimes(1));
    releaseCreate();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.variants).toHaveLength(1);
    expect(r2.variants).toHaveLength(1);
    expect(h.createDocument).toHaveBeenCalledTimes(1);

    // Fallback to hasDocument when runtime.getContexts is absent
    const fallbackHarness = makeHarness({ omitGetContexts: true, hasOffscreenInitially: true });
    await fallbackHarness.tabState.addMediaItems(2, [
      makeItem({
        id: 'dash-1',
        tabId: 2,
        url: 'https://cdn.example.com/manifest.mpd',
        kind: 'dash',
        extension: 'mpd',
      }),
    ]);
    await fallbackHarness.coordinator.inspectStream(2, 'dash-1');
    expect(fallbackHarness.hasDocument).toHaveBeenCalled();
    expect(fallbackHarness.createDocument).not.toHaveBeenCalled();
  });

  it('acquires and releases temporary DNR header rules during protected stream inspection', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(3, [
      makeItem({
        id: 'hls-protected',
        tabId: 3,
        url: 'https://protected.example.com/master.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://player.example.com/watch',
        origin: 'https://player.example.com',
      }),
    ]);

    let rulesDuringInspect = 0;
    h.setInspectResponder(async () => {
      rulesDuringInspect = h.dnr.getActiveRules().length;
      return { isLive: false, isDrm: false, variants: [] };
    });

    await h.coordinator.inspectStream(3, 'hls-protected');

    expect(rulesDuringInspect).toBe(1);
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(h.closeDocument).toHaveBeenCalledTimes(1);
  });

  it('starts a direct download with sanitized filename and DNR rules, and cleans up on completion without revoking blob', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(10, [
      makeItem({
        id: 'direct-1',
        tabId: 10,
        url: 'https://cdn.example.com/files/clip.mp4',
        kind: 'direct',
        extension: 'mp4',
        title: '/../../evil\\video:1?*',
        referer: 'https://site.example.com/watch',
        origin: 'https://site.example.com',
      }),
    ]);

    const job = await h.coordinator.startDownload(10, 'direct-1');

    expect(job.downloadId).toBe(101);
    expect(job.ruleIds).toHaveLength(1);
    expect(job.filename.startsWith('/')).toBe(false);
    expect(job.filename.startsWith('\\')).toBe(false);
    expect(job.filename).toBe('....evilvideo1.mp4');
    expect(h.download).toHaveBeenCalledWith({
      url: 'https://cdn.example.com/files/clip.mp4',
      filename: '....evilvideo1.mp4',
    });
    expect(h.dnr.getActiveRules()).toHaveLength(1);
    expect(await h.jobState.getJob(job.jobId)).toBeDefined();

    await h.coordinator.handleDownloadChanged({
      id: 101,
      state: { previous: 'in_progress', current: 'complete' },
    });

    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(job.jobId)).toBeUndefined();
    expect(h.sentMessages.some((m) => m.type === 'OFFSCREEN_REVOKE_BLOB')).toBe(false);
    expect(h.sentMessages).toContainEqual({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress: {
        jobId: job.jobId,
        itemId: 'direct-1',
        tabId: 10,
        status: 'completed',
        percent: 100,
      },
    });
    expect(h.closeDocument).not.toHaveBeenCalled();
  });

  it('releases ruleIds and deletes job when direct chrome.downloads.download rejects immediately', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(10, [
      makeItem({
        id: 'direct-fail',
        tabId: 10,
        url: 'https://cdn.example.com/fail.mp4',
        kind: 'direct',
        extension: 'mp4',
        referer: 'https://site.example.com/',
      }),
    ]);
    h.download.mockRejectedValueOnce(new Error('Network error'));

    await expect(h.coordinator.startDownload(10, 'direct-fail')).rejects.toThrow('Network error');

    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getAllActiveJobs()).toEqual([]);
    expect(
      h.sentMessages.some(
        (m) => m.type === 'DOWNLOAD_PROGRESS' && m.progress.status === 'error',
      ),
    ).toBe(true);
  });

  it('orchestrates HLS/DASH offscreen download, dynamic segment header rules, blob download, and full cleanup on completion', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(7, [
      makeItem({
        id: 'hls-main',
        tabId: 7,
        url: 'https://manifest.example.com/master.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        title: 'Episode 1',
        referer: 'https://watch.example.com/ep1',
        origin: 'https://watch.example.com',
      }),
    ]);

    const job = await h.coordinator.startDownload(7, 'hls-main', 'v-720');
    expect(job.status).toBe('queued');
    expect(job.ruleIds).toHaveLength(1);
    expect(h.createDocument).toHaveBeenCalledTimes(1);
    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_START_DOWNLOAD',
      target: 'offscreen',
      jobId: job.jobId,
      itemId: 'hls-main',
      tabId: 7,
      url: 'https://manifest.example.com/master.m3u8',
      kind: 'hls',
      variantId: 'v-720',
      title: 'Episode 1',
      referer: 'https://watch.example.com/ep1',
      origin: 'https://watch.example.com',
    });

    await h.coordinator.ensureJobHeaderRules(job.jobId, [
      'https://seg-cdn.example.net/seg-1.ts',
    ]);
    const afterRuleJob = await h.jobState.getJob(job.jobId);
    expect(afterRuleJob?.ruleIds).toHaveLength(2);
    expect(h.dnr.getActiveRules()).toHaveLength(2);

    await h.coordinator.handleProgress({
      jobId: job.jobId,
      itemId: 'hls-main',
      tabId: 7,
      status: 'downloading',
      percent: 50,
    });
    expect(await h.jobState.getJob(job.jobId)).toMatchObject({
      status: 'downloading',
      percent: 50,
    });

    await h.coordinator.handleBlobReady(
      job.jobId,
      'blob:chrome-extension://ext-id/1234',
      '/Episode 1.mp4',
    );
    expect(h.download).toHaveBeenCalledWith({
      url: 'blob:chrome-extension://ext-id/1234',
      filename: 'Episode 1.mp4',
    });
    expect(await h.jobState.getJob(job.jobId)).toMatchObject({
      downloadId: 101,
      status: 'saving',
    });

    await h.coordinator.handleDownloadChanged({
      id: 101,
      state: { previous: 'in_progress', current: 'complete' },
    });

    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_REVOKE_BLOB',
      target: 'offscreen',
      jobId: job.jobId,
    });
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(job.jobId)).toBeUndefined();
    expect(h.closeDocument).toHaveBeenCalledTimes(1);
  });

  it('does not close offscreen while another job or inspection is still active', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(8, [
      makeItem({
        id: 'hls-a',
        tabId: 8,
        url: 'https://cdn.example.com/a.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
      makeItem({
        id: 'hls-b',
        tabId: 8,
        url: 'https://cdn.example.com/b.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
      makeItem({
        id: 'hls-c',
        tabId: 8,
        url: 'https://cdn.example.com/c.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
    ]);

    const jobA = await h.coordinator.startDownload(8, 'hls-a');
    const jobB = await h.coordinator.startDownload(8, 'hls-b');

    await h.coordinator.handleBlobReady(jobA.jobId, 'blob:ext/a', 'a.mp4');
    await h.coordinator.handleDownloadChanged({
      id: 101,
      state: { current: 'complete' },
    });
    expect(h.closeDocument).not.toHaveBeenCalled();

    let finishInspect!: (res: ManifestInspectionResult) => void;
    h.setInspectResponder(
      () =>
        new Promise((resolve) => {
          finishInspect = resolve;
        }),
    );
    const inspectPromise = h.coordinator.inspectStream(8, 'hls-c');

    await h.coordinator.handleBlobReady(jobB.jobId, 'blob:ext/b', 'b.mp4');
    await h.coordinator.handleDownloadChanged({
      id: 102,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_FAILED' },
    });
    expect(h.closeDocument).not.toHaveBeenCalled();

    finishInspect({ isLive: false, isDrm: false, variants: [] });
    await inspectPromise;
    expect(h.closeDocument).toHaveBeenCalledTimes(1);
  });

  it('cancels in-flight and saving jobs cleanly and ignores late progress/blob callbacks', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(9, [
      makeItem({
        id: 'hls-cancel',
        tabId: 9,
        url: 'https://cdn.example.com/cancel.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.test/',
      }),
    ]);

    const job = await h.coordinator.startDownload(9, 'hls-cancel');
    await h.coordinator.cancelDownload(job.jobId);

    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_CANCEL_DOWNLOAD',
      target: 'offscreen',
      jobId: job.jobId,
    });
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(job.jobId)).toBeUndefined();
    expect(h.closeDocument).toHaveBeenCalledTimes(1);

    // Late progress/blob after cancellation must not resurrect job
    await h.coordinator.handleProgress({
      jobId: job.jobId,
      itemId: 'hls-cancel',
      tabId: 9,
      status: 'downloading',
      percent: 80,
    });
    await h.coordinator.handleBlobReady(job.jobId, 'blob:ext/late', 'late.mp4');
    expect(await h.jobState.getJob(job.jobId)).toBeUndefined();
    expect(h.download).not.toHaveBeenCalled();
    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_REVOKE_BLOB',
      target: 'offscreen',
      jobId: job.jobId,
    });
  });

  it('recovers and cleans up persisted blob download jobs across service worker restarts', async () => {
    const h = makeHarness({ hasOffscreenInitially: true });
    const persistedRuleIds = await h.headerRules.acquireForUrls({
      urls: ['https://cdn.example.com/seg.ts'],
      referer: 'https://site.example.com/',
    });
    const persistedJob: ActiveDownloadJob = {
      jobId: 'sw-restarted-job',
      itemId: 'item-persisted',
      tabId: 22,
      filename: 'persisted.mp4',
      downloadId: 777,
      ruleIds: persistedRuleIds,
      status: 'saving',
      percent: 95,
    };
    await h.jobState.saveJob(persistedJob);

    // Simulate brand-new DownloadCoordinator after SW restart using same stores
    const restartedCoordinator = new DownloadCoordinator({
      tabState: h.tabState,
      jobState: h.jobState,
      headerRules: h.headerRules,
      runtime: {
        getContexts: h.getContexts,
        sendMessage: h.sendMessage,
      },
      offscreen: {
        createDocument: h.createDocument,
        closeDocument: h.closeDocument,
        hasDocument: h.hasDocument,
      },
      downloads: {
        download: h.download,
        cancel: h.cancel,
      },
    });

    expect(await restartedCoordinator.getTabJobs(22)).toEqual([persistedJob]);

    await restartedCoordinator.handleDownloadChanged({
      id: 777,
      state: { previous: 'in_progress', current: 'complete' },
    });

    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_REVOKE_BLOB',
      target: 'offscreen',
      jobId: 'sw-restarted-job',
    });
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob('sw-restarted-job')).toBeUndefined();
    expect(h.closeDocument).toHaveBeenCalledTimes(1);
  });

  it('cancels saving downloads via chrome.downloads.cancel and cleans up on handleJobError', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(14, [
      makeItem({
        id: 'hls-saving',
        tabId: 14,
        url: 'https://cdn.example.com/saving.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.test/',
      }),
      makeItem({
        id: 'hls-err',
        tabId: 14,
        url: 'https://cdn.example.com/err.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.test/',
      }),
    ]);

    const savingJob = await h.coordinator.startDownload(14, 'hls-saving');
    await h.coordinator.handleBlobReady(savingJob.jobId, 'blob:ext/save', 'save.mp4');
    await h.coordinator.cancelDownload(savingJob.jobId);

    expect(h.cancel).toHaveBeenCalledWith(101);
    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_REVOKE_BLOB',
      target: 'offscreen',
      jobId: savingJob.jobId,
    });
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(h.closeDocument).toHaveBeenCalledTimes(1);

    const errJob = await h.coordinator.startDownload(14, 'hls-err');
    await h.coordinator.handleJobError(errJob.jobId, 'Segment fetch failed');

    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(errJob.jobId)).toBeUndefined();
    expect(h.sentMessages).toContainEqual({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress: {
        jobId: errJob.jobId,
        itemId: 'hls-err',
        tabId: 14,
        status: 'error',
        percent: 0,
        error: 'Segment fetch failed',
      },
    });
    expect(h.closeDocument).toHaveBeenCalledTimes(2);
  });

  it('serializes offscreen close/open so concurrent startStreamDownload or inspectStream never hits a closing document', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(16, [
      makeItem({
        id: 'hls-first',
        tabId: 16,
        url: 'https://cdn.example.com/first.m3u8',
        kind: 'hls',
        extension: 'm3u8',
      }),
      makeItem({
        id: 'hls-second',
        tabId: 16,
        url: 'https://cdn.example.com/second.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.test/',
      }),
    ]);

    const firstJob = await h.coordinator.startDownload(16, 'hls-first');
    await h.coordinator.handleBlobReady(firstJob.jobId, 'blob:ext/1', '1.mp4');

    // Pause getAllActiveJobs inside closeOffscreenIfIdle while second stream starts
    const origGetAllActiveJobs = h.jobState.getAllActiveJobs.bind(h.jobState);
    let releaseGetAll!: () => void;
    vi.spyOn(h.jobState, 'getAllActiveJobs').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseGetAll = resolve;
      });
      return origGetAllActiveJobs();
    });

    // Pause headerRules.acquireForUrls for second stream so it hasn't saved its job yet
    const origAcquire = h.headerRules.acquireForUrls.bind(h.headerRules);
    let releaseAcquire!: () => void;
    vi.spyOn(h.headerRules, 'acquireForUrls').mockImplementationOnce(async (opts) => {
      await new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
      return origAcquire(opts);
    });

    const completeFirst = h.coordinator.handleDownloadChanged({
      id: 101,
      state: { current: 'complete' },
    });
    await vi.waitFor(() => expect(releaseGetAll).toBeTypeOf('function'));

    const startSecond = h.coordinator.startDownload(16, 'hls-second');
    await vi.waitFor(() => expect(releaseAcquire).toBeTypeOf('function'));

    releaseGetAll();
    await completeFirst;
    expect(h.closeDocument).not.toHaveBeenCalled();

    releaseAcquire();
    const secondJob = await startSecond;
    expect(h.isOffscreenOpen()).toBe(true);

    // Pause closeDocument while a new inspectStream begins: ensureOffscreenDocument must wait and recreate
    let releaseClose!: () => void;
    h.closeDocument.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseClose = () => {
            h.setOffscreenOpen(false);
            resolve();
          };
        }),
    );

    const cancelSecond = h.coordinator.cancelDownload(secondJob.jobId);
    await vi.waitFor(() => expect(releaseClose).toBeTypeOf('function'));

    const inspectAfterClose = h.coordinator.inspectStream(16, 'hls-first');
    expect(h.createDocument).toHaveBeenCalledTimes(1);

    releaseClose();
    await cancelSecond;
    await inspectAfterClose;

    expect(h.createDocument).toHaveBeenCalledTimes(2);
  });

  it('re-processes early handleDownloadChanged arriving before saveJob and cancels pending direct downloads on early cancelDownload', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(17, [
      makeItem({
        id: 'hls-fast',
        tabId: 17,
        url: 'https://cdn.example.com/fast.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.test/',
      }),
      makeItem({
        id: 'direct-slow',
        tabId: 17,
        url: 'https://cdn.example.com/slow.mp4',
        kind: 'direct',
        extension: 'mp4',
        referer: 'https://site.test/',
      }),
    ]);

    // Case A: handleDownloadChanged arrives synchronously/early before saveJob persists downloadId
    const fastJob = await h.coordinator.startDownload(17, 'hls-fast');
    const origSaveJob = h.jobState.saveJob.bind(h.jobState);
    let releaseSaveJob!: () => void;
    vi.spyOn(h.jobState, 'saveJob').mockImplementationOnce(async (job) => {
      await new Promise<void>((resolve) => {
        releaseSaveJob = resolve;
      });
      return origSaveJob(job);
    });

    const blobReadyPromise = h.coordinator.handleBlobReady(
      fastJob.jobId,
      'blob:ext/fast',
      'fast.mp4',
    );
    await vi.waitFor(() => expect(releaseSaveJob).toBeTypeOf('function'));

    // Fires while downloadId=101 is not yet saved in JobStateStore
    await h.coordinator.handleDownloadChanged({
      id: 101,
      state: { current: 'complete' },
    });

    releaseSaveJob();
    await blobReadyPromise;

    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_REVOKE_BLOB',
      target: 'offscreen',
      jobId: fastJob.jobId,
    });
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(fastJob.jobId)).toBeUndefined();
    expect(h.closeDocument).toHaveBeenCalledTimes(1);

    // Case B: cancelDownload runs while direct downloads.download() is still pending
    let resolveDirectDownload!: (id: number) => void;
    h.download.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveDirectDownload = resolve;
        }),
    );

    const startDirectPromise = h.coordinator.startDownload(17, 'direct-slow');
    await vi.waitFor(() => expect(resolveDirectDownload).toBeTypeOf('function'));

    const activeDirectJobs = await h.coordinator.getTabJobs(17);
    expect(activeDirectJobs).toHaveLength(1);
    const pendingJobId = activeDirectJobs[0].jobId;

    await h.coordinator.cancelDownload(pendingJobId);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.dnr.getActiveRules()).toHaveLength(0);

    resolveDirectDownload(303);
    await startDirectPromise;

    expect(h.cancel).toHaveBeenCalledWith(303);
    expect(await h.jobState.getJob(pendingJobId)).toBeUndefined();
    expect(
      h.sentMessages.filter(
        (m) => m.type === 'DOWNLOAD_PROGRESS' && m.progress.jobId === pendingJobId,
      ),
    ).toEqual([
      {
        type: 'DOWNLOAD_PROGRESS',
        target: 'popup',
        progress: {
          jobId: pendingJobId,
          itemId: 'direct-slow',
          tabId: 17,
          status: 'cancelled',
          percent: 0,
        },
      },
    ]);
  });

  it('serializes concurrent startDownload calls for the same (tabId, itemId) without duplicate downloads or DNR rules', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(20, [
      makeItem({
        id: 'direct-race',
        tabId: 20,
        url: 'https://cdn.example.com/race.mp4',
        kind: 'direct',
        extension: 'mp4',
        referer: 'https://watch.example.com/',
      }),
    ]);

    const origAcquire = h.headerRules.acquireForUrls.bind(h.headerRules);
    let releaseAcquire!: () => void;
    const acquireSpy = vi
      .spyOn(h.headerRules, 'acquireForUrls')
      .mockImplementationOnce(async (opts) => {
        await new Promise<void>((resolve) => {
          releaseAcquire = resolve;
        });
        return origAcquire(opts);
      });

    const p1 = h.coordinator.startDownload(20, 'direct-race');
    const p2 = h.coordinator.startDownload(20, 'direct-race');

    await vi.waitFor(() => expect(releaseAcquire).toBeTypeOf('function'));
    releaseAcquire();

    const [job1, job2] = await Promise.all([p1, p2]);
    expect(job1.jobId).toBe(job2.jobId);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(h.download).toHaveBeenCalledTimes(1);
    expect(h.dnr.getActiveRules()).toHaveLength(1);
  });

  it('does not dispatch OFFSCREEN_START_DOWNLOAD when cancelDownload runs during ensureOffscreenDocument', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(21, [
      makeItem({
        id: 'hls-race-cancel',
        tabId: 21,
        url: 'https://cdn.example.com/race.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://watch.example.com/',
      }),
    ]);

    let releaseCreate!: () => void;
    h.createDocument.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCreate = () => {
            h.setOffscreenOpen(true);
            resolve();
          };
        }),
    );

    const startPromise = h.coordinator.startDownload(21, 'hls-race-cancel');
    await vi.waitFor(() => expect(releaseCreate).toBeTypeOf('function'));

    const jobs = await h.coordinator.getTabJobs(21);
    expect(jobs).toHaveLength(1);
    const jobId = jobs[0].jobId;

    const cancelPromise = h.coordinator.cancelDownload(jobId);
    releaseCreate();

    const [startedJob] = await Promise.all([startPromise, cancelPromise]);
    expect(startedJob.status).toBe('cancelled');
    expect(
      h.sentMessages.some((m) => m.type === 'OFFSCREEN_START_DOWNLOAD'),
    ).toBe(false);
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(await h.jobState.getJob(jobId)).toBeUndefined();
  });

  it('acquires, extends across hosts, persists in active_preview_rules, and releases preview DNR rules across SW restarts', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(31, [
      makeItem({
        id: 'hls-preview',
        tabId: 31,
        url: 'https://manifest.example.com/master.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://watch.example.com/ep1',
        origin: 'https://watch.example.com',
      }),
    ]);

    const started = await h.coordinator.startPreview(31, 'hls-preview', [
      'https://alt-manifest.example.com/720.m3u8',
    ]);
    expect(started.previewId).toBeTruthy();
    expect(started.ruleIds).toHaveLength(1);
    expect(h.dnr.getActiveRules()).toHaveLength(1);
    expect(h.dnr.getActiveRules()[0].condition.requestDomains).toEqual([
      'manifest.example.com',
      'alt-manifest.example.com',
    ]);
    expect(h.dnr.getActiveRules()[0].action.requestHeaders).toEqual([
      { header: 'Referer', operation: 'set', value: 'https://watch.example.com/ep1' },
      { header: 'Origin', operation: 'set', value: 'https://watch.example.com' },
    ]);

    const persisted = h.session.data.get('active_preview_rules') as Record<
      string,
      { itemUrls: string[]; referer?: string; origin?: string; ruleIds: number[] }
    >;
    expect(persisted[started.previewId]).toMatchObject({
      referer: 'https://watch.example.com/ep1',
      origin: 'https://watch.example.com',
      ruleIds: started.ruleIds,
    });
    expect(persisted[started.previewId].itemUrls).toEqual(
      expect.arrayContaining([
        'https://manifest.example.com/master.m3u8',
        'https://alt-manifest.example.com/720.m3u8',
      ]),
    );

    // Same-host segment URL must NOT acquire redundant DNR rules
    await h.coordinator.ensurePreviewHeaderRules(started.previewId, [
      'https://manifest.example.com/seg-1.ts',
    ]);
    expect(h.dnr.getActiveRules()).toHaveLength(1);

    // Simulate SW restart: brand-new DownloadCoordinator & HeaderRuleManager sharing session storage and DNR
    const restartedCoordinator = new DownloadCoordinator({
      tabState: h.tabState,
      jobState: h.jobState,
      headerRules: new HeaderRuleManager({ dnr: h.dnr }),
      storage: h.session,
      runtime: {
        getContexts: h.getContexts,
        sendMessage: h.sendMessage,
      },
      offscreen: {
        createDocument: h.createDocument,
        closeDocument: h.closeDocument,
        hasDocument: h.hasDocument,
      },
      downloads: {
        download: h.download,
        cancel: h.cancel,
      },
    });

    await restartedCoordinator.ensurePreviewHeaderRules(started.previewId, [
      'https://seg-cdn.example.net/seg-1.ts',
      'https://seg-cdn.example.net/seg-2.ts',
    ]);
    expect(h.dnr.getActiveRules()).toHaveLength(2);
    expect(h.dnr.getActiveRules()[1].condition.requestDomains).toEqual([
      'seg-cdn.example.net',
    ]);
    expect(h.dnr.getActiveRules()[1].action.requestHeaders).toEqual([
      { header: 'Referer', operation: 'set', value: 'https://watch.example.com/ep1' },
      { header: 'Origin', operation: 'set', value: 'https://watch.example.com' },
    ]);

    await restartedCoordinator.stopPreview(started.previewId);
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    const remaining = h.session.data.get('active_preview_rules') as
      | Record<string, unknown>
      | undefined;
    expect(remaining?.[started.previewId]).toBeUndefined();
  });

  it('handles missing or headerless items in startPreview and releases all active previews in stopAllPreviews', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(32, [
      makeItem({
        id: 'no-headers',
        tabId: 32,
        url: 'https://public.example.com/video.mp4',
        kind: 'direct',
        extension: 'mp4',
      }),
      makeItem({
        id: 'with-headers-1',
        tabId: 32,
        url: 'https://cdn-a.example.com/a.m3u8',
        kind: 'hls',
        extension: 'm3u8',
        referer: 'https://site.example.com/a',
      }),
      makeItem({
        id: 'with-headers-2',
        tabId: 32,
        url: 'https://cdn-b.example.com/b.mp4',
        kind: 'direct',
        extension: 'mp4',
        origin: 'https://site.example.com',
      }),
    ]);

    const missing = await h.coordinator.startPreview(32, 'missing-item');
    expect(missing.previewId).toBeTruthy();
    expect(missing.ruleIds).toEqual([]);
    expect(h.dnr.getActiveRules()).toHaveLength(0);

    const headerless = await h.coordinator.startPreview(32, 'no-headers');
    expect(headerless.previewId).toBeTruthy();
    expect(headerless.ruleIds).toEqual([]);
    await h.coordinator.ensurePreviewHeaderRules(headerless.previewId, [
      'https://other.example.com/seg.ts',
    ]);
    expect(h.dnr.getActiveRules()).toHaveLength(0);

    const p1 = await h.coordinator.startPreview(32, 'with-headers-1');
    await h.coordinator.ensurePreviewHeaderRules(p1.previewId, [
      'https://cdn-a2.example.net/seg.ts',
    ]);

    // Pause acquireForUrls on p2 to ensure stopAllPreviews serializes and leaks zero rules
    const origAcquire = h.headerRules.acquireForUrls.bind(h.headerRules);
    let releaseAcquire!: () => void;
    vi.spyOn(h.headerRules, 'acquireForUrls').mockImplementationOnce(async (opts) => {
      await new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
      return origAcquire(opts);
    });

    const p2Promise = h.coordinator.startPreview(32, 'with-headers-2');
    await vi.waitFor(() => expect(releaseAcquire).toBeTypeOf('function'));

    const stopAllPromise = h.coordinator.stopAllPreviews();
    releaseAcquire();
    await Promise.all([p2Promise, stopAllPromise]);

    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(h.session.data.get('active_preview_rules')).toBeUndefined();
  });

  it('serializes stopAllPreviews behind startPreview when tabState.getTabItems is deferred and leaves zero DNR rules', async () => {
    const h = makeHarness();
    const item = makeItem({
      id: 'deferred-preview',
      tabId: 33,
      url: 'https://cdn.example.com/deferred.m3u8',
      kind: 'hls',
      extension: 'm3u8',
      referer: 'https://site.example.com/watch',
      origin: 'https://site.example.com',
    });
    await h.tabState.addMediaItems(33, [item]);

    let releaseGetTabItems!: () => void;
    const getTabItemsEntered = new Promise<void>((resolve) => {
      const origGetTabItems = h.tabState.getTabItems.bind(h.tabState);
      vi.spyOn(h.tabState, 'getTabItems').mockImplementationOnce(async (tabId) => {
        resolve();
        await new Promise<void>((r) => {
          releaseGetTabItems = r;
        });
        return origGetTabItems(tabId);
      });
    });

    const startPromise = h.coordinator.startPreview(33, 'deferred-preview');
    await getTabItemsEntered;

    const stopAllPromise = h.coordinator.stopAllPreviews();
    await Promise.resolve();
    releaseGetTabItems();

    await Promise.all([startPromise, stopAllPromise]);

    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(h.session.data.get('active_preview_rules')).toBeUndefined();
  });

  it('tolerates null or malformed entries in active_preview_rules during stopAllPreviews', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(34, [
      makeItem({
        id: 'valid-preview',
        tabId: 34,
        url: 'https://cdn.example.com/valid.mp4',
        kind: 'direct',
        extension: 'mp4',
        referer: 'https://site.example.com/watch',
      }),
    ]);

    const started = await h.coordinator.startPreview(34, 'valid-preview');
    const map = h.session.data.get('active_preview_rules') as Record<string, unknown>;
    h.session.data.set('active_preview_rules', {
      ...map,
      corruptNull: null,
      corruptPrimitive: 'invalid',
      corruptMissingIds: { itemUrls: ['https://cdn.example.com/x.mp4'] },
    });

    await expect(h.coordinator.stopAllPreviews()).resolves.toBeUndefined();
    expect(started.ruleIds).toHaveLength(1);
    expect(h.dnr.getActiveRules()).toHaveLength(0);
    expect(h.session.data.get('active_preview_rules')).toBeUndefined();
  });

  it('polls live progress via downloads.search for direct downloads, deduplicates unchanged ticks, and stops polling on complete', async () => {
    vi.useFakeTimers();
    let h: ReturnType<typeof makeHarness> | undefined;
    try {
      const search = vi.fn(async () => [
        {
          id: 101,
          state: 'in_progress',
          bytesReceived: 15_728_640,
          totalBytes: 31_457_280,
          url: 'https://cdn.example.com/movie.mp4',
        } as chrome.downloads.DownloadItem,
      ]);

      h = makeHarness({ search, directProgressPollMs: 400 });
      await h.tabState.addMediaItems(50, [
        makeItem({
          id: 'direct-poll-1',
          tabId: 50,
          url: 'https://cdn.example.com/movie.mp4',
          kind: 'direct',
          extension: 'mp4',
        }),
      ]);

      const job = await h.coordinator.startDownload(50, 'direct-poll-1');
      expect(job.downloadId).toBe(101);
      expect(search).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(400);
      expect(search).toHaveBeenCalledWith({ id: 101 });
      expect(search).toHaveBeenCalledTimes(1);

      const progressMessagesAfterTick1 = h.sentMessages.filter(
        (m) => m.type === 'DOWNLOAD_PROGRESS' && m.progress.jobId === job.jobId,
      );
      expect(progressMessagesAfterTick1).toContainEqual({
        type: 'DOWNLOAD_PROGRESS',
        target: 'popup',
        progress: {
          jobId: job.jobId,
          itemId: 'direct-poll-1',
          tabId: 50,
          status: 'downloading',
          percent: 50,
          detail: '15.0 / 30.0 MB',
        },
      });
      expect(await h.jobState.getJob(job.jobId)).toMatchObject({
        percent: 50,
        detail: '15.0 / 30.0 MB',
      });

      // Unchanged bytes on next poll should NOT emit duplicate DOWNLOAD_PROGRESS
      await vi.advanceTimersByTimeAsync(400);
      expect(search).toHaveBeenCalledTimes(2);
      const progressMessagesAfterTick2 = h.sentMessages.filter(
        (m) => m.type === 'DOWNLOAD_PROGRESS' && m.progress.jobId === job.jobId,
      );
      expect(progressMessagesAfterTick2).toHaveLength(progressMessagesAfterTick1.length);

      // Unknown totalBytes falls back to "<received> MB" and preserves percent
      search.mockResolvedValueOnce([
        {
          id: 101,
          state: 'in_progress',
          bytesReceived: 13_002_342,
          totalBytes: -1,
          url: 'https://cdn.example.com/movie.mp4',
        } as chrome.downloads.DownloadItem,
      ]);
      await vi.advanceTimersByTimeAsync(400);
      expect(await h.jobState.getJob(job.jobId)).toMatchObject({
        percent: 50,
        detail: '12.4 MB',
      });

      await h.coordinator.handleDownloadChanged({
        id: 101,
        state: { previous: 'in_progress', current: 'complete' },
      });

      const callsAtCompletion = search.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1200);
      expect(search).toHaveBeenCalledTimes(callsAtCompletion);
    } finally {
      vi.useRealTimers();
      h?.coordinator.dispose();
    }
  });

  it('returns fresh direct download MB and percent immediately from getTabJobs via downloads.search', async () => {
    vi.useFakeTimers();
    let h: ReturnType<typeof makeHarness> | undefined;
    let restartedCoordinator: DownloadCoordinator | undefined;
    try {
      const search = vi.fn(async () => [
        {
          id: 101,
          state: 'in_progress',
          bytesReceived: 15_728_640,
          totalBytes: 31_457_280,
          url: 'https://cdn.example.com/live-size.mp4',
        } as chrome.downloads.DownloadItem,
      ]);

      h = makeHarness({ search, directProgressPollMs: 400 });
      await h.tabState.addMediaItems(51, [
        makeItem({
          id: 'direct-popup-reopen',
          tabId: 51,
          url: 'https://cdn.example.com/live-size.mp4',
          kind: 'direct',
          extension: 'mp4',
        }),
      ]);

      const job = await h.coordinator.startDownload(51, 'direct-popup-reopen');
      const jobs = await h.coordinator.getTabJobs(51);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        jobId: job.jobId,
        percent: 50,
        detail: '15.0 / 30.0 MB',
      });

      // Simulated SW restart: persisted direct job with downloadId should also refresh & resume polling
      h.coordinator.dispose();
      search.mockResolvedValueOnce([
        {
          id: 101,
          state: 'in_progress',
          bytesReceived: 23_592_960,
          totalBytes: 31_457_280,
          url: 'https://cdn.example.com/live-size.mp4',
        } as chrome.downloads.DownloadItem,
      ]);

      restartedCoordinator = new DownloadCoordinator({
        tabState: h.tabState,
        jobState: h.jobState,
        headerRules: h.headerRules,
        storage: h.session,
        runtime: {
          getContexts: h.getContexts,
          sendMessage: h.sendMessage,
        },
        offscreen: {
          createDocument: h.createDocument,
          closeDocument: h.closeDocument,
          hasDocument: h.hasDocument,
        },
        downloads: {
          download: h.download,
          cancel: h.cancel,
          search,
        },
        directProgressPollMs: 400,
      });

      const refreshed = await restartedCoordinator.getTabJobs(51);
      expect(refreshed[0]).toMatchObject({
        jobId: job.jobId,
        percent: 75,
        detail: '22.5 / 30.0 MB',
      });
    } finally {
      vi.useRealTimers();
      restartedCoordinator?.dispose();
      h?.coordinator.dispose();
    }
  });

  it('triggers handleDownloadChanged cleanup when downloads.search observes complete or interrupted state', async () => {
    vi.useFakeTimers();
    let h: ReturnType<typeof makeHarness> | undefined;
    try {
      const search = vi.fn(async (query: chrome.downloads.DownloadQuery) => {
        if (query.id === 101) {
          return [
            {
              id: 101,
              state: 'complete',
              bytesReceived: 31_457_280,
              totalBytes: 31_457_280,
              url: 'https://cdn.example.com/missed-complete.mp4',
            } as chrome.downloads.DownloadItem,
          ];
        }
        return [
          {
            id: 102,
            state: 'interrupted',
            error: 'NETWORK_FAILED',
            bytesReceived: 1_048_576,
            totalBytes: 10_485_760,
            url: 'https://cdn.example.com/missed-err.mp4',
          } as chrome.downloads.DownloadItem,
        ];
      });

      h = makeHarness({ search, directProgressPollMs: 400 });
      await h.tabState.addMediaItems(52, [
        makeItem({
          id: 'direct-missed-complete',
          tabId: 52,
          url: 'https://cdn.example.com/missed-complete.mp4',
          kind: 'direct',
          extension: 'mp4',
          referer: 'https://watch.example.com/',
        }),
        makeItem({
          id: 'direct-missed-err',
          tabId: 52,
          url: 'https://cdn.example.com/missed-err.mp4',
          kind: 'direct',
          extension: 'mp4',
          referer: 'https://watch.example.com/',
        }),
      ]);

      const job1 = await h.coordinator.startDownload(52, 'direct-missed-complete');
      expect(h.dnr.getActiveRules()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(400);
      expect(h.dnr.getActiveRules()).toHaveLength(0);
      expect(await h.jobState.getJob(job1.jobId)).toBeUndefined();
      expect(h.sentMessages).toContainEqual({
        type: 'DOWNLOAD_PROGRESS',
        target: 'popup',
        progress: {
          jobId: job1.jobId,
          itemId: 'direct-missed-complete',
          tabId: 52,
          status: 'completed',
          percent: 100,
        },
      });

      const callsAfterComplete = search.mock.calls.length;
      await vi.advanceTimersByTimeAsync(800);
      expect(search).toHaveBeenCalledTimes(callsAfterComplete);

      const job2 = await h.coordinator.startDownload(52, 'direct-missed-err');
      expect(h.dnr.getActiveRules()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(400);
      expect(h.dnr.getActiveRules()).toHaveLength(0);
      expect(await h.jobState.getJob(job2.jobId)).toBeUndefined();
      expect(h.sentMessages).toContainEqual({
        type: 'DOWNLOAD_PROGRESS',
        target: 'popup',
        progress: {
          jobId: job2.jobId,
          itemId: 'direct-missed-err',
          tabId: 52,
          status: 'error',
          percent: 0,
          error: 'Download interrupted: NETWORK_FAILED',
        },
      });
    } finally {
      vi.useRealTimers();
      h?.coordinator.dispose();
    }
  });

  it('inspects youtube items without network fetch and handles both muxed direct and paired adaptive offscreen YouTube downloads', async () => {
    const h = makeHarness();
    await h.tabState.addMediaItems(60, [
      makeItem({
        id: 'yt:vid1',
        tabId: 60,
        url: 'https://www.youtube.com/watch?v=vid1',
        kind: 'youtube',
        extension: 'mp4',
        title: 'YT Demo',
        durationSeconds: 245,
        referer: 'https://www.youtube.com/',
        origin: 'https://www.youtube.com',
        cipheredOnly: false,
        youtubeVariants: [
          {
            id: 'yt-adaptive-137',
            label: '1080p MP4',
            height: 1080,
            container: 'fmp4',
            url: 'https://rr1.googlevideo.com/v1080',
            audioUrl: 'https://rr1.googlevideo.com/a140',
            hasAudio: true,
            supported: true,
          },
          {
            id: 'yt-muxed-18',
            label: '360p MP4',
            height: 360,
            container: 'fmp4',
            url: 'https://rr1.googlevideo.com/v360',
            hasAudio: true,
            supported: true,
          },
        ],
      }),
      makeItem({
        id: 'yt:ciphered',
        tabId: 60,
        url: 'https://www.youtube.com/watch?v=ciphered',
        kind: 'youtube',
        extension: 'mp4',
        title: 'YT Ciphered',
        cipheredOnly: true,
        youtubeVariants: [],
      }),
    ]);

    const inspectValid = await h.coordinator.inspectStream(60, 'yt:vid1');
    expect(inspectValid).toEqual({
      isLive: false,
      isDrm: false,
      durationSeconds: 245,
      variants: expect.arrayContaining([
        expect.objectContaining({ id: 'yt-adaptive-137' }),
        expect.objectContaining({ id: 'yt-muxed-18' }),
      ]),
    });
    expect(h.createDocument).not.toHaveBeenCalled();

    const inspectCiphered = await h.coordinator.inspectStream(60, 'yt:ciphered');
    expect(inspectCiphered).toEqual({
      isLive: false,
      isDrm: false,
      variants: [],
      error:
        'YouTube encrypted this stream (signatureCipher); pure-browser download without yt-dlp is unavailable for this video.',
    });

    // Muxed variant downloads directly via chrome.downloads.download
    const muxedJob = await h.coordinator.startDownload(60, 'yt:vid1', 'yt-muxed-18');
    expect(h.download).toHaveBeenCalledWith({
      url: 'https://rr1.googlevideo.com/v360',
      filename: 'YT Demo.mp4',
    });
    expect(h.createDocument).not.toHaveBeenCalled();
    await h.coordinator.handleDownloadChanged({
      id: muxedJob.downloadId!,
      state: { current: 'complete' },
    });

    // Paired adaptive variant dispatches OFFSCREEN_START_DOWNLOAD with kind: 'youtube' and variants
    const pairedJob = await h.coordinator.startDownload(60, 'yt:vid1', 'yt-adaptive-137');
    expect(pairedJob.status).toBe('queued');
    expect(h.createDocument).toHaveBeenCalledTimes(1);
    expect(h.sentMessages).toContainEqual({
      type: 'OFFSCREEN_START_DOWNLOAD',
      target: 'offscreen',
      jobId: pairedJob.jobId,
      itemId: 'yt:vid1',
      tabId: 60,
      url: 'https://www.youtube.com/watch?v=vid1',
      kind: 'youtube',
      variantId: 'yt-adaptive-137',
      variants: expect.arrayContaining([
        expect.objectContaining({ id: 'yt-adaptive-137' }),
        expect.objectContaining({ id: 'yt-muxed-18' }),
      ]),
      title: 'YT Demo',
      referer: 'https://www.youtube.com/',
      origin: 'https://www.youtube.com',
    });
  });
});

describe('background/index wiring', () => {
  it('registers webRequest extraHeaders, ignores hash-only tab updates, routes background messages, and clears on tab removal', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    const listeners: {
      beforeSendHeaders?: (...args: unknown[]) => void;
      headersReceived?: (...args: unknown[]) => void;
      errorOccurred?: (...args: unknown[]) => void;
      tabRemoved?: (tabId: number) => void;
      tabUpdated?: (
        tabId: number,
        changeInfo: { url?: string; title?: string },
        tab: chrome.tabs.Tab,
      ) => void;
      tabActivated?: (activeInfo: { tabId: number }) => void;
      downloadChanged?: (delta: chrome.downloads.DownloadDelta) => void;
      message?: (
        msg: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (res?: unknown) => void,
      ) => boolean;
    } = {};

    const addBeforeSendHeaders = vi.fn((fn) => {
      listeners.beforeSendHeaders = fn;
    });
    const addHeadersReceived = vi.fn((fn) => {
      listeners.headersReceived = fn;
    });
    const sendMessage = vi.fn(async () => undefined);

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: addBeforeSendHeaders },
        onHeadersReceived: { addListener: addHeadersReceived },
        onErrorOccurred: {
          addListener: vi.fn((fn) => {
            listeners.errorOccurred = fn;
          }),
        },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://watch.example.com/v' })),
        onRemoved: {
          addListener: vi.fn((fn) => {
            listeners.tabRemoved = fn;
          }),
        },
        onUpdated: {
          addListener: vi.fn((fn) => {
            listeners.tabUpdated = fn;
          }),
        },
        onActivated: {
          addListener: vi.fn((fn) => {
            listeners.tabActivated = fn;
          }),
        },
      },
      downloads: {
        download: vi.fn(async () => 404),
        cancel: vi.fn(async () => undefined),
        onChanged: {
          addListener: vi.fn((fn) => {
            listeners.downloadChanged = fn;
          }),
        },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-test-id',
        getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage,
        onMessage: {
          addListener: vi.fn((fn) => {
            listeners.message = fn;
          }),
        },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    expect(addBeforeSendHeaders).toHaveBeenCalledWith(
      expect.any(Function),
      { urls: ['<all_urls>'] },
      ['requestHeaders', 'extraHeaders'],
    );
    expect(addHeadersReceived).toHaveBeenCalledWith(
      expect.any(Function),
      { urls: ['<all_urls>'] },
      ['responseHeaders'],
    );

    // Unrelated target must return false without calling sendResponse
    const ignoredSendResponse = vi.fn();
    const keptOpen = listeners.message!(
      { type: 'DOWNLOAD_PROGRESS', target: 'popup', progress: {} },
      {},
      ignoredSendResponse,
    );
    expect(keptOpen).toBe(false);
    expect(ignoredSendResponse).not.toHaveBeenCalled();

    // PAGE_MEDIA_FOUND classifies http media URLs and records tab URL
    const pageFoundRes = vi.fn();
    listeners.message!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: ['https://cdn.example.com/clip.mp4', 'https://cdn.example.com/seg-1.ts'],
        title: 'Watch Page',
      },
      { tab: { id: 15, url: 'https://watch.example.com/video' } as chrome.tabs.Tab },
      pageFoundRes,
    );

    await vi.waitFor(async () => {
      const getStateRes = vi.fn();
      const asyncFlag = listeners.message!(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 15 },
        {},
        getStateRes,
      );
      expect(asyncFlag).toBe(true);
      await vi.waitFor(() => expect(getStateRes).toHaveBeenCalled());
      const state = getStateRes.mock.calls[0][0] as { items: MediaItem[]; jobs: ActiveDownloadJob[] };
      expect(state.items).toHaveLength(1);
      expect(state.items[0].url).toBe('https://cdn.example.com/clip.mp4');
    });

    // Hash-only URL change must NOT clear tab state
    listeners.tabUpdated!(
      15,
      { url: 'https://watch.example.com/video#t=30' },
      { id: 15, url: 'https://watch.example.com/video#t=30' } as chrome.tabs.Tab,
    );
    await new Promise((r) => setTimeout(r, 10));
    const afterHashRes = vi.fn();
    listeners.message!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 15 },
      {},
      afterHashRes,
    );
    await vi.waitFor(() => expect(afterHashRes).toHaveBeenCalled());
    expect((afterHashRes.mock.calls[0][0] as { items: MediaItem[] }).items).toHaveLength(1);

    // Non-hash URL change MUST clear tab state
    listeners.tabUpdated!(
      15,
      { url: 'https://watch.example.com/another-video' },
      { id: 15, url: 'https://watch.example.com/another-video' } as chrome.tabs.Tab,
    );
    await vi.waitFor(async () => {
      const afterNavRes = vi.fn();
      listeners.message!(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 15 },
        {},
        afterNavRes,
      );
      await vi.waitFor(() => expect(afterNavRes).toHaveBeenCalled());
      expect((afterNavRes.mock.calls[0][0] as { items: MediaItem[] }).items).toEqual([]);
    });

    // Add item again and verify tabs.onRemoved clears it
    listeners.message!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: ['https://cdn.example.com/clip2.mp4'],
        title: 'Clip 2',
      },
      { tab: { id: 15, url: 'https://watch.example.com/another-video' } as chrome.tabs.Tab },
      vi.fn(),
    );
    await vi.waitFor(async () => {
      const checkRes = vi.fn();
      listeners.message!(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 15 },
        {},
        checkRes,
      );
      await vi.waitFor(() => expect(checkRes).toHaveBeenCalled());
      expect((checkRes.mock.calls[0][0] as { items: MediaItem[] }).items).toHaveLength(1);
    });

    listeners.tabRemoved!(15);
    await vi.waitFor(async () => {
      const afterCloseRes = vi.fn();
      listeners.message!(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 15 },
        {},
        afterCloseRes,
      );
      await vi.waitFor(() => expect(afterCloseRes).toHaveBeenCalled());
      expect((afterCloseRes.mock.calls[0][0] as { items: MediaItem[] }).items).toEqual([]);
    });
  });

  it('preserves sniffed tab media across hash-only tabs.onUpdated after simulated SW restart', async () => {
    const sharedSession = createSessionStorageMock();

    function createChromeInstance() {
      const dnr = createDnrMock();
      const listeners: {
        beforeSendHeaders?: (details: chrome.webRequest.OnBeforeSendHeadersDetails) => void;
        headersReceived?: (details: chrome.webRequest.OnHeadersReceivedDetails) => void;
        tabUpdated?: (
          tabId: number,
          changeInfo: { url?: string; title?: string },
          tab: chrome.tabs.Tab,
        ) => void;
        message?: (
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean;
      } = {};

      const api = {
        storage: { session: sharedSession },
        action: { setBadgeText: vi.fn(async () => undefined) },
        declarativeNetRequest: dnr,
        webRequest: {
          onBeforeSendHeaders: {
            addListener: vi.fn((fn) => {
              listeners.beforeSendHeaders = fn;
            }),
          },
          onHeadersReceived: {
            addListener: vi.fn((fn) => {
              listeners.headersReceived = fn;
            }),
          },
          onErrorOccurred: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async (id: number) => ({
            id,
            url: 'https://watch.example.com/episode?id=7',
          })),
          onRemoved: { addListener: vi.fn() },
          onUpdated: {
            addListener: vi.fn((fn) => {
              listeners.tabUpdated = fn;
            }),
          },
          onActivated: { addListener: vi.fn() },
        },
        downloads: {
          download: vi.fn(async () => 1),
          cancel: vi.fn(async () => undefined),
          onChanged: { addListener: vi.fn() },
        },
        offscreen: {
          createDocument: vi.fn(async () => undefined),
          closeDocument: vi.fn(async () => undefined),
          hasDocument: vi.fn(async () => false),
        },
        runtime: {
          id: 'ext-restart-test',
          getURL: (p: string) => `chrome-extension://ext-restart-test/${p}`,
          getContexts: vi.fn(async () => []),
          sendMessage: vi.fn(async () => undefined),
          onMessage: {
            addListener: vi.fn((fn) => {
              listeners.message = fn;
            }),
          },
        },
      };

      setupBackground(api as unknown as typeof chrome);
      return { api, listeners };
    }

    // Instance 1 sniffs media via webRequest before any tabs.onUpdated fires
    const sw1 = createChromeInstance();
    sw1.listeners.beforeSendHeaders!({
      requestId: 'req-bg-1',
      url: 'https://cdn.example.com/episode-7.m3u8',
      method: 'GET',
      frameId: 0,
      parentFrameId: -1,
      tabId: 25,
      type: 'xmlhttprequest',
      timeStamp: 1700000001000,
      requestHeaders: [{ name: 'Referer', value: 'https://watch.example.com/episode?id=7' }],
    } as chrome.webRequest.OnBeforeSendHeadersDetails);

    sw1.listeners.headersReceived!({
      requestId: 'req-bg-1',
      url: 'https://cdn.example.com/episode-7.m3u8',
      method: 'GET',
      frameId: 0,
      parentFrameId: -1,
      tabId: 25,
      type: 'xmlhttprequest',
      timeStamp: 1700000001100,
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [
        { name: 'Content-Type', value: 'application/vnd.apple.mpegurl' },
      ],
    } as chrome.webRequest.OnHeadersReceivedDetails);

    await vi.waitFor(async () => {
      const state = await new TabStateStore({ storage: sharedSession }).getTabBaseUrl(25);
      expect(state).toBe('https://watch.example.com/episode?id=7');
    });

    // Simulate SW restart: brand-new setupBackground sharing the same chrome.storage.session
    const sw2 = createChromeInstance();

    // Hash-only update wakes SW2 and MUST NOT wipe sniffed media
    sw2.listeners.tabUpdated!(
      25,
      { url: 'https://watch.example.com/episode?id=7#t=120' },
      { id: 25, url: 'https://watch.example.com/episode?id=7#t=120' } as chrome.tabs.Tab,
    );
    await new Promise((r) => setTimeout(r, 15));

    const getRes = vi.fn();
    sw2.listeners.message!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 25 },
      {},
      getRes,
    );
    await vi.waitFor(() => expect(getRes).toHaveBeenCalled());
    expect((getRes.mock.calls[0][0] as { items: MediaItem[] }).items).toHaveLength(1);

    // Real URL navigation DOES clear tab media
    sw2.listeners.tabUpdated!(
      25,
      { url: 'https://watch.example.com/episode?id=8' },
      { id: 25, url: 'https://watch.example.com/episode?id=8' } as chrome.tabs.Tab,
    );
    await vi.waitFor(async () => {
      const checkRes = vi.fn();
      sw2.listeners.message!(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 25 },
        {},
        checkRes,
      );
      await vi.waitFor(() => expect(checkRes).toHaveBeenCalled());
      expect((checkRes.mock.calls[0][0] as { items: MediaItem[] }).items).toEqual([]);
    });
  });

  it('calls sendResponse({ ok: false, error }) when storage/state operations fail in onMessage handlers and swallows top-level listener rejections', async () => {
    const session = createSessionStorageMock();
    session.get.mockRejectedValue(new Error('Storage failure'));
    session.set.mockRejectedValue(new Error('Storage failure'));
    session.remove.mockRejectedValue(new Error('Storage failure'));

    const listeners: {
      headersReceived?: (details: chrome.webRequest.OnHeadersReceivedDetails) => void;
      tabRemoved?: (tabId: number) => void;
      tabUpdated?: (
        tabId: number,
        changeInfo: { url?: string; title?: string },
        tab: chrome.tabs.Tab,
      ) => void;
      tabActivated?: (activeInfo: { tabId: number }) => void;
      downloadChanged?: (delta: chrome.downloads.DownloadDelta) => void;
      message?: (
        msg: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (res?: unknown) => void,
      ) => boolean;
    } = {};

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: createDnrMock(),
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: {
          addListener: vi.fn((fn) => {
            listeners.headersReceived = fn;
          }),
        },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async () => ({ id: 30, url: 'https://watch.example.com/' })),
        onRemoved: {
          addListener: vi.fn((fn) => {
            listeners.tabRemoved = fn;
          }),
        },
        onUpdated: {
          addListener: vi.fn((fn) => {
            listeners.tabUpdated = fn;
          }),
        },
        onActivated: {
          addListener: vi.fn((fn) => {
            listeners.tabActivated = fn;
          }),
        },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: {
          addListener: vi.fn((fn) => {
            listeners.downloadChanged = fn;
          }),
        },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-fail-test',
        getURL: (p: string) => `chrome-extension://ext-fail-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onMessage: {
          addListener: vi.fn((fn) => {
            listeners.message = fn;
          }),
        },
      },
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      setupBackground(fakeChrome as unknown as typeof chrome);

      const cases: Array<{
        msg: RuntimeMessage;
        sender: chrome.runtime.MessageSender;
      }> = [
        {
          msg: {
            type: 'PAGE_MEDIA_FOUND',
            target: 'background',
            urls: ['https://cdn.example.com/a.mp4'],
            title: 'Test',
          },
          sender: { tab: { id: 30, url: 'https://watch.example.com/' } as chrome.tabs.Tab },
        },
        {
          msg: {
            type: 'PAGE_TITLE_UPDATED',
            target: 'background',
            title: 'Updated Title',
          },
          sender: { tab: { id: 30, url: 'https://watch.example.com/' } as chrome.tabs.Tab },
        },
        {
          msg: { type: 'GET_TAB_STATE', target: 'background', tabId: 30 },
          sender: {},
        },
        {
          msg: { type: 'CLEAR_TAB_STATE', target: 'background', tabId: 30 },
          sender: {},
        },
        {
          msg: {
            type: 'OFFSCREEN_PROGRESS',
            target: 'background',
            progress: {
              jobId: 'job-err',
              itemId: 'item-err',
              tabId: 30,
              status: 'downloading',
              percent: 10,
            },
          },
          sender: {},
        },
        {
          msg: {
            type: 'PAGE_PREVIEW_UPDATED',
            target: 'background',
            pagePreview: { thumbnailDataUrl: 'data:image/jpeg;base64,err' },
          },
          sender: { tab: { id: 30, url: 'https://watch.example.com/' } as chrome.tabs.Tab },
        },
        {
          msg: {
            type: 'START_PREVIEW',
            target: 'background',
            tabId: 30,
            itemId: 'item-err',
          },
          sender: {},
        },
        {
          msg: {
            type: 'ENSURE_PREVIEW_HEADER_RULES',
            target: 'background',
            previewId: 'prev-err',
            urls: ['https://cdn.example.com/seg.ts'],
          },
          sender: {},
        },
        {
          msg: {
            type: 'STOP_PREVIEW',
            target: 'background',
            previewId: 'prev-err',
          },
          sender: {},
        },
      ];

      for (const { msg, sender } of cases) {
        const res = vi.fn();
        const isAsync = listeners.message!(msg, sender, res);
        expect(isAsync).toBe(true);
        await vi.waitFor(() => expect(res).toHaveBeenCalledTimes(1));
        expect(res).toHaveBeenCalledWith({ ok: false, error: 'Storage failure' });
      }

      // Exercise top-level event listeners under failing storage
      listeners.headersReceived!({
        requestId: 'req-fail',
        url: 'https://cdn.example.com/v.mp4',
        method: 'GET',
        frameId: 0,
        parentFrameId: -1,
        tabId: 30,
        type: 'media',
        timeStamp: 1700000002000,
        statusCode: 200,
        statusLine: 'HTTP/1.1 200 OK',
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
      } as chrome.webRequest.OnHeadersReceivedDetails);
      listeners.tabRemoved!(30);
      listeners.tabUpdated!(
        30,
        { title: 'New Title', url: 'https://watch.example.com/next' },
        { id: 30 } as chrome.tabs.Tab,
      );
      listeners.tabActivated!({ tabId: 30 });
      listeners.downloadChanged!({ id: 999, state: { current: 'complete' } });

      await new Promise((r) => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('stores item thumbnails and tab preview from PAGE_MEDIA_FOUND and PAGE_PREVIEW_UPDATED, returning preview in GET_TAB_STATE', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    let onMessageListener:
      | ((
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean)
      | undefined;
    const runtimeMessages: RuntimeMessage[] = [];

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://watch.example.com/v1' })),
        sendMessage: vi.fn(async () => ({ ok: true, focused: true })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: { addListener: vi.fn() },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-thumb-test',
        getURL: (p: string) => `chrome-extension://ext-thumb-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async (msg: RuntimeMessage) => {
          runtimeMessages.push(msg);
          return undefined;
        }),
        onMessage: {
          addListener: vi.fn((fn) => {
            onMessageListener = fn;
          }),
        },
        onConnect: { addListener: vi.fn() },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    const foundRes = vi.fn();
    expect(
      onMessageListener!(
        {
          type: 'PAGE_MEDIA_FOUND',
          target: 'background',
          urls: ['https://cdn.example.com/movie.mp4#t=0'],
          entries: [
            {
              url: 'https://cdn.example.com/movie.mp4#t=0',
              thumbnailDataUrl: 'data:image/jpeg;base64,thumb1',
              posterUrl: 'https://cdn.example.com/poster1.jpg',
            },
          ],
          pagePreview: { posterUrl: 'https://cdn.example.com/poster1.jpg' },
          title: 'Movie Page',
        } satisfies RuntimeMessage,
        { tab: { id: 40, url: 'https://watch.example.com/v1' } as chrome.tabs.Tab },
        foundRes,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(foundRes).toHaveBeenCalledWith({ ok: true }));

    const state1Res = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 40 },
      {},
      state1Res,
    );
    await vi.waitFor(() => expect(state1Res).toHaveBeenCalled());
    const state1 = state1Res.mock.calls[0][0] as {
      items: MediaItem[];
      jobs: ActiveDownloadJob[];
      title?: string;
      preview?: VideoPreviewMedia;
    };
    expect(state1.items).toHaveLength(1);
    expect(state1.items[0].thumbnailDataUrl).toBe('data:image/jpeg;base64,thumb1');
    expect(state1.items[0].posterUrl).toBe('https://cdn.example.com/poster1.jpg');
    expect(state1.preview).toEqual({ posterUrl: 'https://cdn.example.com/poster1.jpg' });

    // PAGE_PREVIEW_UPDATED updates matching existing item thumbnails, tab preview, and notifies popup
    const prevUpdateCount = runtimeMessages.filter(
      (m) => m.type === 'TAB_STATE_UPDATED' && m.tabId === 40,
    ).length;
    const previewUpdatedRes = vi.fn();
    expect(
      onMessageListener!(
        {
          type: 'PAGE_PREVIEW_UPDATED',
          target: 'background',
          pagePreview: {
            thumbnailDataUrl: 'data:image/jpeg;base64,frame2',
            posterUrl: 'https://cdn.example.com/poster1.jpg',
          },
          entries: [
            {
              url: 'https://cdn.example.com/movie.mp4',
              thumbnailDataUrl: 'data:image/jpeg;base64,frame2',
            },
            {
              url: 'https://cdn.example.com/non-existent.mp4',
              thumbnailDataUrl: 'data:image/jpeg;base64,ignored',
            },
          ],
        } satisfies RuntimeMessage,
        { tab: { id: 40, url: 'https://watch.example.com/v1' } as chrome.tabs.Tab },
        previewUpdatedRes,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(previewUpdatedRes).toHaveBeenCalledWith({ ok: true }));

    const state2Res = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 40 },
      {},
      state2Res,
    );
    await vi.waitFor(() => expect(state2Res).toHaveBeenCalled());
    const state2 = state2Res.mock.calls[0][0] as {
      items: MediaItem[];
      preview?: VideoPreviewMedia;
    };
    expect(state2.items).toHaveLength(1);
    expect(state2.items[0].thumbnailDataUrl).toBe('data:image/jpeg;base64,frame2');
    expect(state2.preview).toEqual({
      thumbnailDataUrl: 'data:image/jpeg;base64,frame2',
      posterUrl: 'https://cdn.example.com/poster1.jpg',
    });
    expect(
      runtimeMessages.filter((m) => m.type === 'TAB_STATE_UPDATED' && m.tabId === 40)
        .length,
    ).toBeGreaterThan(prevUpdateCount);
  });

  it('routes START_PREVIEW, ENSURE_PREVIEW_HEADER_RULES, STOP_PREVIEW, and releases all rules on popup-preview port disconnect', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    let onMessageListener:
      | ((
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean)
      | undefined;
    let onConnectListener: ((port: chrome.runtime.Port) => void) | undefined;

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://watch.example.com/ep1' })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: { addListener: vi.fn() },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-port-test',
        getURL: (p: string) => `chrome-extension://ext-port-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onMessage: {
          addListener: vi.fn((fn) => {
            onMessageListener = fn;
          }),
        },
        onConnect: {
          addListener: vi.fn((fn) => {
            onConnectListener = fn;
          }),
        },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    // Seed a protected HLS item via PAGE_MEDIA_FOUND
    const foundRes = vi.fn();
    onMessageListener!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: ['https://manifest.example.com/live.m3u8'],
        title: 'Protected Stream',
      },
      {
        tab: { id: 41, url: 'https://watch.example.com/ep1' } as chrome.tabs.Tab,
        origin: 'https://watch.example.com',
      },
      foundRes,
    );
    await vi.waitFor(() => expect(foundRes).toHaveBeenCalled());

    const tabStateRes = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 41 },
      {},
      tabStateRes,
    );
    await vi.waitFor(() => expect(tabStateRes).toHaveBeenCalled());
    const itemId = (tabStateRes.mock.calls[0][0] as { items: MediaItem[] }).items[0].id;

    // Connect unrelated port and popup-preview port
    const otherAddDisconnect = vi.fn();
    onConnectListener!({
      name: 'other-port',
      onDisconnect: {
        addListener: otherAddDisconnect,
      },
    } as unknown as chrome.runtime.Port);
    expect(otherAddDisconnect).not.toHaveBeenCalled();

    let popupDisconnect!: () => void;
    onConnectListener!({
      name: 'popup-preview',
      onDisconnect: {
        addListener: (fn: () => void) => {
          popupDisconnect = fn;
        },
      },
    } as unknown as chrome.runtime.Port);

    // Start preview & add cross-host rules
    const startRes = vi.fn();
    expect(
      onMessageListener!(
        {
          type: 'START_PREVIEW',
          target: 'background',
          tabId: 41,
          itemId,
        } satisfies RuntimeMessage,
        {},
        startRes,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(startRes).toHaveBeenCalled());
    const startPayload = startRes.mock.calls[0][0] as {
      ok: boolean;
      previewId: string;
      ruleIds: number[];
    };
    expect(startPayload.ok).toBe(true);
    expect(startPayload.ruleIds).toHaveLength(1);
    expect(dnr.getActiveRules()).toHaveLength(1);

    const ensureRes = vi.fn();
    expect(
      onMessageListener!(
        {
          type: 'ENSURE_PREVIEW_HEADER_RULES',
          target: 'background',
          previewId: startPayload.previewId,
          urls: ['https://seg-cdn.example.net/chunk-1.ts'],
        } satisfies RuntimeMessage,
        {},
        ensureRes,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(ensureRes).toHaveBeenCalledWith({ ok: true }));
    expect(dnr.getActiveRules()).toHaveLength(2);

    // Disconnecting popup-preview port releases all preview DNR rules
    popupDisconnect();
    await vi.waitFor(() => expect(dnr.getActiveRules()).toHaveLength(0));
    expect(session.data.get('active_preview_rules')).toBeUndefined();

    // Start another preview and test explicit STOP_PREVIEW
    const start2Res = vi.fn();
    onMessageListener!(
      {
        type: 'START_PREVIEW',
        target: 'background',
        tabId: 41,
        itemId,
      } satisfies RuntimeMessage,
      {},
      start2Res,
    );
    await vi.waitFor(() => expect(start2Res).toHaveBeenCalled());
    const previewId2 = (start2Res.mock.calls[0][0] as { previewId: string }).previewId;
    expect(dnr.getActiveRules()).toHaveLength(1);

    const stopRes = vi.fn();
    expect(
      onMessageListener!(
        {
          type: 'STOP_PREVIEW',
          target: 'background',
          previewId: previewId2,
        } satisfies RuntimeMessage,
        {},
        stopRes,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(stopRes).toHaveBeenCalledWith({ ok: true }));
    expect(dnr.getActiveRules()).toHaveLength(0);
  });

  it('routes FOCUS_PAGE_VIDEO to tabs.sendMessage as CONTENT_FOCUS_VIDEO and supports BackgroundRuntimeDeps override', async () => {
    function makeMinimalChrome(tabSendMessage: ReturnType<typeof vi.fn>) {
      let onMessageListener:
        | ((
            msg: unknown,
            sender: chrome.runtime.MessageSender,
            sendResponse: (res?: unknown) => void,
          ) => boolean)
        | undefined;
      const api = {
        storage: { session: createSessionStorageMock() },
        action: { setBadgeText: vi.fn(async () => undefined) },
        declarativeNetRequest: createDnrMock(),
        webRequest: {
          onBeforeSendHeaders: { addListener: vi.fn() },
          onHeadersReceived: { addListener: vi.fn() },
          onErrorOccurred: { addListener: vi.fn() },
        },
        tabs: {
          get: vi.fn(async (id: number) => ({ id, url: 'https://watch.example.com/' })),
          sendMessage: tabSendMessage,
          onRemoved: { addListener: vi.fn() },
          onUpdated: { addListener: vi.fn() },
          onActivated: { addListener: vi.fn() },
        },
        downloads: {
          download: vi.fn(async () => 1),
          cancel: vi.fn(async () => undefined),
          onChanged: { addListener: vi.fn() },
        },
        offscreen: {
          createDocument: vi.fn(async () => undefined),
          closeDocument: vi.fn(async () => undefined),
          hasDocument: vi.fn(async () => false),
        },
        runtime: {
          id: 'ext-focus-test',
          getURL: (p: string) => `chrome-extension://ext-focus-test/${p}`,
          getContexts: vi.fn(async () => []),
          sendMessage: vi.fn(async () => undefined),
          onMessage: {
            addListener: vi.fn((fn) => {
              onMessageListener = fn;
            }),
          },
          onConnect: { addListener: vi.fn() },
        },
      };
      return { api, getOnMessage: () => onMessageListener! };
    }

    const chromeTabsSendMessage = vi.fn(async () => ({ ok: true, focused: true }));
    const inst1 = makeMinimalChrome(chromeTabsSendMessage);
    setupBackground(inst1.api as unknown as typeof chrome);

    const res1 = vi.fn();
    expect(
      inst1.getOnMessage()(
        {
          type: 'FOCUS_PAGE_VIDEO',
          target: 'background',
          tabId: 42,
          url: 'https://cdn.example.com/v.mp4',
        } satisfies RuntimeMessage,
        {},
        res1,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(res1).toHaveBeenCalled());
    expect(chromeTabsSendMessage).toHaveBeenCalledWith(42, {
      type: 'CONTENT_FOCUS_VIDEO',
      target: 'content',
      url: 'https://cdn.example.com/v.mp4',
    });
    expect(res1).toHaveBeenCalledWith({ ok: true, focused: true });

    // BackgroundRuntimeDeps injection overrides chromeApi.tabs.sendMessage and handles errors
    const injectedSendMessage = vi.fn(async () => ({ ok: true, focused: false }));
    const deps: BackgroundRuntimeDeps = {
      tabs: { sendMessage: injectedSendMessage },
    };
    const inst2 = makeMinimalChrome(chromeTabsSendMessage);
    setupBackground(inst2.api as unknown as typeof chrome, deps);

    const res2 = vi.fn();
    inst2.getOnMessage()(
      {
        type: 'FOCUS_PAGE_VIDEO',
        target: 'background',
        tabId: 43,
      } satisfies RuntimeMessage,
      {},
      res2,
    );
    await vi.waitFor(() => expect(res2).toHaveBeenCalled());
    expect(injectedSendMessage).toHaveBeenCalledWith(43, {
      type: 'CONTENT_FOCUS_VIDEO',
      target: 'content',
    });
    expect(res2).toHaveBeenCalledWith({ ok: true, focused: false });

    injectedSendMessage.mockRejectedValueOnce(new Error('Could not establish connection'));
    const resErr = vi.fn();
    inst2.getOnMessage()(
      {
        type: 'FOCUS_PAGE_VIDEO',
        target: 'background',
        tabId: 43,
      } satisfies RuntimeMessage,
      {},
      resErr,
    );
    await vi.waitFor(() => expect(resErr).toHaveBeenCalled());
    expect(resErr).toHaveBeenCalledWith({
      ok: false,
      error: 'Could not establish connection',
    });
  });

  it('upserts YouTube MediaItem from PAGE_MEDIA_FOUND youtubeData and propagates durationSeconds in PAGE_PREVIEW_UPDATED', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    let onMessageListener:
      | ((
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean)
      | undefined;

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://www.youtube.com/watch?v=abc123' })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: { addListener: vi.fn() },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-yt-test',
        getURL: (p: string) => `chrome-extension://ext-yt-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onMessage: {
          addListener: vi.fn((fn) => {
            onMessageListener = fn;
          }),
        },
        onConnect: { addListener: vi.fn() },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    const ytRes = vi.fn();
    onMessageListener!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: [],
        title: 'Awesome YT Video',
        pagePreview: {
          posterUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
          durationSeconds: 312,
        },
        youtubeData: {
          videoId: 'abc123',
          title: 'Awesome YT Video',
          durationSeconds: 312,
          thumbnailUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
          cipheredOnly: false,
          variants: [
            {
              id: 'yt-adaptive-137',
              label: '1080p MP4',
              height: 1080,
              container: 'fmp4',
              url: 'https://rr1.googlevideo.com/137',
              audioUrl: 'https://rr1.googlevideo.com/140',
              hasAudio: true,
              supported: true,
            },
          ],
        },
      } satisfies RuntimeMessage,
      {
        tab: { id: 70, url: 'https://www.youtube.com/watch?v=abc123' } as chrome.tabs.Tab,
        origin: 'https://www.youtube.com',
      },
      ytRes,
    );
    await vi.waitFor(() => expect(ytRes).toHaveBeenCalledWith({ ok: true }));

    // Also test durationSeconds-only PAGE_PREVIEW_UPDATED
    const previewRes = vi.fn();
    onMessageListener!(
      {
        type: 'PAGE_PREVIEW_UPDATED',
        target: 'background',
        pagePreview: { durationSeconds: 315 },
      } satisfies RuntimeMessage,
      { tab: { id: 70, url: 'https://www.youtube.com/watch?v=abc123' } as chrome.tabs.Tab },
      previewRes,
    );
    await vi.waitFor(() => expect(previewRes).toHaveBeenCalledWith({ ok: true }));

    const stateRes = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 70 },
      {},
      stateRes,
    );
    await vi.waitFor(() => expect(stateRes).toHaveBeenCalled());
    const state = stateRes.mock.calls[0][0] as {
      items: MediaItem[];
      preview?: VideoPreviewMedia;
    };

    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      id: 'yt:abc123',
      kind: 'youtube',
      url: 'https://www.youtube.com/watch?v=abc123',
      title: 'Awesome YT Video',
      durationSeconds: 312,
      posterUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
      cipheredOnly: false,
      source: 'dom',
    });
    expect(state.items[0].youtubeVariants).toHaveLength(1);
    expect(state.preview).toEqual({
      posterUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
      durationSeconds: 315,
    });
  });

  it('ignores youtubeData in PAGE_MEDIA_FOUND when sender.tab.url is a non-YouTube origin', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    let onMessageListener:
      | ((
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean)
      | undefined;

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: 'https://evil.example.com/watch?v=spoof' })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: { addListener: vi.fn() },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-yt-spoof-test',
        getURL: (p: string) => `chrome-extension://ext-yt-spoof-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onMessage: {
          addListener: vi.fn((fn) => {
            onMessageListener = fn;
          }),
        },
        onConnect: { addListener: vi.fn() },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    const res = vi.fn();
    onMessageListener!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: [],
        title: 'Third-party Page',
        youtubeData: {
          videoId: 'spoof999',
          title: 'Spoofed YouTube Item',
          durationSeconds: 99,
          thumbnailUrl: 'https://evil.example.com/thumb.jpg',
          cipheredOnly: false,
          variants: [
            {
              id: 'yt-muxed-18',
              label: '360p MP4',
              height: 360,
              container: 'fmp4',
              url: 'https://evil.example.com/steal.mp4',
              hasAudio: true,
              supported: true,
            },
          ],
        },
      } satisfies RuntimeMessage,
      {
        tab: { id: 71, url: 'https://evil.example.com/watch?v=spoof' } as chrome.tabs.Tab,
        origin: 'https://evil.example.com',
      },
      res,
    );
    await vi.waitFor(() => expect(res).toHaveBeenCalledWith({ ok: true }));

    const stateRes = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 71 },
      {},
      stateRes,
    );
    await vi.waitFor(() => expect(stateRes).toHaveBeenCalled());
    const state = stateRes.mock.calls[0][0] as {
      items: MediaItem[];
      preview?: VideoPreviewMedia;
    };

    expect(state.items).toEqual([]);
    expect(state.preview).toBeUndefined();
  });

  it('ignores youtubeData in PAGE_MEDIA_FOUND when both sender.tab.url and sender.url are omitted', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    let onMessageListener:
      | ((
          msg: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (res?: unknown) => void,
        ) => boolean)
      | undefined;

    const fakeChrome = {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
      declarativeNetRequest: dnr,
      webRequest: {
        onBeforeSendHeaders: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (id: number) => ({ id })),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      downloads: {
        download: vi.fn(async () => 1),
        cancel: vi.fn(async () => undefined),
        onChanged: { addListener: vi.fn() },
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      runtime: {
        id: 'ext-yt-omitted-url-test',
        getURL: (p: string) => `chrome-extension://ext-yt-omitted-url-test/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onMessage: {
          addListener: vi.fn((fn) => {
            onMessageListener = fn;
          }),
        },
        onConnect: { addListener: vi.fn() },
      },
    };

    setupBackground(fakeChrome as unknown as typeof chrome);

    const res = vi.fn();
    onMessageListener!(
      {
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: [],
        title: 'Unknown Sender Page',
        youtubeData: {
          videoId: 'spoofNoUrl',
          title: 'Spoofed Without URL',
          cipheredOnly: false,
          variants: [
            {
              id: 'yt-muxed-18',
              label: '360p MP4',
              height: 360,
              container: 'fmp4',
              url: 'https://evil.example.com/steal.mp4',
              hasAudio: true,
              supported: true,
            },
          ],
        },
      } satisfies RuntimeMessage,
      {
        tab: { id: 72 } as chrome.tabs.Tab,
      },
      res,
    );
    await vi.waitFor(() => expect(res).toHaveBeenCalledWith({ ok: true }));

    const stateRes = vi.fn();
    onMessageListener!(
      { type: 'GET_TAB_STATE', target: 'background', tabId: 72 },
      {},
      stateRes,
    );
    await vi.waitFor(() => expect(stateRes).toHaveBeenCalled());
    const state = stateRes.mock.calls[0][0] as { items: MediaItem[] };
    expect(state.items).toEqual([]);
  });

  it('invokes downloads.search with downloads object as receiver during syncDirectDownloadProgress', async () => {
    const session = createSessionStorageMock();
    const dnr = createDnrMock();
    const tabState = new TabStateStore({
      storage: session,
      action: { setBadgeText: vi.fn(async () => undefined) },
    });
    const jobState = new JobStateStore({ storage: session });
    const headerRules = new HeaderRuleManager({ dnr });

    const downloadsWithStrictReceiver = {
      download: vi.fn(async () => 505),
      cancel: vi.fn(async () => undefined),
      async search(this: unknown, query: chrome.downloads.DownloadQuery) {
        if (this !== downloadsWithStrictReceiver) {
          throw new TypeError('Illegal invocation');
        }
        return [
          {
            id: query.id ?? 505,
            state: 'in_progress',
            bytesReceived: 5_242_880,
            totalBytes: 10_485_760,
            url: 'https://cdn.example.com/receiver.mp4',
          } as chrome.downloads.DownloadItem,
        ];
      },
    };

    const coordinator = new DownloadCoordinator({
      tabState,
      jobState,
      headerRules,
      storage: session,
      runtime: {
        getURL: (p: string) => `chrome-extension://ext-receiver/${p}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
      },
      offscreen: {
        createDocument: vi.fn(async () => undefined),
        closeDocument: vi.fn(async () => undefined),
        hasDocument: vi.fn(async () => false),
      },
      downloads: downloadsWithStrictReceiver,
      directProgressPollMs: 60_000,
    });

    try {
      await tabState.addMediaItems(88, [
        makeItem({
          id: 'direct-receiver-1',
          tabId: 88,
          url: 'https://cdn.example.com/receiver.mp4',
          kind: 'direct',
          extension: 'mp4',
        }),
      ]);

      await coordinator.startDownload(88, 'direct-receiver-1');
      const jobs = await coordinator.getTabJobs(88);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        percent: 50,
        detail: '5.0 / 10.0 MB',
      });
    } finally {
      coordinator.dispose();
    }
  });
});
