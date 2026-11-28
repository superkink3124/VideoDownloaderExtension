import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSniffer } from '../src/background/sniffer';
import { TabStateStore } from '../src/background/tabState';

function createSessionStorageMock() {
  const data = new Map<string, unknown>();
  return {
    get: vi.fn(async (keys?: string | string[] | null) => {
      const out: Record<string, unknown> = {};
      const keyList = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : [];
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

function makeBeforeSendHeadersDetails(
  overrides: Partial<chrome.webRequest.OnBeforeSendHeadersDetails> = {},
): chrome.webRequest.OnBeforeSendHeadersDetails {
  return {
    requestId: 'req-1',
    url: 'https://cdn.example.com/video.mp4',
    method: 'GET',
    frameId: 0,
    parentFrameId: -1,
    tabId: 42,
    type: 'media',
    timeStamp: 1700000000000,
    documentLifecycle: 'active',
    frameType: 'outermost_frame',
    requestHeaders: [],
    ...overrides,
  } as chrome.webRequest.OnBeforeSendHeadersDetails;
}

function makeHeadersReceivedDetails(
  overrides: Partial<chrome.webRequest.OnHeadersReceivedDetails> = {},
): chrome.webRequest.OnHeadersReceivedDetails {
  return {
    requestId: 'req-1',
    url: 'https://cdn.example.com/video.mp4',
    method: 'GET',
    frameId: 0,
    parentFrameId: -1,
    tabId: 42,
    type: 'media',
    timeStamp: 1700000000100,
    statusLine: 'HTTP/1.1 200 OK',
    statusCode: 200,
    documentLifecycle: 'active',
    frameType: 'outermost_frame',
    responseHeaders: [],
    ...overrides,
  } as chrome.webRequest.OnHeadersReceivedDetails;
}

describe('createSniffer', () => {
  const EXTENSION_ID = 'abcdefghijklmnop';
  let tabState: TabStateStore;
  let onTabChanged: ReturnType<typeof vi.fn<(tabId: number) => void>>;

  beforeEach(() => {
    const session = createSessionStorageMock();
    vi.stubGlobal('chrome', {
      storage: { session },
      action: { setBadgeText: vi.fn(async () => undefined) },
    });
    tabState = new TabStateStore();
    onTabChanged = vi.fn<(tabId: number) => void>();
  });

  it('ignores requests whose initiator starts with chrome-extension://<selfId> to avoid self-sniffing', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    sniffer.handleBeforeSendHeaders(
      makeBeforeSendHeadersDetails({
        requestId: 'self-req',
        initiator: `chrome-extension://${EXTENSION_ID}`,
        requestHeaders: [{ name: 'Referer', value: 'https://origin.test/' }],
      }),
    );

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'self-req',
        url: 'https://cdn.example.com/master.m3u8',
        tabId: 42,
        initiator: `chrome-extension://${EXTENSION_ID}`,
        responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
      }),
    );

    expect(await tabState.getTabItems(42)).toEqual([]);
    expect(onTabChanged).not.toHaveBeenCalled();
  });

  it('ignores requests with tabId < 0', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'bg-req',
        tabId: -1,
        url: 'https://cdn.example.com/stream.m3u8',
        responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
      }),
    );

    expect(await tabState.getTabItems(-1)).toEqual([]);
    expect(onTabChanged).not.toHaveBeenCalled();
  });

  it('captures Referer and Origin (case-insensitive) from onBeforeSendHeaders and clears entry after onHeadersReceived', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });
    await tabState.updateTabTitle(42, 'Example Watch Page');

    sniffer.handleBeforeSendHeaders(
      makeBeforeSendHeadersDetails({
        requestId: 'req-42',
        url: 'https://cdn.example.com/hls/master.m3u8',
        initiator: 'https://player.example.com',
        requestHeaders: [
          { name: 'referer', value: 'https://player.example.com/embed/123' },
          { name: 'Origin', value: 'https://player.example.com' },
        ],
      }),
    );

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'req-42',
        url: 'https://cdn.example.com/hls/master.m3u8',
        initiator: 'https://player.example.com',
        responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl; charset=utf-8' }],
      }),
    );

    const items = await tabState.getTabItems(42);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      tabId: 42,
      url: 'https://cdn.example.com/hls/master.m3u8',
      kind: 'hls',
      extension: 'm3u8',
      mimeType: 'application/vnd.apple.mpegurl',
      referer: 'https://player.example.com/embed/123',
      origin: 'https://player.example.com',
      title: 'Example Watch Page',
      source: 'network',
    });
    expect(onTabChanged).toHaveBeenCalledWith(42);

    // Reusing same requestId without a new beforeSendHeaders must not retain old referer/origin
    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'req-42',
        url: 'https://cdn.example.com/other.mpd',
        responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }],
      }),
    );

    const itemsAfter = await tabState.getTabItems(42);
    expect(itemsAfter).toHaveLength(2);
    expect(itemsAfter[1].referer).toBeUndefined();
    expect(itemsAfter[1].origin).toBeUndefined();
  });

  it('handles HTTP 206 Partial Content using Content-Range total size and rejects tiny probes', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    // Valid 206 range probe of a 10 MB MP4
    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'range-ok',
        url: 'https://cdn.example.com/full.mp4',
        statusCode: 206,
        responseHeaders: [
          { name: 'Content-Type', value: 'video/mp4' },
          { name: 'Content-Length', value: '1024' },
          { name: 'Content-Range', value: 'bytes 0-1023/10485760' },
        ],
      }),
    );

    // Tiny 206 file (< 10240 total) should be dropped
    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'range-tiny',
        url: 'https://cdn.example.com/tiny.mp4',
        statusCode: 206,
        responseHeaders: [
          { name: 'Content-Type', value: 'video/mp4' },
          { name: 'Content-Length', value: '512' },
          { name: 'Content-Range', value: 'bytes 0-511/4096' },
        ],
      }),
    );

    const items = await tabState.getTabItems(42);
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('https://cdn.example.com/full.mp4');
    expect(items[0].sizeBytes).toBe(10485760);
    expect(onTabChanged).toHaveBeenCalledTimes(1);
  });

  it('filters segment chunks and non-media responses without updating tab state', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'seg-ts',
        url: 'https://cdn.example.com/seg-1.ts',
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp2t' }],
      }),
    );

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'html-doc',
        url: 'https://cdn.example.com/watch.mp4',
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      }),
    );

    expect(await tabState.getTabItems(42)).toEqual([]);
    expect(onTabChanged).not.toHaveBeenCalled();
  });

  it('deduplicates normalized URLs and upgrades mimeType/sizeBytes on subsequent responses', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'r1',
        url: 'https://cdn.example.com/movie.mp4#t=0',
        statusCode: 200,
        responseHeaders: [],
      }),
    );

    sniffer.handleBeforeSendHeaders(
      makeBeforeSendHeadersDetails({
        requestId: 'r2',
        url: 'https://cdn.example.com/movie.mp4#t=30',
        requestHeaders: [{ name: 'Referer', value: 'https://site.test/play' }],
      }),
    );

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'r2',
        url: 'https://cdn.example.com/movie.mp4#t=30',
        statusCode: 206,
        responseHeaders: [
          { name: 'Content-Type', value: 'video/mp4' },
          { name: 'Content-Range', value: 'bytes 0-1023/5242880' },
        ],
      }),
    );

    const items = await tabState.getTabItems(42);
    expect(items).toHaveLength(1);
    expect(items[0].mimeType).toBe('video/mp4');
    expect(items[0].sizeBytes).toBe(5242880);
    expect(items[0].referer).toBe('https://site.test/play');
  });

  it('bounds header cache to 500 entries (LRU) and cleans up on handleErrorOccurred', async () => {
    const sniffer = createSniffer({ extensionId: EXTENSION_ID, tabState, onTabChanged });

    for (let i = 0; i < 501; i += 1) {
      sniffer.handleBeforeSendHeaders(
        makeBeforeSendHeadersDetails({
          requestId: `lru-${i}`,
          requestHeaders: [{ name: 'Referer', value: `https://ref.test/${i}` }],
        }),
      );
    }

    // lru-0 should have been evicted when lru-500 was inserted
    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'lru-0',
        url: 'https://cdn.example.com/evicted.mp4',
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
      }),
    );

    // lru-100 should still exist, then test handleErrorOccurred cleanup on lru-500
    sniffer.handleErrorOccurred({ requestId: 'lru-500' });

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'lru-500',
        url: 'https://cdn.example.com/errored.mp4',
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
      }),
    );

    await sniffer.handleHeadersReceived(
      makeHeadersReceivedDetails({
        requestId: 'lru-100',
        url: 'https://cdn.example.com/kept.mp4',
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
      }),
    );

    const items = await tabState.getTabItems(42);
    expect(items.find((i) => i.url.endsWith('evicted.mp4'))?.referer).toBeUndefined();
    expect(items.find((i) => i.url.endsWith('errored.mp4'))?.referer).toBeUndefined();
    expect(items.find((i) => i.url.endsWith('kept.mp4'))?.referer).toBe('https://ref.test/100');
  });
});
