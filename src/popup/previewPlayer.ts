import Hls from 'hls.js/light';

export interface HlsLoaderContext {
  url: string;
  responseType: string;
  type: string;
  [key: string]: unknown;
}

export interface HlsLoaderConfig {
  loadPolicy?: unknown;
  [key: string]: unknown;
}

export interface HlsLoaderCallbacks {
  onSuccess: (...args: any[]) => void;
  onError: (...args: any[]) => void;
  onTimeout: (...args: any[]) => void;
  onAbort?: (...args: any[]) => void;
  onProgress?: (...args: any[]) => void;
}

export interface HlsLoaderInstance {
  load(
    context: any,
    config: any,
    callbacks: any,
  ): void;
  abort?(): void;
  destroy?(): void;
  context?: any;
  stats?: any;
}

export type HlsLoaderConstructor = new (config: any) => HlsLoaderInstance;

export interface HlsErrorEventData {
  fatal: boolean;
  details?: string;
  reason?: string;
  error?: Error;
  err?: { message?: string };
  response?: { code?: number; text?: string };
}

export interface HlsInstanceLike {
  on(event: any, listener: (event: any, data: HlsErrorEventData) => void): void;
  loadSource(url: string): void;
  attachMedia(media: HTMLMediaElement): void;
  destroy(): void;
}

export interface HlsStaticLike {
  isSupported(): boolean;
  Events: { ERROR: any };
  DefaultConfig: { loader: HlsLoaderConstructor };
  new (config?: any): HlsInstanceLike;
}

export interface MountVideoPreviewOptions {
  container: HTMLElement;
  url: string;
  kind: 'direct' | 'hls';
  ensureUrls?: (urls: string[]) => Promise<void>;
  onError?: (msg: string) => void;
  HlsImpl?: HlsStaticLike;
}

function formatVideoElementError(video: HTMLVideoElement): string {
  const mediaError = video.error;
  if (mediaError?.message) {
    return mediaError.message;
  }
  if (mediaError?.code) {
    return `Unable to preview video (code ${mediaError.code}).`;
  }
  return 'Unable to preview video.';
}

function formatHlsError(data: HlsErrorEventData): string {
  if (data.error?.message) {
    return data.error.message;
  }
  if (data.err?.message) {
    return data.err.message;
  }
  if (data.reason) {
    return data.reason;
  }
  if (data.response?.code) {
    return `HLS preview failed (HTTP ${data.response.code}).`;
  }
  if (data.details) {
    return `HLS preview error (${data.details}).`;
  }
  return 'Unable to preview HLS stream.';
}

function resetAndDetachVideo(video: HTMLVideoElement): void {
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.remove();
}

function invokeEnsureUrls(
  ensureUrls: ((urls: string[]) => Promise<void>) | undefined,
  url: string,
): Promise<void> {
  if (!ensureUrls) {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(ensureUrls([url])).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

/**
 * Mounts an on-demand muted inline `<video>` preview for direct media or HLS streams.
 * For HLS streams, wraps `Hls.DefaultConfig.loader` so declarativeNetRequest header rules
 * are provisioned via `ensureUrls` before each manifest, key, or segment request executes.
 */
export function mountVideoPreview(
  options: MountVideoPreviewOptions,
): { destroy: () => void } {
  const { container, url, kind, ensureUrls, onError } = options;
  const HlsCtor: HlsStaticLike = options.HlsImpl ?? Hls;

  container.replaceChildren();

  const video = document.createElement('video');
  video.className = 'preview-video';
  video.controls = true;
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');

  let destroyed = false;
  let hlsInstance: HlsInstanceLike | null = null;

  const handleVideoError = (): void => {
    if (destroyed) {
      return;
    }
    onError?.(formatVideoElementError(video));
  };

  const cleanup = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    video.removeEventListener('error', handleVideoError);
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    resetAndDetachVideo(video);
  };

  if (kind === 'direct') {
    video.preload = 'metadata';
    video.addEventListener('error', handleVideoError);
    video.src = url;
    container.appendChild(video);
    return { destroy: cleanup };
  }

  if (HlsCtor.isSupported()) {
    const BaseLoader = HlsCtor.DefaultConfig.loader;

    class EnsureHeaderLoader extends BaseLoader {
      private aborted = false;
      private destroyedLoader = false;
      private superLoadStarted = false;
      private pendingContext: HlsLoaderContext | null = null;
      private pendingCallbacks: HlsLoaderCallbacks | null = null;

      override load(
        context: HlsLoaderContext,
        config: HlsLoaderConfig,
        callbacks: HlsLoaderCallbacks,
      ): void {
        this.aborted = false;
        this.superLoadStarted = false;
        this.context = context;
        this.pendingContext = context;
        this.pendingCallbacks = callbacks;

        if (!ensureUrls || !context?.url) {
          this.superLoadStarted = true;
          super.load(context, config, callbacks);
          return;
        }

        void invokeEnsureUrls(ensureUrls, context.url).then(() => {
          if (destroyed || this.aborted || this.destroyedLoader) {
            return;
          }
          this.superLoadStarted = true;
          super.load(context, config, callbacks);
        });
      }

      override abort(): void {
        if (this.superLoadStarted) {
          this.aborted = true;
          if (typeof super.abort === 'function') {
            super.abort();
          }
          return;
        }
        if (this.aborted) {
          return;
        }
        this.aborted = true;
        if (this.stats) {
          this.stats.aborted = true;
        }
        const cb = this.pendingCallbacks;
        const ctx = this.pendingContext;
        this.pendingCallbacks = null;
        this.pendingContext = null;
        if (!this.destroyedLoader && cb?.onAbort && ctx) {
          cb.onAbort(this.stats, ctx, null);
        }
      }

      override destroy(): void {
        this.destroyedLoader = true;
        this.pendingCallbacks = null;
        this.pendingContext = null;
        if (typeof super.destroy === 'function') {
          super.destroy();
        }
      }
    }

    container.appendChild(video);

    hlsInstance = new HlsCtor({
      enableWorker: false,
      loader: EnsureHeaderLoader,
    });
    hlsInstance.on(HlsCtor.Events.ERROR, (_event, data) => {
      if (destroyed || !data?.fatal) {
        return;
      }
      onError?.(formatHlsError(data));
    });
    hlsInstance.loadSource(url);
    hlsInstance.attachMedia(video);

    return { destroy: cleanup };
  }

  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.preload = 'metadata';
    video.addEventListener('error', handleVideoError);
    container.appendChild(video);

    if (ensureUrls) {
      void invokeEnsureUrls(ensureUrls, url).then(() => {
        if (!destroyed) {
          video.src = url;
        }
      });
    } else {
      video.src = url;
    }

    return { destroy: cleanup };
  }

  destroyed = true;
  onError?.('HLS preview is not supported in this browser.');
  return { destroy: () => undefined };
}
