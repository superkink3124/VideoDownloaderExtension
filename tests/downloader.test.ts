import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadCoordinator } from '../src/background/downloader';
import { HeaderRuleManager } from '../src/background/headerRules';
import { setupBackground } from '../src/background/index';
import { JobStateStore, TabStateStore } from '../src/background/tabState';
import type {
  ActiveDownloadJob,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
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
    id: overrides.id ?? 'item-1',
    tabId: overrides.tabId ?? 10,
    url: overrides.url ?? 'https://cdn.example.com/video.mp4',
    kind: overrides.kind ?? 'direct',
    extension: overrides.extension ?? 'mp4',
    detectedAt: overrides.detectedAt ?? 1000,
    source: overrides.source ?? 'network',
    mimeType: overrides.mimeType,
    sizeBytes: overrides.sizeBytes,
    title: overrides.title,
    referer: overrides.referer,
    origin: overrides.origin,
  };
}

function makeHarness(opts: { hasOffscreenInitially?: boolean; omitGetContexts?: boolean } = {}) {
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
    },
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
});
