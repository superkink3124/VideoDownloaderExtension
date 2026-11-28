import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JobStateStore, MAX_ITEMS_PER_TAB, TabStateStore } from '../src/background/tabState';
import type { ActiveDownloadJob, MediaItem } from '../src/shared/types';

function createSessionStorageMock(delayMs = 0) {
  const data = new Map<string, unknown>();

  const wait = () =>
    delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();

  const get = vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
    await wait();
    const out: Record<string, unknown> = {};
    if (keys === undefined || keys === null) {
      for (const [k, v] of data.entries()) {
        out[k] = structuredClone(v);
      }
      return out;
    }
    const keyList = Array.isArray(keys)
      ? keys
      : typeof keys === 'string'
        ? [keys]
        : Object.keys(keys);
    for (const k of keyList) {
      if (data.has(k)) {
        out[k] = structuredClone(data.get(k));
      } else if (typeof keys === 'object' && !Array.isArray(keys) && keys !== null && k in keys) {
        out[k] = structuredClone(keys[k]);
      }
    }
    return out;
  });

  const set = vi.fn(async (items: Record<string, unknown>) => {
    await wait();
    for (const [k, v] of Object.entries(items)) {
      data.set(k, structuredClone(v));
    }
  });

  const remove = vi.fn(async (keys: string | string[]) => {
    await wait();
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      data.delete(k);
    }
  });

  return { data, get, set, remove };
}

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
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

describe('TabStateStore', () => {
  let sessionMock: ReturnType<typeof createSessionStorageMock>;
  let localSetSpy: ReturnType<typeof vi.fn>;
  let syncSetSpy: ReturnType<typeof vi.fn>;
  let setBadgeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionMock = createSessionStorageMock();
    localSetSpy = vi.fn();
    syncSetSpy = vi.fn();
    setBadgeTextMock = vi.fn(async () => undefined);

    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: sessionMock.get,
          set: sessionMock.set,
          remove: sessionMock.remove,
        },
        local: {
          get: vi.fn(),
          set: localSetSpy,
          remove: vi.fn(),
        },
        sync: {
          get: vi.fn(),
          set: syncSetSpy,
          remove: vi.fn(),
        },
      },
      action: {
        setBadgeText: setBadgeTextMock,
      },
    });
  });

  it('isolates media items per tabId strictly in chrome.storage.session', async () => {
    const store = new TabStateStore();

    await store.addMediaItems(1, [makeMediaItem({ id: 'a', tabId: 1, url: 'https://a.test/1.mp4' })]);
    await store.addMediaItems(2, [makeMediaItem({ id: 'b', tabId: 2, url: 'https://b.test/2.m3u8', kind: 'hls', extension: 'm3u8' })]);

    const tab1 = await store.getTabItems(1);
    const tab2 = await store.getTabItems(2);
    const tab3 = await store.getTabItems(3);

    expect(tab1).toHaveLength(1);
    expect(tab1[0].url).toBe('https://a.test/1.mp4');
    expect(tab2).toHaveLength(1);
    expect(tab2[0].url).toBe('https://b.test/2.m3u8');
    expect(tab3).toEqual([]);

    expect(localSetSpy).not.toHaveBeenCalled();
    expect(syncSetSpy).not.toHaveBeenCalled();
  });

  it('deduplicates by normalized URL and upgrades richer metadata without clobbering existing fields', async () => {
    const store = new TabStateStore();

    await store.addMediaItems(5, [
      makeMediaItem({
        id: 'orig-id',
        tabId: 5,
        url: 'https://cdn.example.com/movie.mp4?token=1#t=12',
        mimeType: undefined,
        sizeBytes: undefined,
        referer: 'https://site.example.com/watch',
        source: 'dom',
        detectedAt: 1000,
      }),
    ]);

    const updated = await store.addMediaItems(5, [
      makeMediaItem({
        id: 'new-id',
        tabId: 5,
        url: 'https://cdn.example.com/movie.mp4?token=1#t=45',
        mimeType: 'video/mp4',
        sizeBytes: 2_500_000,
        origin: 'https://site.example.com',
        title: 'Great Movie',
        source: 'network',
        detectedAt: 2000,
      }),
    ]);

    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      id: 'orig-id',
      tabId: 5,
      mimeType: 'video/mp4',
      sizeBytes: 2_500_000,
      referer: 'https://site.example.com/watch',
      origin: 'https://site.example.com',
      title: 'Great Movie',
      source: 'network',
      detectedAt: 2000,
    });

    // Follow-up sparse update should not erase mimeType or sizeBytes
    const afterSparse = await store.addMediaItems(5, [
      makeMediaItem({
        id: 'sparse-id',
        tabId: 5,
        url: 'https://cdn.example.com/movie.mp4?token=1',
        mimeType: undefined,
        sizeBytes: undefined,
        source: 'dom',
        detectedAt: 1500,
      }),
    ]);

    expect(afterSparse).toHaveLength(1);
    expect(afterSparse[0].mimeType).toBe('video/mp4');
    expect(afterSparse[0].sizeBytes).toBe(2_500_000);
    expect(afterSparse[0].title).toBe('Great Movie');
  });

  it('caps stored items per tab at 50', async () => {
    expect(MAX_ITEMS_PER_TAB).toBe(50);
    const store = new TabStateStore();

    const batch: MediaItem[] = [];
    for (let i = 0; i < 60; i += 1) {
      batch.push(
        makeMediaItem({
          id: `id-${i}`,
          tabId: 7,
          url: `https://cdn.example.com/v-${i}.mp4`,
          detectedAt: 1000 + i,
        }),
      );
    }

    const stored = await store.addMediaItems(7, batch);
    expect(stored).toHaveLength(50);
    expect(stored[0].url).toBe('https://cdn.example.com/v-10.mp4');
    expect(stored[49].url).toBe('https://cdn.example.com/v-59.mp4');
  });

  it('serializes concurrent writes to the same tab so no items are lost', async () => {
    const delayedSession = createSessionStorageMock(5);
    vi.stubGlobal('chrome', {
      storage: { session: delayedSession },
      action: { setBadgeText: setBadgeTextMock },
    });

    const store = new TabStateStore();

    await Promise.all([
      store.addMediaItems(9, [makeMediaItem({ id: '1', tabId: 9, url: 'https://cdn.test/1.mp4' })]),
      store.addMediaItems(9, [makeMediaItem({ id: '2', tabId: 9, url: 'https://cdn.test/2.mp4' })]),
      store.addMediaItems(9, [makeMediaItem({ id: '3', tabId: 9, url: 'https://cdn.test/3.mp4' })]),
    ]);

    const items = await store.getTabItems(9);
    expect(items.map((i) => i.url)).toEqual([
      'https://cdn.test/1.mp4',
      'https://cdn.test/2.mp4',
      'https://cdn.test/3.mp4',
    ]);
  });

  it('updates badge text ("" when 0, "3" when 3), manages tab title, and clears on clearTab', async () => {
    const store = new TabStateStore();

    await store.syncBadge(12);
    expect(setBadgeTextMock).toHaveBeenLastCalledWith({ tabId: 12, text: '' });

    await store.updateTabTitle(12, 'Sample Page Title');
    expect(await store.getTabTitle(12)).toBe('Sample Page Title');

    await store.addMediaItems(12, [
      makeMediaItem({ id: '1', tabId: 12, url: 'https://cdn.test/1.mp4' }),
      makeMediaItem({ id: '2', tabId: 12, url: 'https://cdn.test/2.mp4' }),
      makeMediaItem({ id: '3', tabId: 12, url: 'https://cdn.test/3.mp4' }),
    ]);

    await store.syncBadge(12);
    expect(setBadgeTextMock).toHaveBeenLastCalledWith({ tabId: 12, text: '3' });

    await store.clearTab(12);
    expect(await store.getTabItems(12)).toEqual([]);
    expect(await store.getTabTitle(12)).toBeUndefined();
    expect(setBadgeTextMock).toHaveBeenLastCalledWith({ tabId: 12, text: '' });
  });

  it('ignores chrome.action.setBadgeText errors when a tab is already closed', async () => {
    setBadgeTextMock.mockRejectedValue(new Error('No tab with id: 99'));
    const store = new TabStateStore();

    await expect(store.syncBadge(99)).resolves.toBeUndefined();
    await expect(store.clearTab(99)).resolves.toBeUndefined();
  });

  it('persists normalized tab base URL in session storage and distinguishes hash-only vs real navigation', async () => {
    const store1 = new TabStateStore();
    await store1.addMediaItems(12, [
      makeMediaItem({ id: '1', tabId: 12, url: 'https://cdn.test/1.mp4' }),
    ]);
    await store1.setTabBaseUrl(12, 'https://site.test/watch?v=1#intro');

    // Simulate SW restart with fresh TabStateStore sharing session storage
    const store2 = new TabStateStore();
    expect(await store2.getTabBaseUrl(12)).toBe('https://site.test/watch?v=1');

    // Hash-only URL change should not clear items
    const changedOnHash = await store2.handleTabUrlChange(
      12,
      'https://site.test/watch?v=1#t=42',
    );
    expect(changedOnHash).toBe(false);
    expect(await store2.getTabItems(12)).toHaveLength(1);

    // Real navigation clears items and updates persisted base URL
    const changedOnNav = await store2.handleTabUrlChange(
      12,
      'https://site.test/other#top',
    );
    expect(changedOnNav).toBe(true);
    expect(await store2.getTabItems(12)).toEqual([]);
    expect(await store2.getTabBaseUrl(12)).toBe('https://site.test/other');

    await store2.clearTab(12);
    expect(await store2.getTabBaseUrl(12)).toBeUndefined();
  });

  it('persists tab preview in chrome.storage.session and clears it on clearTab and non-hash navigation', async () => {
    const store1 = new TabStateStore();
    await store1.setTabBaseUrl(12, 'https://site.test/watch?v=1');
    await store1.setTabPreview(12, {
      thumbnailDataUrl: 'data:image/jpeg;base64,thumb1',
      posterUrl: 'https://cdn.test/poster.jpg',
    });

    const store2 = new TabStateStore();
    expect(await store2.getTabPreview(12)).toEqual({
      thumbnailDataUrl: 'data:image/jpeg;base64,thumb1',
      posterUrl: 'https://cdn.test/poster.jpg',
    });

    // Hash-only navigation preserves preview
    expect(await store2.handleTabUrlChange(12, 'https://site.test/watch?v=1#t=42')).toBe(false);
    expect(await store2.getTabPreview(12)).toEqual({
      thumbnailDataUrl: 'data:image/jpeg;base64,thumb1',
      posterUrl: 'https://cdn.test/poster.jpg',
    });

    // Real navigation clears preview
    expect(await store2.handleTabUrlChange(12, 'https://site.test/watch?v=2')).toBe(true);
    expect(await store2.getTabPreview(12)).toBeUndefined();

    // clearTab also clears preview
    await store2.setTabPreview(12, { posterUrl: 'https://cdn.test/poster2.jpg' });
    expect(await store2.getTabPreview(12)).toEqual({ posterUrl: 'https://cdn.test/poster2.jpg' });
    await store2.clearTab(12);
    expect(await store2.getTabPreview(12)).toBeUndefined();
  });

  it('upgrades thumbnailDataUrl and posterUrl via mergeMediaItem without clobbering existing thumbnails', async () => {
    const store = new TabStateStore();

    await store.addMediaItems(15, [
      makeMediaItem({
        id: 'net-1',
        tabId: 15,
        url: 'https://cdn.example.com/movie.mp4',
        source: 'network',
        detectedAt: 1000,
      }),
    ]);

    const upgraded = await store.addMediaItems(15, [
      makeMediaItem({
        id: 'dom-1',
        tabId: 15,
        url: 'https://cdn.example.com/movie.mp4#t=5',
        source: 'dom',
        thumbnailDataUrl: 'data:image/jpeg;base64,frame1',
        posterUrl: 'https://cdn.example.com/poster.jpg',
        detectedAt: 2000,
      }),
    ]);

    expect(upgraded[0].thumbnailDataUrl).toBe('data:image/jpeg;base64,frame1');
    expect(upgraded[0].posterUrl).toBe('https://cdn.example.com/poster.jpg');

    const afterSparse = await store.addMediaItems(15, [
      makeMediaItem({
        id: 'net-2',
        tabId: 15,
        url: 'https://cdn.example.com/movie.mp4',
        source: 'network',
        detectedAt: 3000,
      }),
    ]);

    expect(afterSparse[0].thumbnailDataUrl).toBe('data:image/jpeg;base64,frame1');
    expect(afterSparse[0].posterUrl).toBe('https://cdn.example.com/poster.jpg');
  });

  it('preserves durationSeconds, youtubeVariants, and cipheredOnly in mergeMediaItem and durationSeconds in tab preview', async () => {
    const store = new TabStateStore();

    await store.addMediaItems(16, [
      makeMediaItem({
        id: 'yt:abc',
        tabId: 16,
        url: 'https://www.youtube.com/watch?v=abc',
        kind: 'youtube',
        source: 'dom',
        durationSeconds: 283,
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
        ],
      }),
    ]);

    const afterSparse = await store.addMediaItems(16, [
      makeMediaItem({
        id: 'yt:abc',
        tabId: 16,
        url: 'https://www.youtube.com/watch?v=abc',
        kind: 'youtube',
        source: 'dom',
        posterUrl: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      }),
    ]);

    expect(afterSparse[0]).toMatchObject({
      durationSeconds: 283,
      cipheredOnly: false,
      posterUrl: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    });
    expect(afterSparse[0].youtubeVariants).toHaveLength(1);

    await store.setTabPreview(16, { durationSeconds: 283 });
    expect(await store.getTabPreview(16)).toEqual({ durationSeconds: 283 });

    await store.setTabPreview(16, { posterUrl: 'https://i.ytimg.com/vi/abc/hqdefault.jpg' });
    expect(await store.getTabPreview(16)).toEqual({
      posterUrl: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      durationSeconds: 283,
    });
  });
});

describe('JobStateStore', () => {
  let sessionMock: ReturnType<typeof createSessionStorageMock>;

  beforeEach(() => {
    sessionMock = createSessionStorageMock();
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: sessionMock.get,
          set: sessionMock.set,
          remove: sessionMock.remove,
        },
      },
    });
  });

  it('persists and recovers jobs by jobId, downloadId, and tabId across instances', async () => {
    const store1 = new JobStateStore();
    const job1: ActiveDownloadJob = {
      jobId: 'job-1',
      itemId: 'item-1',
      tabId: 10,
      filename: 'video.mp4',
      downloadId: 501,
      ruleIds: [101, 102],
      status: 'saving',
      percent: 100,
    };
    const job2: ActiveDownloadJob = {
      jobId: 'job-2',
      itemId: 'item-2',
      tabId: 20,
      filename: 'clip.mp4',
      ruleIds: [103],
      status: 'downloading',
      percent: 45,
    };

    await store1.saveJob(job1);
    await store1.saveJob(job2);

    // Simulate service worker restart with fresh JobStateStore instance
    const store2 = new JobStateStore();
    expect(await store2.getJob('job-1')).toEqual(job1);
    expect(await store2.findJobByDownloadId(501)).toEqual(job1);
    expect(await store2.findJobByDownloadId(999)).toBeUndefined();
    expect(await store2.getTabJobs(10)).toEqual([job1]);
    expect(await store2.getAllActiveJobs()).toHaveLength(2);

    await store2.deleteJob('job-1');
    expect(await store2.getJob('job-1')).toBeUndefined();
    expect(await store2.findJobByDownloadId(501)).toBeUndefined();
    expect(await store2.getAllActiveJobs()).toEqual([job2]);
  });

  it('serializes concurrent saveJob calls so no jobs are overwritten', async () => {
    const delayedSession = createSessionStorageMock(5);
    vi.stubGlobal('chrome', {
      storage: { session: delayedSession },
    });

    const store = new JobStateStore();
    await Promise.all([
      store.saveJob({
        jobId: 'j1',
        itemId: 'i1',
        tabId: 1,
        filename: '1.mp4',
        ruleIds: [],
        status: 'downloading',
        percent: 10,
      }),
      store.saveJob({
        jobId: 'j2',
        itemId: 'i2',
        tabId: 1,
        filename: '2.mp4',
        ruleIds: [],
        status: 'downloading',
        percent: 20,
      }),
      store.saveJob({
        jobId: 'j3',
        itemId: 'i3',
        tabId: 2,
        filename: '3.mp4',
        ruleIds: [],
        status: 'queued',
        percent: 0,
      }),
    ]);

    const all = await store.getAllActiveJobs();
    expect(all.map((j) => j.jobId).sort()).toEqual(['j1', 'j2', 'j3']);
  });
});
