import {
  classifyMediaCandidate,
  normalizeMediaUrl,
} from '../shared/mediaClassifier';
import type {
  MediaItem,
  PageMediaEntry,
  RuntimeMessage,
  VideoPreviewMedia,
} from '../shared/types';
import { DownloadCoordinator } from './downloader';
import { HeaderRuleManager } from './headerRules';
import { createSniffer } from './sniffer';
import { JobStateStore, TabStateStore } from './tabState';

function createDomMediaItemId(tabId: number, normalizedUrl: string): string {
  const key = `${tabId}:${normalizedUrl}`;
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `dom_${hashA.toString(16).padStart(8, '0')}${hashB.toString(16).padStart(8, '0')}`;
}

function extractOrigin(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isYouTubeHostUrl(rawUrl?: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    return /(?:^|\.)youtube\.com$/i.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasPreviewData(preview?: VideoPreviewMedia): boolean {
  if (!preview) {
    return false;
  }
  return Boolean(
    preview.thumbnailDataUrl ||
      preview.posterUrl ||
      (typeof preview.durationSeconds === 'number' &&
        Number.isFinite(preview.durationSeconds) &&
        preview.durationSeconds > 0),
  );
}

function buildPreviewByUrlMap(
  entries?: PageMediaEntry[],
): Map<string, VideoPreviewMedia> {
  const map = new Map<string, VideoPreviewMedia>();
  for (const entry of entries ?? []) {
    if (!entry?.url) {
      continue;
    }
    const normalized = normalizeMediaUrl(entry.url);
    const existing = map.get(normalized);
    const thumbnailDataUrl =
      entry.thumbnailDataUrl || existing?.thumbnailDataUrl;
    const posterUrl = entry.posterUrl || existing?.posterUrl;
    const durationSeconds =
      typeof entry.durationSeconds === 'number' &&
      Number.isFinite(entry.durationSeconds) &&
      entry.durationSeconds > 0
        ? entry.durationSeconds
        : existing?.durationSeconds;
    if (thumbnailDataUrl || posterUrl || durationSeconds !== undefined) {
      map.set(normalized, {
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
        ...(posterUrl ? { posterUrl } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      });
    }
  }
  return map;
}

function sendErrorResponse(
  sendResponse: (response?: unknown) => void,
  error: unknown,
): void {
  sendResponse({ ok: false, error: toErrorMessage(error) });
}

export interface BackgroundRuntimeDeps {
  tabs?: {
    sendMessage?: (tabId: number, message: RuntimeMessage) => Promise<unknown>;
  };
}

export function setupBackground(
  chromeApi: typeof chrome = chrome,
  deps?: BackgroundRuntimeDeps,
) {
  const tabState = new TabStateStore({
    storage: chromeApi.storage.session,
    action: chromeApi.action,
  });
  const jobState = new JobStateStore({
    storage: chromeApi.storage.session,
  });
  const headerRules = new HeaderRuleManager({
    dnr: chromeApi.declarativeNetRequest,
  });

  function notifyPopupTabUpdated(tabId: number): void {
    void chromeApi.runtime
      .sendMessage({
        type: 'TAB_STATE_UPDATED',
        target: 'popup',
        tabId,
      } satisfies RuntimeMessage)
      .catch(() => undefined);
  }

  function seedTabBaseUrlFromTabsApi(tabId: number): void {
    if (tabId < 0 || !chromeApi.tabs?.get) {
      return;
    }
    void chromeApi.tabs
      .get(tabId)
      .then((tab) => {
        if (tab?.url) {
          return tabState.setTabBaseUrlIfMissing(tabId, tab.url);
        }
        return undefined;
      })
      .catch(() => undefined);
  }

  const sniffer = createSniffer({
    extensionId: chromeApi.runtime.id ?? '',
    tabState,
    onTabChanged: (tabId) => {
      seedTabBaseUrlFromTabsApi(tabId);
      notifyPopupTabUpdated(tabId);
    },
  });

  const coordinator = new DownloadCoordinator({
    tabState,
    jobState,
    headerRules,
    storage: chromeApi.storage.session,
    runtime: chromeApi.runtime,
    offscreen: chromeApi.offscreen,
    downloads: chromeApi.downloads,
  });

  const sendTabMessage =
    deps?.tabs?.sendMessage ??
    (chromeApi.tabs?.sendMessage
      ? (tabId: number, message: RuntimeMessage) =>
          chromeApi.tabs.sendMessage(tabId, message)
      : undefined);

  const activePopupPreviewPorts = new Set<chrome.runtime.Port>();
  chromeApi.runtime.onConnect?.addListener((port) => {
    if (port?.name !== 'popup-preview') {
      return;
    }
    activePopupPreviewPorts.add(port);
    port.onDisconnect?.addListener(() => {
      activePopupPreviewPorts.delete(port);
      if (activePopupPreviewPorts.size === 0) {
        void coordinator.stopAllPreviews().catch(() => undefined);
      }
    });
  });

  chromeApi.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      sniffer.handleBeforeSendHeaders(details);
      return undefined;
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders', 'extraHeaders'],
  );

  chromeApi.webRequest.onHeadersReceived.addListener(
    (details) => {
      void sniffer.handleHeadersReceived(details).catch(() => undefined);
      return undefined;
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders'],
  );

  chromeApi.webRequest.onErrorOccurred.addListener(
    (details) => {
      sniffer.handleErrorOccurred(details);
    },
    { urls: ['<all_urls>'] },
  );

  chromeApi.tabs.onRemoved.addListener((tabId) => {
    void tabState.clearTab(tabId).catch(() => undefined);
  });

  chromeApi.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId < 0) {
      return;
    }
    if (changeInfo.title) {
      void tabState.updateTabTitle(tabId, changeInfo.title).catch(() => undefined);
    }
    if (changeInfo.url) {
      void tabState
        .handleTabUrlChange(tabId, changeInfo.url)
        .then((changed) => {
          if (changed) {
            notifyPopupTabUpdated(tabId);
          }
        })
        .catch(() => undefined);
    }
  });

  chromeApi.tabs.onActivated.addListener((activeInfo) => {
    void tabState.syncBadge(activeInfo.tabId).catch(() => undefined);
    seedTabBaseUrlFromTabsApi(activeInfo.tabId);
  });

  chromeApi.downloads.onChanged.addListener((delta) => {
    void coordinator.handleDownloadChanged(delta).catch(() => undefined);
  });

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') {
      return false;
    }

    const candidate = message as Partial<RuntimeMessage>;
    if (candidate.target !== 'background') {
      return false;
    }

    const msg = candidate as Extract<RuntimeMessage, { target: 'background' }>;

    switch (msg.type) {
      case 'PAGE_MEDIA_FOUND': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          return false;
        }

        void (async () => {
          let updated = false;
          if (sender.tab?.url) {
            if (await tabState.handleTabUrlChange(tabId, sender.tab.url)) {
              updated = true;
            }
          }
          const isYoutubeSender =
            Boolean(sender.tab?.url || sender.url) &&
            (!sender.tab?.url || isYouTubeHostUrl(sender.tab.url)) &&
            (!sender.url || isYouTubeHostUrl(sender.url));
          const yt = isYoutubeSender ? msg.youtubeData : undefined;

          const effectiveTitle = msg.title || yt?.title || '';
          if (effectiveTitle) {
            await tabState.updateTabTitle(tabId, effectiveTitle);
          }

          const previewByUrl = buildPreviewByUrlMap(msg.entries);
          const candidateUrls = new Set<string>(msg.urls);
          for (const entry of msg.entries ?? []) {
            if (entry?.url) {
              candidateUrls.add(entry.url);
            }
          }

          const referer = sender.tab?.url;
          const origin = sender.origin ?? extractOrigin(sender.tab?.url);
          const now = Date.now();
          const newItems: MediaItem[] = [];

          for (const rawUrl of candidateUrls) {
            const classified = classifyMediaCandidate({ url: rawUrl });
            if (!classified) {
              continue;
            }
            const normalizedUrl = normalizeMediaUrl(rawUrl);
            const preview = previewByUrl.get(normalizedUrl);
            newItems.push({
              id: createDomMediaItemId(tabId, normalizedUrl),
              tabId,
              url: normalizedUrl,
              kind: classified.kind,
              mimeType: classified.mimeType,
              extension: classified.extension,
              sizeBytes: classified.totalSizeBytes,
              ...(preview?.durationSeconds !== undefined
                ? { durationSeconds: preview.durationSeconds }
                : {}),
              title: effectiveTitle || undefined,
              referer,
              origin,
              detectedAt: now,
              source: 'dom',
              ...(preview?.thumbnailDataUrl
                ? { thumbnailDataUrl: preview.thumbnailDataUrl }
                : {}),
              ...(preview?.posterUrl ? { posterUrl: preview.posterUrl } : {}),
            });
          }

          const ytVideoId = yt?.videoId?.trim();
          if (yt && ytVideoId) {
            const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(ytVideoId)}`;
            const ytThumb = yt.thumbnailUrl?.trim();
            const isDataThumb = Boolean(ytThumb && /^data:image\//i.test(ytThumb));
            const isHttpThumb = Boolean(ytThumb && /^https?:\/\//i.test(ytThumb));
            const ytDuration =
              typeof yt.durationSeconds === 'number' &&
              Number.isFinite(yt.durationSeconds) &&
              yt.durationSeconds > 0
                ? yt.durationSeconds
                : undefined;

            newItems.push({
              id: `yt:${ytVideoId}`,
              tabId,
              url: watchUrl,
              kind: 'youtube',
              extension: 'mp4',
              ...(ytDuration !== undefined ? { durationSeconds: ytDuration } : {}),
              title: yt.title || effectiveTitle || undefined,
              referer,
              origin,
              detectedAt: now,
              source: 'dom',
              ...(isDataThumb ? { thumbnailDataUrl: ytThumb } : {}),
              ...(isHttpThumb ? { posterUrl: ytThumb } : {}),
              youtubeVariants: yt.variants,
              cipheredOnly: yt.cipheredOnly,
            });
          }

          const previewToSave: VideoPreviewMedia | undefined = hasPreviewData(
            msg.pagePreview,
          )
            ? msg.pagePreview
            : yt && (yt.thumbnailUrl || yt.durationSeconds !== undefined)
              ? {
                  ...(yt.thumbnailUrl && /^https?:\/\//i.test(yt.thumbnailUrl)
                    ? { posterUrl: yt.thumbnailUrl }
                    : {}),
                  ...(yt.durationSeconds !== undefined
                    ? { durationSeconds: yt.durationSeconds }
                    : {}),
                }
              : undefined;

          if (hasPreviewData(previewToSave)) {
            await tabState.setTabPreview(tabId, previewToSave!);
            updated = true;
          }
          if (newItems.length > 0) {
            await tabState.addMediaItems(tabId, newItems);
            updated = true;
          }
          if (updated) {
            notifyPopupTabUpdated(tabId);
          }
          sendResponse({ ok: true });
        })().catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'PAGE_PREVIEW_UPDATED': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          return false;
        }
        void (async () => {
          let updated = false;
          if (sender.tab?.url) {
            if (await tabState.handleTabUrlChange(tabId, sender.tab.url)) {
              updated = true;
            }
          }

          if (hasPreviewData(msg.pagePreview)) {
            await tabState.setTabPreview(tabId, msg.pagePreview);
            updated = true;
          }

          const previewByUrl = buildPreviewByUrlMap(msg.entries);
          if (previewByUrl.size > 0) {
            const existingItems = await tabState.getTabItems(tabId);
            const itemsToUpdate: MediaItem[] = [];
            for (const existing of existingItems) {
              const preview = previewByUrl.get(normalizeMediaUrl(existing.url));
              if (!preview) {
                continue;
              }
              const nextThumb =
                preview.thumbnailDataUrl || existing.thumbnailDataUrl;
              const nextPoster = preview.posterUrl || existing.posterUrl;
              const nextDuration =
                preview.durationSeconds !== undefined
                  ? preview.durationSeconds
                  : existing.durationSeconds;
              if (
                nextThumb !== existing.thumbnailDataUrl ||
                nextPoster !== existing.posterUrl ||
                nextDuration !== existing.durationSeconds
              ) {
                itemsToUpdate.push({
                  ...existing,
                  ...(nextThumb ? { thumbnailDataUrl: nextThumb } : {}),
                  ...(nextPoster ? { posterUrl: nextPoster } : {}),
                  ...(nextDuration !== undefined ? { durationSeconds: nextDuration } : {}),
                });
              }
            }
            if (itemsToUpdate.length > 0) {
              await tabState.addMediaItems(tabId, itemsToUpdate);
              updated = true;
            }
          }

          if (updated) {
            notifyPopupTabUpdated(tabId);
          }
          sendResponse({ ok: true });
        })().catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'PAGE_TITLE_UPDATED': {
        const tabId = sender.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
          return false;
        }
        void (async () => {
          if (sender.tab?.url) {
            await tabState.handleTabUrlChange(tabId, sender.tab.url);
          }
          await tabState.updateTabTitle(tabId, msg.title);
          sendResponse({ ok: true });
        })().catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'GET_TAB_STATE': {
        void Promise.all([
          tabState.getTabItems(msg.tabId),
          coordinator.getTabJobs(msg.tabId),
          tabState.getTabTitle(msg.tabId),
          tabState.getTabPreview(msg.tabId),
        ])
          .then(([items, jobs, title, preview]) => {
            sendResponse({ items, jobs, title, preview });
          })
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'CLEAR_TAB_STATE': {
        void tabState
          .clearTab(msg.tabId)
          .then(() => {
            notifyPopupTabUpdated(msg.tabId);
            sendResponse({ ok: true });
          })
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'INSPECT_STREAM': {
        void coordinator
          .inspectStream(msg.tabId, msg.itemId)
          .then((result) => sendResponse(result))
          .catch((error: unknown) => {
            sendResponse({
              isLive: false,
              isDrm: false,
              variants: [],
              error: toErrorMessage(error),
            });
          });
        return true;
      }

      case 'START_DOWNLOAD': {
        void coordinator
          .startDownload(msg.tabId, msg.itemId, msg.variantId)
          .then((job) => sendResponse({ ok: true, job }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'CANCEL_DOWNLOAD': {
        void coordinator
          .cancelDownload(msg.jobId)
          .then(() => sendResponse({ ok: true }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'START_PREVIEW': {
        void coordinator
          .startPreview(msg.tabId, msg.itemId, msg.extraUrls)
          .then((result) => sendResponse({ ok: true, ...result }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'ENSURE_PREVIEW_HEADER_RULES': {
        void coordinator
          .ensurePreviewHeaderRules(msg.previewId, msg.urls)
          .then(() => sendResponse({ ok: true }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'STOP_PREVIEW': {
        void coordinator
          .stopPreview(msg.previewId)
          .then(() => sendResponse({ ok: true }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'FOCUS_PAGE_VIDEO': {
        void (async () => {
          if (!sendTabMessage) {
            sendResponse({ ok: false, error: 'Tab messaging unavailable.' });
            return;
          }
          const result = await sendTabMessage(msg.tabId, {
            type: 'CONTENT_FOCUS_VIDEO',
            target: 'content',
            ...(msg.url !== undefined ? { url: msg.url } : {}),
          });
          sendResponse(
            result && typeof result === 'object' ? result : { ok: true },
          );
        })().catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'OFFSCREEN_ENSURE_HEADER_RULES': {
        void coordinator
          .ensureJobHeaderRules(msg.jobId, msg.urls)
          .then(() => sendResponse({ ok: true }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'OFFSCREEN_PROGRESS': {
        void coordinator
          .handleProgress(msg.progress)
          .then(() => sendResponse({ ok: true }))
          .catch((error: unknown) => sendErrorResponse(sendResponse, error));
        return true;
      }

      case 'OFFSCREEN_BLOB_READY': {
        void coordinator
          .handleBlobReady(msg.jobId, msg.blobUrl, msg.filename)
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      case 'OFFSCREEN_JOB_ERROR': {
        void coordinator
          .handleJobError(msg.jobId, msg.error)
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: false }));
        return true;
      }

      default:
        return false;
    }
  });

  return {
    tabState,
    jobState,
    headerRules,
    sniffer,
    coordinator,
  };
}

if (
  typeof chrome !== 'undefined' &&
  chrome.runtime?.onMessage &&
  chrome.webRequest &&
  chrome.storage?.session
) {
  setupBackground(chrome);
}
