import { classifyMediaCandidate, normalizeMediaUrl } from '../shared/mediaClassifier';
import type { MediaItem } from '../shared/types';
import type { TabStateStore } from './tabState';

const MAX_HEADER_CACHE_ENTRIES = 500;

interface RequestHeaderContext {
  referer?: string;
  origin?: string;
}

export interface SnifferDeps {
  extensionId: string;
  tabState: TabStateStore;
  onTabChanged?: (tabId: number) => void;
}

export interface SnifferHandlers {
  handleBeforeSendHeaders(details: chrome.webRequest.OnBeforeSendHeadersDetails): void;
  handleHeadersReceived(details: chrome.webRequest.OnHeadersReceivedDetails): Promise<void>;
  handleErrorOccurred(details: { requestId: string }): void;
}

function isSelfExtensionInitiator(extensionId: string, initiator?: string): boolean {
  if (!initiator || !extensionId) {
    return false;
  }
  return initiator.startsWith(`chrome-extension://${extensionId}`);
}

function findHeaderValue(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  targetLowerName: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  for (const header of headers) {
    if (header.name.toLowerCase() === targetLowerName) {
      const trimmed = header.value?.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function parseNonNegativeInt(raw?: string): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function createMediaItemId(tabId: number, normalizedUrl: string): string {
  const key = `${tabId}:${normalizedUrl}`;
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 0x01000193) >>> 0;
    hashB = Math.imul(hashB ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `net_${hashA.toString(16).padStart(8, '0')}${hashB.toString(16).padStart(8, '0')}`;
}

/**
 * Creates `webRequest` sniffer handlers that correlate `Referer`/`Origin` headers
 * in a bounded LRU map, prevent extension self-sniffing loops, and persist
 * classified media items to `TabStateStore`.
 */
export function createSniffer(deps: SnifferDeps): SnifferHandlers {
  const headerCache = new Map<string, RequestHeaderContext>();

  function setLruHeaderContext(requestId: string, ctx: RequestHeaderContext): void {
    if (headerCache.has(requestId)) {
      headerCache.delete(requestId);
    } else if (headerCache.size >= MAX_HEADER_CACHE_ENTRIES) {
      const oldestKey = headerCache.keys().next().value;
      if (oldestKey !== undefined) {
        headerCache.delete(oldestKey);
      }
    }
    headerCache.set(requestId, ctx);
  }

  function handleBeforeSendHeaders(
    details: chrome.webRequest.OnBeforeSendHeadersDetails,
  ): void {
    if (details.tabId < 0 || isSelfExtensionInitiator(deps.extensionId, details.initiator)) {
      return;
    }

    const referer = findHeaderValue(details.requestHeaders, 'referer');
    const origin = findHeaderValue(details.requestHeaders, 'origin');
    if (!referer && !origin) {
      return;
    }

    setLruHeaderContext(details.requestId, { referer, origin });
  }

  async function handleHeadersReceived(
    details: chrome.webRequest.OnHeadersReceivedDetails,
  ): Promise<void> {
    const headerContext = headerCache.get(details.requestId);
    headerCache.delete(details.requestId);

    if (details.tabId < 0 || isSelfExtensionInitiator(deps.extensionId, details.initiator)) {
      return;
    }

    if (
      typeof details.statusCode === 'number' &&
      (details.statusCode < 200 || (details.statusCode >= 300 && details.statusCode !== 304))
    ) {
      return;
    }

    const contentType = findHeaderValue(details.responseHeaders, 'content-type');
    const contentLength = parseNonNegativeInt(
      findHeaderValue(details.responseHeaders, 'content-length'),
    );
    const contentRange = findHeaderValue(details.responseHeaders, 'content-range');

    const classification = classifyMediaCandidate({
      url: details.url,
      contentType,
      contentLength,
      contentRange,
      statusCode: details.statusCode,
    });
    if (!classification) {
      return;
    }

    const normalizedUrl = normalizeMediaUrl(details.url);
    const title = await deps.tabState.getTabTitle(details.tabId);
    const item: MediaItem = {
      id: createMediaItemId(details.tabId, normalizedUrl),
      tabId: details.tabId,
      url: normalizedUrl,
      kind: classification.kind,
      mimeType: classification.mimeType,
      extension: classification.extension,
      sizeBytes: classification.totalSizeBytes,
      title,
      referer: headerContext?.referer,
      origin: headerContext?.origin,
      detectedAt: details.timeStamp || Date.now(),
      source: 'network',
    };

    await deps.tabState.addMediaItems(details.tabId, [item]);
    deps.onTabChanged?.(details.tabId);
  }

  function handleErrorOccurred(details: { requestId: string }): void {
    headerCache.delete(details.requestId);
  }

  return {
    handleBeforeSendHeaders,
    handleHeadersReceived,
    handleErrorOccurred,
  };
}
