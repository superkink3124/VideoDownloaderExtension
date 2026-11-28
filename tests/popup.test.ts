import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initPopup, sortMediaItems, type TabStateResponse } from '../src/popup/index';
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
    title: overrides.title,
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

  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (res?: unknown) => void) => boolean | void
  > = [];
  const sentMessages: RuntimeMessage[] = [];
  const writeText = vi.fn(async () => undefined);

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
      default:
        return undefined;
    }
  });

  const chromeMock = {
    tabs: {
      query: vi.fn(async () => [{ id: 5, active: true, url: 'https://watch.example.com/' }]),
    },
    runtime: {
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
});
