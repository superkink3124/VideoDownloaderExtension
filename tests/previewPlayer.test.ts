import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mountVideoPreview,
  type HlsLoaderCallbacks,
  type HlsLoaderConfig,
  type HlsLoaderContext,
  type HlsStaticLike,
} from '../src/popup/previewPlayer';

function createDeferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeHlsHarness(options: { isSupported?: boolean } = {}) {
  const superLoadCalls: Array<{
    context: HlsLoaderContext;
    config: HlsLoaderConfig;
    callbacks: HlsLoaderCallbacks;
  }> = [];
  const instances: FakeHls[] = [];

  class FakeBaseLoader {
    abortCalls = 0;
    destroyCalls = 0;
    context: HlsLoaderContext | null = null;
    stats = { aborted: false };

    load(
      context: HlsLoaderContext,
      config: HlsLoaderConfig,
      callbacks: HlsLoaderCallbacks,
    ): void {
      superLoadCalls.push({ context, config, callbacks });
    }

    abort(): void {
      this.abortCalls += 1;
    }

    destroy(): void {
      this.destroyCalls += 1;
    }
  }

  class FakeHls {
    static Events = { ERROR: 'hlsError' };
    static DefaultConfig = { loader: FakeBaseLoader };
    static isSupported = vi.fn(() => options.isSupported ?? true);

    readonly config: { loader?: typeof FakeBaseLoader; [key: string]: unknown };
    readonly listeners = new Map<string, Array<(event: string, data: unknown) => void>>();
    readonly loadSourceCalls: string[] = [];
    readonly attachMediaCalls: HTMLMediaElement[] = [];
    destroyCalls = 0;

    constructor(userConfig: { loader?: typeof FakeBaseLoader; [key: string]: unknown } = {}) {
      this.config = userConfig;
      instances.push(this);
    }

    on(event: string, listener: (event: string, data: unknown) => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }

    emit(event: string, data: unknown): void {
      for (const listener of this.listeners.get(event) ?? []) {
        listener(event, data);
      }
    }

    loadSource(url: string): void {
      this.loadSourceCalls.push(url);
    }

    attachMedia(media: HTMLMediaElement): void {
      this.attachMediaCalls.push(media);
    }

    destroy(): void {
      this.destroyCalls += 1;
    }
  }

  return {
    HlsImpl: FakeHls as unknown as HlsStaticLike,
    FakeHls,
    instances,
    superLoadCalls,
  };
}

describe('mountVideoPreview', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="host"></div>';
    vi.restoreAllMocks();
  });

  it('mounts a muted inline direct <video> with preload metadata, forwards errors, and cleans up on destroy', () => {
    const container = document.getElementById('host')!;
    const onError = vi.fn();

    const handle = mountVideoPreview({
      container,
      url: 'https://cdn.example.com/sample.mp4',
      kind: 'direct',
      onError,
    });

    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video!.controls).toBe(true);
    expect(video!.muted).toBe(true);
    expect(video!.playsInline).toBe(true);
    expect(video!.preload).toBe('metadata');
    expect(video!.src).toBe('https://cdn.example.com/sample.mp4');

    video!.dispatchEvent(new Event('error'));
    expect(onError).toHaveBeenCalledTimes(1);

    const pauseSpy = vi.spyOn(video!, 'pause').mockImplementation(() => undefined);
    const loadSpy = vi.spyOn(video!, 'load').mockImplementation(() => undefined);

    handle.destroy();

    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(video!.hasAttribute('src')).toBe(false);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('video')).toBeNull();

    // Error events after destroy must not notify onError
    video!.dispatchEvent(new Event('error'));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('wraps Hls.DefaultConfig.loader so ensureUrls finishes before super.load for manifest, level, key, and segment requests', async () => {
    const container = document.getElementById('host')!;
    const harness = createFakeHlsHarness({ isSupported: true });

    const deferredByUrl = new Map<string, ReturnType<typeof createDeferred>>();
    const ensureUrls = vi.fn((urls: string[]) => {
      const d = createDeferred();
      deferredByUrl.set(urls[0], d);
      return d.promise;
    });

    const handle = mountVideoPreview({
      container,
      url: 'https://cdn.example.com/master.m3u8',
      kind: 'hls',
      ensureUrls,
      HlsImpl: harness.HlsImpl,
    });

    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video!.controls).toBe(true);
    expect(video!.muted).toBe(true);
    expect(video!.playsInline).toBe(true);

    expect(harness.instances).toHaveLength(1);
    const hlsInstance = harness.instances[0];
    expect(hlsInstance.loadSourceCalls).toEqual(['https://cdn.example.com/master.m3u8']);
    expect(hlsInstance.attachMediaCalls).toEqual([video]);

    const WrappedLoader = hlsInstance.config.loader!;
    expect(WrappedLoader).toBeDefined();

    const urls = [
      'https://cdn.example.com/master.m3u8',
      'https://edge.example.com/720p/index.m3u8',
      'https://keys.example.com/key.bin',
      'https://seg.example.com/seg-1.ts',
    ];

    const loaders = urls.map((u) => {
      const loader = new WrappedLoader();
      loader.load(
        { url: u, responseType: 'text', type: 'manifest' },
        { loadPolicy: {} },
        {
          onSuccess: vi.fn(),
          onError: vi.fn(),
          onTimeout: vi.fn(),
        },
      );
      return loader;
    });

    // While ensureUrls promises are unresolved, super.load must not be called
    await Promise.resolve();
    expect(ensureUrls).toHaveBeenCalledTimes(4);
    expect(harness.superLoadCalls).toHaveLength(0);

    // Abort the last loader before its ensureUrls resolves
    loaders[3].abort();

    for (const u of urls) {
      deferredByUrl.get(u)!.resolve();
    }
    await vi.waitFor(() => expect(harness.superLoadCalls).toHaveLength(3));
    expect(harness.superLoadCalls.map((c) => c.context.url)).toEqual(urls.slice(0, 3));

    handle.destroy();
  });

  it('forwards only fatal HLS errors to onError and tears down hls.js and <video> on destroy', () => {
    const container = document.getElementById('host')!;
    const harness = createFakeHlsHarness({ isSupported: true });
    const onError = vi.fn();

    const handle = mountVideoPreview({
      container,
      url: 'https://cdn.example.com/master.m3u8',
      kind: 'hls',
      onError,
      HlsImpl: harness.HlsImpl,
    });

    const video = container.querySelector('video')!;
    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => undefined);
    const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => undefined);
    const hlsInstance = harness.instances[0];

    // Non-fatal error should be ignored
    hlsInstance.emit('hlsError', {
      fatal: false,
      details: 'bufferStalledError',
      error: new Error('stalled'),
    });
    expect(onError).not.toHaveBeenCalled();

    // Fatal error should invoke onError
    hlsInstance.emit('hlsError', {
      fatal: true,
      details: 'manifestLoadError',
      error: new Error('HTTP 403 Forbidden'),
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain('403');

    handle.destroy();
    expect(hlsInstance.destroyCalls).toBe(1);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(video.hasAttribute('src')).toBe(false);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('video')).toBeNull();
  });

  it('falls back to native HLS when supported, or reports error when unsupported', async () => {
    const container = document.getElementById('host')!;
    const harness = createFakeHlsHarness({ isSupported: false });
    const ensureUrls = vi.fn(async () => undefined);
    const onError = vi.fn();

    const origCanPlayType = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = vi.fn((): CanPlayTypeResult => 'maybe');

    try {
      const handle = mountVideoPreview({
        container,
        url: 'https://cdn.example.com/native.m3u8',
        kind: 'hls',
        ensureUrls,
        onError,
        HlsImpl: harness.HlsImpl,
      });

      await vi.waitFor(() =>
        expect(container.querySelector('video')?.src).toBe('https://cdn.example.com/native.m3u8'),
      );
      expect(ensureUrls).toHaveBeenCalledWith(['https://cdn.example.com/native.m3u8']);
      handle.destroy();

      // Unsupported case
      HTMLMediaElement.prototype.canPlayType = vi.fn((): CanPlayTypeResult => '');
      mountVideoPreview({
        container,
        url: 'https://cdn.example.com/unsupported.m3u8',
        kind: 'hls',
        onError,
        HlsImpl: harness.HlsImpl,
      });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(container.querySelector('video')).toBeNull();
    } finally {
      HTMLMediaElement.prototype.canPlayType = origCanPlayType;
    }
  });

  it('sets loader.context immediately in load() and invokes onAbort once with stats.aborted = true on repeated pre-load abort()', async () => {
    const container = document.getElementById('host')!;
    const harness = createFakeHlsHarness({ isSupported: true });
    const deferred = createDeferred();
    const ensureUrls = vi.fn(() => deferred.promise);

    const handle = mountVideoPreview({
      container,
      url: 'https://cdn.example.com/master.m3u8',
      kind: 'hls',
      ensureUrls,
      HlsImpl: harness.HlsImpl,
    });

    const WrappedLoader = harness.instances[0].config.loader!;
    const loader = new WrappedLoader();
    const context: HlsLoaderContext = {
      url: 'https://cdn.example.com/key.bin',
      responseType: 'arraybuffer',
      type: 'key',
    };
    const onAbort = vi.fn();

    loader.load(
      context,
      { loadPolicy: {} },
      {
        onSuccess: vi.fn(),
        onError: vi.fn(),
        onTimeout: vi.fn(),
        onAbort,
      },
    );

    expect(loader.context).toBe(context);
    expect(harness.superLoadCalls).toHaveLength(0);

    loader.abort?.();
    loader.abort?.();

    expect(loader.stats.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onAbort).toHaveBeenCalledWith(loader.stats, context, null);

    deferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.superLoadCalls).toHaveLength(0);

    handle.destroy();
  });
});
