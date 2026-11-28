import {
  classifyMediaCandidate,
  normalizeMediaUrl,
} from '../shared/mediaClassifier';
import type { MediaItem, RuntimeMessage } from '../shared/types';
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

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendErrorResponse(
  sendResponse: (response?: unknown) => void,
  error: unknown,
): void {
  sendResponse({ ok: false, error: toErrorMessage(error) });
}

export function setupBackground(chromeApi: typeof chrome = chrome) {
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
    runtime: chromeApi.runtime,
    offscreen: chromeApi.offscreen,
    downloads: chromeApi.downloads,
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
          if (sender.tab?.url) {
            await tabState.setTabBaseUrlIfMissing(tabId, sender.tab.url);
          }
          if (msg.title) {
            await tabState.updateTabTitle(tabId, msg.title);
          }

          const referer = sender.tab?.url;
          const origin = sender.origin ?? extractOrigin(sender.tab?.url);
          const now = Date.now();
          const newItems: MediaItem[] = [];

          for (const rawUrl of msg.urls) {
            const classified = classifyMediaCandidate({ url: rawUrl });
            if (!classified) {
              continue;
            }
            const normalizedUrl = normalizeMediaUrl(rawUrl);
            newItems.push({
              id: createDomMediaItemId(tabId, normalizedUrl),
              tabId,
              url: normalizedUrl,
              kind: classified.kind,
              mimeType: classified.mimeType,
              extension: classified.extension,
              sizeBytes: classified.totalSizeBytes,
              title: msg.title || undefined,
              referer,
              origin,
              detectedAt: now,
              source: 'dom',
            });
          }

          if (newItems.length > 0) {
            await tabState.addMediaItems(tabId, newItems);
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
            await tabState.setTabBaseUrlIfMissing(tabId, sender.tab.url);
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
        ])
          .then(([items, jobs, title]) => {
            sendResponse({ items, jobs, title });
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
