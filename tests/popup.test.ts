import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initPopup, sortMediaItems, type TabStateResponse } from '../src/popup/index';
import type {
  HlsLoaderCallbacks,
  HlsLoaderConfig,
  HlsLoaderContext,
  HlsStaticLike,
} from '../src/popup/previewPlayer';
import type {
  ActiveDownloadJob,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
} from '../src/shared/types';

function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: overrides.id ?? 'item-1',
    tabId: overrides.tabId ?? 5,
    url: overrides.url ?? 'https://cdn.example.com/video.mp4',
    kind: overrides.kind ?? 'direct',
    extension: overrides.extension ?? 'mp4',
    detectedAt: overrides.detectedAt ?? 1000,
    source: overrides.source ?? 'network',
    mimeType: overrides.mimeType,
    sizeBytes: overrides.sizeBytes,
    durationSeconds: overrides.durationSeconds,
    title: overrides.title,
    thumbnailDataUrl: overrides.thumbnailDataUrl,
    posterUrl: overrides.posterUrl,
    youtubeVariants: overrides.youtubeVariants,
    cipheredOnly: overrides.cipheredOnly,
  };
}

function setupPopupHarness(initialState: TabStateResponse) {
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app')!;

  let state: TabStateResponse = structuredClone(initialState);
  let inspectResult: ManifestInspectionResult = {
    isLive: false,
    isDrm: false,
    variants: [],
  };
  let previewSeq = 0;

  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (res?: unknown) => void) => boolean | void
  > = [];
  const sentMessages: RuntimeMessage[] = [];
  const writeText = vi.fn(async () => undefined);
  const createdPorts: Array<{
    name: string;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];

  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  const sendMessage = vi.fn(async (message: RuntimeMessage) => {
    sentMessages.push(message);
    switch (message.type) {
      case 'GET_TAB_STATE':
        return structuredClone(state);
      case 'CLEAR_TAB_STATE':
        state = { items: [], jobs: [], title: state.title };
        return { ok: true };
      case 'INSPECT_STREAM':
        return structuredClone(inspectResult);
      case 'START_DOWNLOAD': {
        const job: ActiveDownloadJob = {
          jobId: `job-${message.itemId}`,
          itemId: message.itemId,
          tabId: message.tabId,
          filename: 'video.mp4',
          ruleIds: [],
          status: 'downloading',
          percent: 0,
        };
        state.jobs.push(job);
        return { ok: true, job };
      }
      case 'CANCEL_DOWNLOAD':
        state.jobs = state.jobs.filter((j) => j.jobId !== message.jobId);
        return { ok: true };
      case 'START_PREVIEW': {
        previewSeq += 1;
        return { ok: true, previewId: `preview-${previewSeq}`, ruleIds: [previewSeq] };
      }
      case 'ENSURE_PREVIEW_HEADER_RULES':
        return { ok: true };
      case 'STOP_PREVIEW':
        return { ok: true };
      case 'FOCUS_PAGE_VIDEO':
        return { ok: true, focused: true };
      default:
        return undefined;
    }
  });

  const connect = vi.fn((connectInfo?: { name?: string }) => {
    const port = {
      name: connectInfo?.name ?? '',
      disconnect: vi.fn(),
      onDisconnect: {
        addListener: vi.fn(),
      },
    };
    createdPorts.push(port);
    return port;
  });

  const chromeMock = {
    tabs: {
      query: vi.fn(async () => [{ id: 5, active: true, url: 'https://watch.example.com/' }]),
    },
    runtime: {
      connect,
      sendMessage,
      onMessage: {
        addListener: vi.fn((fn) => {
          listeners.push(fn);
        }),
        removeListener: vi.fn((fn) => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        }),
      },
    },
  };

  return {
    root,
    chromeMock,
    sentMessages,
    sendMessage,
    writeText,
    connect,
    createdPorts,
    setState: (next: TabStateResponse) => {
      state = structuredClone(next);
    },
    setInspectResult: (next: ManifestInspectionResult) => {
      inspectResult = structuredClone(next);
    },
    emitMessage: (message: unknown) => {
      const sendResponse = vi.fn();
      for (const listener of [...listeners]) {
        listener(message, {}, sendResponse);
      }
      return sendResponse;
    },
  };
}

describe('popup UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sorts hls/dash and direct video items before audio items', () => {
    const audio = makeItem({
      id: 'audio',
      kind: 'direct',
      extension: 'mp3',
      mimeType: 'audio/mpeg',
      detectedAt: 5000,
    });
    const directVideo = makeItem({
      id: 'video',
      kind: 'direct',
      extension: 'mp4',
      mimeType: 'video/mp4',
      detectedAt: 2000,
    });
    const hls = makeItem({
      id: 'hls',
      kind: 'hls',
      extension: 'm3u8',
      detectedAt: 1000,
    });
    const dash = makeItem({
      id: 'dash',
      kind: 'dash',
      extension: 'mpd',
      detectedAt: 3000,
    });

    const sorted = sortMediaItems([audio, directVideo, hls, dash]);
    expect(sorted.map((i) => i.id)).toEqual(['dash', 'hls', 'video', 'audio']);
  });

  it('loads active tab state on open without auto-inspecting streams and renders safely without HTML injection', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'aud-1',
          kind: 'direct',
          extension: 'mp3',
          mimeType: 'audio/mpeg',
          title: 'Track Audio',
          url: 'https://cdn.example.com/track.mp3',
        }),
        makeItem({
          id: 'hls-1',
          kind: 'hls',
          extension: 'm3u8',
          title: '<img src=x onerror=alert(1)> Stream Title',
          url: 'https://cdn.example.com/master.m3u8',
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    expect(h.sentMessages).toEqual([
      { type: 'GET_TAB_STATE', target: 'background', tabId: 5 },
    ]);
    expect(h.sentMessages.some((m) => m.type === 'INSPECT_STREAM')).toBe(false);

    // No injected <img> element from untrusted title
    expect(h.root.querySelector('img')).toBeNull();
    expect(h.root.textContent).toContain('<img src=x onerror=alert(1)> Stream Title');

    const titles = Array.from(h.root.querySelectorAll('.media-title')).map((el) => el.textContent);
    expect(titles).toEqual(['<img src=x onerror=alert(1)> Stream Title', 'Track Audio']);
  });

  it('restores active download progress on open and supports cancelling', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'vid-1',
          kind: 'direct',
          extension: 'mp4',
          title: 'Big Movie',
        }),
      ],
      jobs: [
        {
          jobId: 'job-active-1',
          itemId: 'vid-1',
          tabId: 5,
          filename: 'Big Movie.mp4',
          ruleIds: [],
          status: 'downloading',
          percent: 45,
          detail: 'Downloading segments...',
        },
      ],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    expect(h.root.textContent).toContain('45%');
    const cancelBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="cancel"]');
    expect(cancelBtn).not.toBeNull();
    expect(h.root.querySelector('button[data-action="download"]')).toBeNull();

    cancelBtn!.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'CANCEL_DOWNLOAD',
        target: 'background',
        jobId: 'job-active-1',
      }),
    );
  });

  it('loads HLS/DASH variants on explicit Load qualities click and sends selected variantId on Download', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'hls-1',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Adaptive Clip',
          url: 'https://cdn.example.com/master.m3u8',
        }),
      ],
      jobs: [],
    });
    h.setInspectResult({
      isLive: false,
      isDrm: false,
      variants: [
        {
          id: 'v-unsupported',
          label: '4K HEVC',
          container: 'unknown',
          url: 'https://cdn.example.com/4k.m3u8',
          supported: false,
          unsupportedReason: 'Unsupported codec',
        },
        {
          id: 'v-1080',
          label: '1080p',
          height: 1080,
          container: 'ts',
          url: 'https://cdn.example.com/1080.m3u8',
          supported: true,
        },
        {
          id: 'v-720',
          label: '720p',
          height: 720,
          container: 'ts',
          url: 'https://cdn.example.com/720.m3u8',
          supported: true,
        },
      ],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const inspectBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="inspect"]');
    expect(inspectBtn).not.toBeNull();
    inspectBtn!.click();

    await vi.waitFor(() =>
      expect(h.root.querySelector('select.variant-select')).not.toBeNull(),
    );

    const select = h.root.querySelector<HTMLSelectElement>('select.variant-select')!;
    const options = Array.from(select.options);
    expect(options[0].disabled).toBe(true);
    expect(options[1].disabled).toBe(false);
    expect(select.value).toBe('v-1080');

    select.value = 'v-720';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    const downloadBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="download"]')!;
    downloadBtn.click();

    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'START_DOWNLOAD',
        target: 'background',
        tabId: 5,
        itemId: 'hls-1',
        variantId: 'v-720',
      }),
    );
  });

  it('disables download with inline warning when stream inspection reports DRM or live', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dash-drm',
          kind: 'dash',
          extension: 'mpd',
          title: 'Protected Stream',
          url: 'https://cdn.example.com/manifest.mpd',
        }),
      ],
      jobs: [],
    });
    h.setInspectResult({
      isLive: false,
      isDrm: true,
      variants: [],
      error: 'DRM-protected streams are not supported.',
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    h.root.querySelector<HTMLButtonElement>('button[data-action="inspect"]')!.click();

    await vi.waitFor(() =>
      expect(h.root.textContent).toContain('DRM-protected streams are not supported.'),
    );
    const downloadBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="download"]')!;
    expect(downloadBtn.disabled).toBe(true);
  });

  it('handles DOWNLOAD_PROGRESS, TAB_STATE_UPDATED, ignores unrelated messages, supports Copy URL and Clear', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'direct-1',
          kind: 'direct',
          extension: 'mp4',
          title: 'Sample Video',
          url: 'https://cdn.example.com/sample.mp4',
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    // Unrelated background message should be ignored
    const sendResponse = h.emitMessage({
      type: 'GET_TAB_STATE',
      target: 'background',
      tabId: 5,
    });
    expect(sendResponse).not.toHaveBeenCalled();

    // Progress update for active tab updates UI
    h.emitMessage({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress: {
        jobId: 'j1',
        itemId: 'direct-1',
        tabId: 5,
        status: 'remuxing',
        percent: 90,
      },
    });
    expect(h.root.textContent).toContain('90%');
    expect(h.root.querySelector('button[data-action="cancel"]')).not.toBeNull();

    // Copy URL copies item.url
    h.root.querySelector<HTMLButtonElement>('button[data-action="copy"]')!.click();
    expect(h.writeText).toHaveBeenCalledWith('https://cdn.example.com/sample.mp4');

    // TAB_STATE_UPDATED refreshes state
    h.setState({
      items: [
        makeItem({
          id: 'direct-1',
          kind: 'direct',
          extension: 'mp4',
          title: 'Sample Video',
          url: 'https://cdn.example.com/sample.mp4',
        }),
        makeItem({
          id: 'direct-2',
          kind: 'direct',
          extension: 'webm',
          title: 'Second Video',
          url: 'https://cdn.example.com/second.webm',
        }),
      ],
      jobs: [],
    });
    h.emitMessage({ type: 'TAB_STATE_UPDATED', target: 'popup', tabId: 5 });
    await vi.waitFor(() => expect(h.root.textContent).toContain('Second Video'));

    // Clear removes items and renders empty state
    h.root.querySelector<HTMLButtonElement>('button[data-action="clear"]')!.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'CLEAR_TAB_STATE',
        target: 'background',
        tabId: 5,
      }),
    );
    await vi.waitFor(() =>
      expect(h.root.querySelectorAll('.media-card')).toHaveLength(0),
    );
  });

  it('prevents duplicate START_DOWNLOAD on rapid double-click and preserves newer non-queued progress', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'hls-dbl',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Double Click Video',
          url: 'https://cdn.example.com/dbl.m3u8',
        }),
      ],
      jobs: [],
    });

    let resolveStart!: (res: { ok: boolean; job: ActiveDownloadJob }) => void;
    const origSendMessage = h.sendMessage.getMockImplementation()!;
    h.sendMessage.mockImplementation((message: RuntimeMessage) => {
      if (message.type === 'START_DOWNLOAD') {
        h.sentMessages.push(message);
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return origSendMessage(message);
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const downloadBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="download"]')!;
    downloadBtn.click();

    const rerenderedBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="download"]')!;
    expect(rerenderedBtn.disabled).toBe(true);
    rerenderedBtn.click();

    expect(h.sentMessages.filter((m) => m.type === 'START_DOWNLOAD')).toHaveLength(1);

    // Simulate newer DOWNLOAD_PROGRESS arriving before START_DOWNLOAD resolves with queued
    h.emitMessage({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress: {
        jobId: 'job-hls-dbl',
        itemId: 'hls-dbl',
        tabId: 5,
        status: 'downloading',
        percent: 35,
      },
    });
    expect(h.root.textContent).toContain('Downloading 35%');

    resolveStart({
      ok: true,
      job: {
        jobId: 'job-hls-dbl',
        itemId: 'hls-dbl',
        tabId: 5,
        filename: 'Double Click Video.mp4',
        ruleIds: [],
        status: 'queued',
        percent: 0,
      },
    });

    await vi.waitFor(() => {
      expect(h.root.textContent).toContain('Downloading 35%');
      expect(h.root.textContent).not.toContain('Queued (0%)');
    });
  });

  it('keeps Load qualities and Download enabled after transient INSPECT_STREAM error so user can retry', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'hls-retry',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Flaky Stream',
          url: 'https://cdn.example.com/flaky.m3u8',
        }),
      ],
      jobs: [],
    });
    h.setInspectResult({
      isLive: false,
      isDrm: false,
      variants: [],
      error: 'Network timeout while loading manifest.',
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    h.root.querySelector<HTMLButtonElement>('button[data-action="inspect"]')!.click();

    await vi.waitFor(() =>
      expect(h.root.textContent).toContain('Network timeout while loading manifest.'),
    );

    const retryInspectBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="inspect"]');
    const downloadBtn = h.root.querySelector<HTMLButtonElement>('button[data-action="download"]');
    expect(retryInspectBtn).not.toBeNull();
    expect(retryInspectBtn!.disabled).toBe(false);
    expect(downloadBtn).not.toBeNull();
    expect(downloadBtn!.disabled).toBe(false);

    // Retrying succeeds and replaces inline error with quality selector
    h.setInspectResult({
      isLive: false,
      isDrm: false,
      variants: [
        {
          id: 'v-720',
          label: '720p',
          height: 720,
          container: 'ts',
          url: 'https://cdn.example.com/720.m3u8',
          supported: true,
        },
      ],
    });
    retryInspectBtn!.click();

    await vi.waitFor(() =>
      expect(h.root.querySelector('select.variant-select')).not.toBeNull(),
    );
    expect(h.root.textContent).not.toContain('Network timeout while loading manifest.');
  });

  it('renders video thumbnails with item/tab fallback, SVG fallback on error, and omits thumbnails on audio items', async () => {
    const h = setupPopupHarness({
      preview: {
        thumbnailDataUrl: 'data:image/jpeg;base64,TABTHUMB',
        posterUrl: 'https://cdn.example.com/tab-poster.jpg',
      },
      items: [
        makeItem({
          id: 'vid-own',
          kind: 'direct',
          extension: 'mp4',
          title: 'Own Thumb',
          thumbnailDataUrl: 'data:image/jpeg;base64,OWNTHUMB',
          posterUrl: 'https://cdn.example.com/own-poster.jpg',
          detectedAt: 4000,
        }),
        makeItem({
          id: 'vid-tab-fallback',
          kind: 'direct',
          extension: 'mp4',
          title: 'Tab Thumb Fallback',
          posterUrl: 'https://cdn.example.com/item-poster.jpg',
          detectedAt: 3000,
        }),
        makeItem({
          id: 'aud-1',
          kind: 'direct',
          extension: 'mp3',
          mimeType: 'audio/mpeg',
          title: 'Podcast Audio',
          detectedAt: 2000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const ownCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="vid-own"]')!;
    const ownImg = ownCard.querySelector<HTMLImageElement>('.media-thumb img')!;
    expect(ownImg).not.toBeNull();
    expect(ownImg.src).toBe('data:image/jpeg;base64,OWNTHUMB');

    const fallbackCard = h.root.querySelector<HTMLElement>(
      '.media-card[data-item-id="vid-tab-fallback"]',
    )!;
    const fallbackImg = fallbackCard.querySelector<HTMLImageElement>('.media-thumb img')!;
    expect(fallbackImg).not.toBeNull();
    expect(fallbackImg.src).toBe('data:image/jpeg;base64,TABTHUMB');

    // Image load error swaps to inline SVG placeholder
    fallbackImg.dispatchEvent(new Event('error'));
    expect(fallbackCard.querySelector('.media-thumb img')).toBeNull();
    expect(fallbackCard.querySelector('.media-thumb svg')).not.toBeNull();

    // Audio item has no thumbnail slot and no Preview button
    const audioCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="aud-1"]')!;
    expect(audioCard.querySelector('.media-thumb')).toBeNull();
    expect(audioCard.querySelector('button[data-action="preview"]')).toBeNull();

    // Also test poster fallback when neither item nor tab has thumbnailDataUrl
    const hPoster = setupPopupHarness({
      preview: { posterUrl: 'https://cdn.example.com/tab-poster.jpg' },
      items: [
        makeItem({
          id: 'vid-item-poster',
          kind: 'hls',
          extension: 'm3u8',
          url: 'https://cdn.example.com/p1.m3u8',
          posterUrl: 'https://cdn.example.com/item-poster.jpg',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'vid-tab-poster',
          kind: 'direct',
          extension: 'mp4',
          url: 'https://cdn.example.com/p2.mp4',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(hPoster.root, { chrome: hPoster.chromeMock as unknown as typeof chrome });

    const itemPosterImg = hPoster.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-item-poster"] .media-thumb img',
    )!;
    const tabPosterImg = hPoster.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-tab-poster"] .media-thumb img',
    )!;
    expect(itemPosterImg.src).toBe('https://cdn.example.com/item-poster.jpg');
    expect(tabPosterImg.src).toBe('https://cdn.example.com/tab-poster.jpg');
  });

  it('mounts on-demand direct/HLS preview with header rules, closes previous preview on switch, and sends STOP_PREVIEW on Close', async () => {
    class FakeLoader {
      load(
        _context: HlsLoaderContext,
        _config: HlsLoaderConfig,
        _callbacks: HlsLoaderCallbacks,
      ): void {}
    }

    class FakeHls {
      static Events = { ERROR: 'hlsError' };
      static DefaultConfig = { loader: FakeLoader };
      static isSupported = vi.fn(() => true);
      readonly config: { loader?: new () => { load: FakeLoader['load'] } };
      constructor(config: { loader?: new () => { load: FakeLoader['load'] } } = {}) {
        this.config = config;
      }
      on(): void {}
      loadSource(url: string): void {
        const LoaderCtor = this.config.loader!;
        const loader = new LoaderCtor();
        loader.load(
          { url, responseType: 'text', type: 'manifest' },
          { loadPolicy: {} },
          { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn() },
        );
      }
      attachMedia(): void {}
      destroy(): void {}
    }

    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'hls-1',
          kind: 'hls',
          extension: 'm3u8',
          title: 'HLS Video',
          url: 'https://cdn.example.com/master.m3u8',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'dir-1',
          kind: 'direct',
          extension: 'mp4',
          title: 'Direct Video',
          url: 'https://cdn.example.com/direct.mp4',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, {
      chrome: h.chromeMock as unknown as typeof chrome,
      HlsImpl: FakeHls as unknown as HlsStaticLike,
    });

    // No <video> mounted until Preview is clicked
    expect(h.root.querySelector('video')).toBeNull();

    // Open direct preview first
    const directCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dir-1"]')!;
    directCard.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();

    await vi.waitFor(() =>
      expect(directCard.querySelector('.preview-panel video')).not.toBeNull(),
    );
    expect(h.sentMessages).toContainEqual({
      type: 'START_PREVIEW',
      target: 'background',
      tabId: 5,
      itemId: 'dir-1',
      extraUrls: ['https://cdn.example.com/direct.mp4'],
    });
    expect(directCard.querySelector('button[data-action="close"]')).not.toBeNull();

    // Switch to HLS preview -> closes previous preview (STOP_PREVIEW) and mounts HLS preview
    const hlsCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="hls-1"]')!;
    hlsCard.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();

    await vi.waitFor(() =>
      expect(hlsCard.querySelector('.preview-panel video')).not.toBeNull(),
    );
    expect(directCard.querySelector('.preview-panel')).toBeNull();
    expect(h.sentMessages).toContainEqual({
      type: 'STOP_PREVIEW',
      target: 'background',
      previewId: 'preview-1',
    });
    expect(h.sentMessages).toContainEqual({
      type: 'START_PREVIEW',
      target: 'background',
      tabId: 5,
      itemId: 'hls-1',
      extraUrls: ['https://cdn.example.com/master.m3u8'],
    });
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'ENSURE_PREVIEW_HEADER_RULES',
        target: 'background',
        previewId: 'preview-2',
        urls: ['https://cdn.example.com/master.m3u8'],
      }),
    );

    // Clicking Close tears down video and sends STOP_PREVIEW
    hlsCard.querySelector<HTMLButtonElement>('button[data-action="close"]')!.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'STOP_PREVIEW',
        target: 'background',
        previewId: 'preview-2',
      }),
    );
    expect(hlsCard.querySelector('.preview-panel')).toBeNull();
    expect(h.root.querySelector('video')).toBeNull();
  });

  it('renders Focus button on dash items calling FOCUS_PAGE_VIDEO instead of Preview', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dash-1',
          kind: 'dash',
          extension: 'mpd',
          title: 'DASH Stream',
          url: 'https://cdn.example.com/manifest.mpd',
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const dashCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dash-1"]')!;
    expect(dashCard.querySelector('button[data-action="preview"]')).toBeNull();
    const focusBtn = dashCard.querySelector<HTMLButtonElement>('button[data-action="focus"]')!;
    expect(focusBtn).not.toBeNull();

    focusBtn.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'FOCUS_PAGE_VIDEO',
        target: 'background',
        tabId: 5,
        url: 'https://cdn.example.com/manifest.mpd',
      }),
    );
  });

  it('preserves the active <video> DOM element instance across DOWNLOAD_PROGRESS and TAB_STATE_UPDATED', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dir-active',
          kind: 'direct',
          extension: 'mp4',
          title: 'Active Preview Video',
          url: 'https://cdn.example.com/active.mp4',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const card = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dir-active"]')!;
    card.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();

    await vi.waitFor(() => expect(card.querySelector('.preview-panel video')).not.toBeNull());
    const videoBefore = card.querySelector('video')!;

    // Emit DOWNLOAD_PROGRESS
    h.emitMessage({
      type: 'DOWNLOAD_PROGRESS',
      target: 'popup',
      progress: {
        jobId: 'job-1',
        itemId: 'dir-active',
        tabId: 5,
        status: 'downloading',
        percent: 62,
      },
    });

    expect(card.querySelector('video')).toBe(videoBefore);
    expect(card.textContent).toContain('62%');

    // Emit TAB_STATE_UPDATED that adds a higher-ranked HLS item ahead of dir-active
    h.setState({
      items: [
        makeItem({
          id: 'dir-active',
          kind: 'direct',
          extension: 'mp4',
          title: 'Active Preview Video',
          url: 'https://cdn.example.com/active.mp4',
          detectedAt: 1000,
        }),
        makeItem({
          id: 'hls-new',
          kind: 'hls',
          extension: 'm3u8',
          title: 'New Top HLS',
          url: 'https://cdn.example.com/top.m3u8',
          detectedAt: 2000,
        }),
      ],
      jobs: [
        {
          jobId: 'job-1',
          itemId: 'dir-active',
          tabId: 5,
          filename: 'Active Preview Video.mp4',
          ruleIds: [],
          status: 'remuxing',
          percent: 88,
        },
      ],
    });
    h.emitMessage({ type: 'TAB_STATE_UPDATED', target: 'popup', tabId: 5 });

    await vi.waitFor(() => expect(h.root.textContent).toContain('New Top HLS'));
    expect(h.root.querySelector('.media-card[data-item-id="dir-active"] video')).toBe(videoBefore);
    expect(h.root.textContent).toContain('88%');
  });

  it('connects popup-preview port on initPopup and disconnects it on destroy()', async () => {
    const h = setupPopupHarness({ items: [], jobs: [] });
    const popup = await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    expect(h.connect).toHaveBeenCalledWith({ name: 'popup-preview' });
    expect(h.createdPorts).toHaveLength(1);
    expect(h.createdPorts[0].disconnect).not.toHaveBeenCalled();

    popup.destroy();
    expect(h.createdPorts[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('falls through empty or invalid thumbnailDataUrl values to valid fallbacks and sets img.loading lazy', async () => {
    const h = setupPopupHarness({
      preview: {
        thumbnailDataUrl: 'data:image/jpeg;base64,VALIDTABTHUMB',
        posterUrl: 'https://cdn.example.com/tab-poster.jpg',
      },
      items: [
        makeItem({
          id: 'vid-empty-thumb',
          kind: 'direct',
          extension: 'mp4',
          title: 'Empty Thumb',
          thumbnailDataUrl: '',
          posterUrl: 'https://cdn.example.com/item-poster-1.jpg',
          detectedAt: 3000,
        }),
        makeItem({
          id: 'vid-bad-data-thumb',
          kind: 'direct',
          extension: 'mp4',
          title: 'Bad Data Thumb',
          thumbnailDataUrl: 'data:text/plain,bad',
          posterUrl: 'https://cdn.example.com/item-poster-2.jpg',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'vid-uppercase-data',
          kind: 'direct',
          extension: 'mp4',
          title: 'Uppercase Data Thumb',
          thumbnailDataUrl: 'DATA:IMAGE/PNG;base64,UPPER',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const emptyThumbImg = h.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-empty-thumb"] .media-thumb img',
    )!;
    const badDataThumbImg = h.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-bad-data-thumb"] .media-thumb img',
    )!;
    const uppercaseThumbImg = h.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-uppercase-data"] .media-thumb img',
    )!;

    expect(emptyThumbImg).not.toBeNull();
    expect(emptyThumbImg.src).toBe('data:image/jpeg;base64,VALIDTABTHUMB');
    expect(emptyThumbImg.loading).toBe('lazy');

    expect(badDataThumbImg).not.toBeNull();
    expect(badDataThumbImg.src).toBe('data:image/jpeg;base64,VALIDTABTHUMB');
    expect(badDataThumbImg.loading).toBe('lazy');

    expect(uppercaseThumbImg).not.toBeNull();
    expect(uppercaseThumbImg.src).toBe('data:IMAGE/PNG;base64,UPPER');
    expect(uppercaseThumbImg.loading).toBe('lazy');

    // Without valid tabPreview.thumbnailDataUrl, bad item.thumbnailDataUrl falls through to item.posterUrl and tabPreview.posterUrl
    const hPosterFallback = setupPopupHarness({
      preview: {
        thumbnailDataUrl: 'data:text/html,bad',
        posterUrl: 'https://cdn.example.com/tab-poster.jpg',
      },
      items: [
        makeItem({
          id: 'vid-item-poster-fallback',
          kind: 'direct',
          extension: 'mp4',
          thumbnailDataUrl: 'data:text/plain,bad',
          posterUrl: 'https://cdn.example.com/item-poster.jpg',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'vid-tab-poster-fallback',
          kind: 'direct',
          extension: 'mp4',
          thumbnailDataUrl: '',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(hPosterFallback.root, {
      chrome: hPosterFallback.chromeMock as unknown as typeof chrome,
    });

    const itemPosterImg = hPosterFallback.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-item-poster-fallback"] .media-thumb img',
    )!;
    const tabPosterImg = hPosterFallback.root.querySelector<HTMLImageElement>(
      '.media-card[data-item-id="vid-tab-poster-fallback"] .media-thumb img',
    )!;
    expect(itemPosterImg.src).toBe('https://cdn.example.com/item-poster.jpg');
    expect(tabPosterImg.src).toBe('https://cdn.example.com/tab-poster.jpg');
  });

  it('ignores stale START_PREVIEW failures when superseded by a newer preview request', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dir-a',
          kind: 'direct',
          extension: 'mp4',
          title: 'Video A',
          url: 'https://cdn.example.com/a.mp4',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'dir-b',
          kind: 'direct',
          extension: 'mp4',
          title: 'Video B',
          url: 'https://cdn.example.com/b.mp4',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    let resolveFirstStart!: (val: { ok: boolean; error?: string }) => void;
    let rejectFirstStart!: (err: unknown) => void;
    let startCallCount = 0;
    const origSendMessage = h.sendMessage.getMockImplementation()!;
    h.sendMessage.mockImplementation(async (message: RuntimeMessage) => {
      if (message.type === 'START_PREVIEW') {
        startCallCount += 1;
        if (startCallCount === 1) {
          h.sentMessages.push(message);
          return new Promise<any>((res) => {
            resolveFirstStart = res;
          });
        }
        if (startCallCount === 3) {
          h.sentMessages.push(message);
          return new Promise<any>((_res, rej) => {
            rejectFirstStart = rej;
          });
        }
      }
      return origSendMessage(message);
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const cardA = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dir-a"]')!;
    const cardB = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dir-b"]')!;

    cardA.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();
    await vi.waitFor(() => expect(resolveFirstStart).toBeTypeOf('function'));

    cardB.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();
    await vi.waitFor(() => expect(cardB.querySelector('.preview-panel video')).not.toBeNull());

    resolveFirstStart({ ok: false, error: 'Stale start failure' });
    await Promise.resolve();
    await Promise.resolve();

    expect(cardA.querySelector('.inline-warning')).toBeNull();
    expect(cardB.querySelector('.preview-panel video')).not.toBeNull();

    cardB.querySelector<HTMLButtonElement>('button[data-action="close"]')!.click();
    await vi.waitFor(() => expect(cardB.querySelector('.preview-panel')).toBeNull());

    cardA.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();
    await vi.waitFor(() => expect(rejectFirstStart).toBeTypeOf('function'));

    cardB.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();
    await vi.waitFor(() => expect(cardB.querySelector('.preview-panel video')).not.toBeNull());

    rejectFirstStart(new Error('Stale network rejection'));
    await Promise.resolve();
    await Promise.resolve();

    expect(cardA.querySelector('.inline-warning')).toBeNull();
  });

  it('clears prior inline warning from DOM when FOCUS_PAGE_VIDEO succeeds', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dash-focus',
          kind: 'dash',
          extension: 'mpd',
          title: 'DASH Focus',
          url: 'https://cdn.example.com/focus.mpd',
        }),
      ],
      jobs: [],
    });

    let focusShouldFail = true;
    const origSendMessage = h.sendMessage.getMockImplementation()!;
    h.sendMessage.mockImplementation(async (message: RuntimeMessage) => {
      if (message.type === 'FOCUS_PAGE_VIDEO') {
        h.sentMessages.push(message);
        return focusShouldFail
          ? { ok: true, focused: false }
          : { ok: true, focused: true };
      }
      return origSendMessage(message);
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const dashCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dash-focus"]')!;
    dashCard.querySelector<HTMLButtonElement>('button[data-action="focus"]')!.click();

    await vi.waitFor(() =>
      expect(dashCard.querySelector('.inline-warning')?.textContent).toContain(
        'No matching video element found on the page.',
      ),
    );

    focusShouldFail = false;
    dashCard.querySelector<HTMLButtonElement>('button[data-action="focus"]')!.click();

    await vi.waitFor(() =>
      expect(dashCard.querySelector('.inline-warning')).toBeNull(),
    );
  });

  it('formats MM:SS and H:MM:SS duration badges on video thumbnails and audio badge chips', async () => {
    const h = setupPopupHarness({
      preview: { durationSeconds: 3665 },
      items: [
        makeItem({
          id: 'vid-mmss',
          kind: 'direct',
          extension: 'mp4',
          title: 'Short Video',
          url: 'https://cdn.example.com/short.mp4',
          durationSeconds: 283,
          detectedAt: 4000,
        }),
        makeItem({
          id: 'vid-fallback-hhmmss',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Long Stream',
          url: 'https://cdn.example.com/long.m3u8',
          detectedAt: 3000,
        }),
        makeItem({
          id: 'vid-invalid-dur',
          kind: 'direct',
          extension: 'mp4',
          title: 'Zero Duration',
          url: 'https://cdn.example.com/zero.mp4',
          durationSeconds: 0,
          detectedAt: 2000,
        }),
        makeItem({
          id: 'aud-dur',
          kind: 'direct',
          extension: 'mp3',
          mimeType: 'audio/mpeg',
          title: 'Track With Duration',
          url: 'https://cdn.example.com/track.mp3',
          durationSeconds: 185,
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const shortCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="vid-mmss"]')!;
    expect(shortCard.querySelector('.thumb-wrap .thumb-duration')?.textContent).toBe('04:43');

    const longCard = h.root.querySelector<HTMLElement>(
      '.media-card[data-item-id="vid-fallback-hhmmss"]',
    )!;
    expect(longCard.querySelector('.thumb-wrap .thumb-duration')?.textContent).toBe('1:01:05');

    // Note: vid-invalid-dur has durationSeconds: 0 (not positive), so it should NOT show 00:00
    // (either falls back to tabPreview or omits if invalid; specifically never '00:00')
    const zeroCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="vid-invalid-dur"]')!;
    expect(zeroCard.querySelector('.thumb-duration')?.textContent).not.toBe('00:00');

    const audioCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="aud-dur"]')!;
    expect(audioCard.querySelector('.thumb-wrap')).toBeNull();
    expect(audioCard.querySelector('.badge-duration')?.textContent).toBe('03:05');
  });

  it('supports 200ms hover-to-preview, mouseleave cancel, close suppression, and click toggle on .thumb-wrap', async () => {
    vi.useFakeTimers();

    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'dir-hover',
          kind: 'direct',
          extension: 'mp4',
          title: 'Hover Video',
          url: 'https://cdn.example.com/hover.mp4',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'dash-no-hover',
          kind: 'dash',
          extension: 'mpd',
          title: 'DASH Video',
          url: 'https://cdn.example.com/dash.mpd',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const dirCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dir-hover"]')!;
    const thumbWrap = dirCard.querySelector<HTMLElement>('.thumb-wrap')!;
    expect(thumbWrap).not.toBeNull();
    expect(thumbWrap.querySelector('.thumb-play-overlay')).not.toBeNull();

    const dashCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dash-no-hover"]')!;
    const dashThumb = dashCard.querySelector<HTMLElement>('.thumb-wrap')!;
    expect(dashThumb.querySelector('.thumb-play-overlay')).toBeNull();

    // Hovering DASH thumb does not trigger preview
    dashThumb.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(250);
    expect(h.sentMessages.some((m) => m.type === 'START_PREVIEW')).toBe(false);

    // Leaving before 200ms cancels hover preview
    thumbWrap.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(150);
    thumbWrap.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(200);
    expect(h.sentMessages.some((m) => m.type === 'START_PREVIEW')).toBe(false);

    // Hovering for 200ms triggers START_PREVIEW
    thumbWrap.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel video')).not.toBeNull());
    expect(h.sentMessages.filter((m) => m.type === 'START_PREVIEW')).toHaveLength(1);

    // Explicit Close suppresses immediate hover re-trigger until mouseleave
    dirCard.querySelector<HTMLButtonElement>('button[data-action="close"]')!.click();
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel')).toBeNull());

    thumbWrap.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(250);
    expect(h.sentMessages.filter((m) => m.type === 'START_PREVIEW')).toHaveLength(1);

    // After mouseleave, hovering again triggers preview
    thumbWrap.dispatchEvent(new MouseEvent('mouseleave'));
    thumbWrap.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel video')).not.toBeNull());
    expect(h.sentMessages.filter((m) => m.type === 'START_PREVIEW')).toHaveLength(2);

    // Clicking .thumb-wrap immediately toggles preview off, then back on
    thumbWrap.click();
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel')).toBeNull());
    expect(h.sentMessages.filter((m) => m.type === 'STOP_PREVIEW')).toHaveLength(2);

    thumbWrap.click();
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel video')).not.toBeNull());
    expect(h.sentMessages.filter((m) => m.type === 'START_PREVIEW')).toHaveLength(3);

    // Leaving .thumb-wrap BEFORE clicking Close must NOT suppress the next hover
    thumbWrap.dispatchEvent(new MouseEvent('mouseleave'));
    dirCard.querySelector<HTMLButtonElement>('button[data-action="close"]')!.click();
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel')).toBeNull());

    thumbWrap.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(dirCard.querySelector('.preview-panel video')).not.toBeNull());
    expect(h.sentMessages.filter((m) => m.type === 'START_PREVIEW')).toHaveLength(4);
  });

  it('renders distinct .media-url labels when multiple items share hostname/lastSegment and warns when hasAudio is false', async () => {
    const h = setupPopupHarness({
      items: [
        makeItem({
          id: 'hls-path-1',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Stream 1080p',
          url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/123/itag/137/file/index.m3u8',
          detectedAt: 4000,
        }),
        makeItem({
          id: 'hls-path-2',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Stream Audio',
          url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/123/itag/140/file/index.m3u8',
          detectedAt: 3000,
        }),
        makeItem({
          id: 'hls-query-1',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Query Stream A',
          url: 'https://edge.example.com/live/index.m3u8?itag=137&id=alpha',
          detectedAt: 2000,
        }),
        makeItem({
          id: 'hls-query-2',
          kind: 'hls',
          extension: 'm3u8',
          title: 'Query Stream B',
          url: 'https://edge.example.com/live/index.m3u8?itag=140&id=alpha',
          detectedAt: 1000,
        }),
      ],
      jobs: [],
    });

    h.setInspectResult({
      isLive: false,
      isDrm: false,
      hasAudio: false,
      variants: [
        {
          id: 'v-1080-noaudio',
          label: '1080p',
          height: 1080,
          container: 'fmp4',
          url: 'https://manifest.googlevideo.com/video.m3u8',
          hasAudio: false,
          supported: true,
        },
      ],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const pathLabel1 = h.root.querySelector(
      '.media-card[data-item-id="hls-path-1"] .media-url',
    )?.textContent;
    const pathLabel2 = h.root.querySelector(
      '.media-card[data-item-id="hls-path-2"] .media-url',
    )?.textContent;
    expect(pathLabel1).toBeTruthy();
    expect(pathLabel2).toBeTruthy();
    expect(pathLabel1).not.toBe(pathLabel2);
    expect(pathLabel1).toContain('137');
    expect(pathLabel2).toContain('140');

    const queryLabel1 = h.root.querySelector(
      '.media-card[data-item-id="hls-query-1"] .media-url',
    )?.textContent;
    const queryLabel2 = h.root.querySelector(
      '.media-card[data-item-id="hls-query-2"] .media-url',
    )?.textContent;
    expect(queryLabel1).not.toBe(queryLabel2);
    expect(queryLabel1).toContain('itag=137');
    expect(queryLabel2).toContain('itag=140');

    // Inspect hls-path-1 and verify video-only warning & option suffix while Download stays enabled
    const card1 = h.root.querySelector<HTMLElement>('.media-card[data-item-id="hls-path-1"]')!;
    card1.querySelector<HTMLButtonElement>('button[data-action="inspect"]')!.click();

    await vi.waitFor(() => expect(card1.querySelector('select.variant-select')).not.toBeNull());
    const optionText = card1.querySelector('select.variant-select option')!.textContent!;
    expect(optionText).toContain('video only');
    expect(card1.textContent?.toLowerCase()).toContain('video only');
    expect(card1.querySelector<HTMLButtonElement>('button[data-action="download"]')!.disabled).toBe(
      false,
    );
  });

  it('renders YouTube cards with YT badge, immediate quality dropdown, Focus/Preview switching, Download, and cipheredOnly warning', async () => {
    const directItem = makeItem({
      id: 'dir-low',
      kind: 'direct',
      extension: 'mp4',
      title: 'Direct Lower',
      detectedAt: 9000,
    });
    const ytItem = makeItem({
      id: 'yt:abc123',
      kind: 'youtube',
      extension: 'mp4',
      title: 'YouTube Demo',
      url: 'https://www.youtube.com/watch?v=abc123',
      durationSeconds: 305,
      posterUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
      detectedAt: 5000,
      youtubeVariants: [
        {
          id: 'yt-adaptive-137',
          label: '1080p MP4',
          height: 1080,
          container: 'fmp4',
          url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
          audioUrl: 'https://rr1.googlevideo.com/videoplayback?itag=140',
          hasAudio: true,
          supported: true,
        },
        {
          id: 'yt-muxed-18',
          label: '360p MP4',
          height: 360,
          container: 'fmp4',
          url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
          hasAudio: true,
          supported: true,
        },
      ],
    });
    const ytCiphered = makeItem({
      id: 'yt:ciphered',
      kind: 'youtube',
      extension: 'mp4',
      title: 'Ciphered Video',
      url: 'https://www.youtube.com/watch?v=ciphered',
      detectedAt: 4000,
      youtubeVariants: [],
      cipheredOnly: true,
    });
    const ytEmpty = makeItem({
      id: 'yt:empty',
      kind: 'youtube',
      extension: 'mp4',
      title: 'Empty Variants Video',
      url: 'https://www.youtube.com/watch?v=empty',
      detectedAt: 3000,
      youtubeVariants: [],
      cipheredOnly: false,
    });

    expect(sortMediaItems([directItem, ytItem]).map((i) => i.id)).toEqual([
      'yt:abc123',
      'dir-low',
    ]);

    const h = setupPopupHarness({
      items: [directItem, ytItem, ytCiphered, ytEmpty],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    // No INSPECT_STREAM call needed for YouTube cards
    expect(h.sentMessages.some((m) => m.type === 'INSPECT_STREAM')).toBe(false);

    const ytCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="yt:abc123"]')!;
    expect(ytCard.querySelector('.badge-youtube')?.textContent).toBe('YT');
    expect(ytCard.querySelector('.thumb-duration')?.textContent).toBe('05:05');
    expect(ytCard.querySelector('button[data-action="inspect"]')).toBeNull();

    // Paired adaptive variant initially selected -> Focus present, Preview absent
    const select = ytCard.querySelector<HTMLSelectElement>('select.variant-select')!;
    expect(select).not.toBeNull();
    expect(select.value).toBe('yt-adaptive-137');
    expect(ytCard.querySelector('button[data-action="focus"]')).not.toBeNull();
    expect(ytCard.querySelector('button[data-action="preview"]')).toBeNull();

    // Switching to muxed direct variant enables Preview
    select.value = 'yt-muxed-18';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(ytCard.querySelector('button[data-action="preview"]')).not.toBeNull();
    expect(ytCard.querySelector('button[data-action="focus"]')).not.toBeNull();

    // Preview on muxed YouTube variant uses variant.url
    ytCard.querySelector<HTMLButtonElement>('button[data-action="preview"]')!.click();
    await vi.waitFor(() => expect(ytCard.querySelector('.preview-panel video')).not.toBeNull());
    expect(h.sentMessages).toContainEqual({
      type: 'START_PREVIEW',
      target: 'background',
      tabId: 5,
      itemId: 'yt:abc123',
      extraUrls: ['https://rr1.googlevideo.com/videoplayback?itag=18'],
    });

    // Download sends selected variantId
    ytCard.querySelector<HTMLButtonElement>('button[data-action="download"]')!.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'START_DOWNLOAD',
        target: 'background',
        tabId: 5,
        itemId: 'yt:abc123',
        variantId: 'yt-muxed-18',
      }),
    );

    // Focus button sends FOCUS_PAGE_VIDEO
    ytCard.querySelector<HTMLButtonElement>('button[data-action="focus"]')!.click();
    await vi.waitFor(() =>
      expect(h.sentMessages).toContainEqual({
        type: 'FOCUS_PAGE_VIDEO',
        target: 'background',
        tabId: 5,
        url: 'https://www.youtube.com/watch?v=abc123',
      }),
    );

    // Ciphered-only YouTube card shows inline warning and disables Download
    const cipherCard = h.root.querySelector<HTMLElement>(
      '.media-card[data-item-id="yt:ciphered"]',
    )!;
    expect(cipherCard.querySelector('.inline-warning')?.textContent).toContain('signatureCipher');
    expect(cipherCard.querySelector<HTMLButtonElement>('button[data-action="download"]')!.disabled).toBe(
      true,
    );
    expect(cipherCard.querySelector('button[data-action="inspect"]')).toBeNull();

    // Non-ciphered YouTube card with empty variants hides Load qualities, disables Download, and shows message
    const emptyCard = h.root.querySelector<HTMLElement>(
      '.media-card[data-item-id="yt:empty"]',
    )!;
    expect(emptyCard.querySelector('button[data-action="inspect"]')).toBeNull();
    expect(emptyCard.querySelector<HTMLButtonElement>('button[data-action="download"]')!.disabled).toBe(
      true,
    );
    expect(emptyCard.querySelector('.inline-warning')?.textContent).toContain(
      'No downloadable YouTube stream variants found.',
    );
  });

  it('omits misleading manifest size badges on HLS and DASH items while keeping direct file sizes', async () => {
    const hlsWithManifestSize = makeItem({
      id: 'hls-size',
      kind: 'hls',
      extension: 'm3u8',
      sizeBytes: 9932,
      url: 'https://manifest.googlevideo.com/playlist/index.m3u8',
      detectedAt: 2000,
    });
    const dashWithManifestSize = makeItem({
      id: 'dash-size',
      kind: 'dash',
      extension: 'mpd',
      sizeBytes: 4710,
      url: 'https://cdn.example.com/manifest.mpd',
      detectedAt: 1500,
    });
    const directWithSize = makeItem({
      id: 'direct-size',
      kind: 'direct',
      extension: 'mp4',
      sizeBytes: 31_457_280,
      url: 'https://cdn.example.com/clip.mp4',
      detectedAt: 1000,
    });

    const h = setupPopupHarness({
      items: [hlsWithManifestSize, dashWithManifestSize, directWithSize],
      jobs: [],
    });

    await initPopup(h.root, { chrome: h.chromeMock as unknown as typeof chrome });

    const hlsCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="hls-size"]')!;
    const dashCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="dash-size"]')!;
    const directCard = h.root.querySelector<HTMLElement>('.media-card[data-item-id="direct-size"]')!;

    expect(hlsCard.querySelector('.badge-size')).toBeNull();
    expect(dashCard.querySelector('.badge-size')).toBeNull();
    expect(directCard.querySelector('.badge-size')?.textContent).toBe('30.0 MB');
  });
});
