import type { RuntimeMessage } from '../shared/types.js';

const DEFAULT_DEBOUNCE_MS = 250;

function resolveHttpUrl(raw: string | null | undefined, baseUri: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = baseUri ? new URL(trimmed, baseUri) : new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Scans `<video>`, `<audio>`, and `<source>` elements for unique `http:`/`https:` URLs,
 * ignoring `blob:`, `data:`, and `mediastream:` sources.
 */
export function collectMediaUrls(doc: Document = document): string[] {
  const seen = new Set<string>();
  const baseUri = doc.baseURI || (typeof location !== 'undefined' ? location.href : '');
  const elements = doc.querySelectorAll('video, audio, source');

  for (const el of elements) {
    const candidates: Array<string | null | undefined> = [];
    if ('currentSrc' in el && typeof (el as HTMLMediaElement).currentSrc === 'string') {
      candidates.push((el as HTMLMediaElement).currentSrc);
    }
    candidates.push(el.getAttribute('src'));

    for (const candidate of candidates) {
      const resolved = resolveHttpUrl(candidate, baseUri);
      if (resolved) {
        seen.add(resolved);
      }
    }
  }

  return Array.from(seen);
}

export interface MediaDetectorOptions {
  doc?: Document;
  debounceMs?: number;
  sendMessage?: (message: RuntimeMessage) => Promise<unknown>;
}

export interface MediaDetectorHandle {
  rescan: () => void;
  disconnect: () => void;
}

/**
 * Starts lightweight, debounced DOM media and title detection for the active document.
 */
export function startMediaDetector(
  options: MediaDetectorOptions = {},
): MediaDetectorHandle {
  const doc = options.doc ?? document;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const sendMessage =
    options.sendMessage ??
    ((message: RuntimeMessage) =>
      chrome.runtime.sendMessage(message).catch(() => undefined));

  const reportedUrls = new Set<string>();
  let lastReportedTitle: string | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  function scanAndReport(): void {
    const currentTitle = doc.title ?? '';
    const urls = collectMediaUrls(doc);
    const newUrls = urls.filter((url) => !reportedUrls.has(url));

    if (newUrls.length > 0) {
      for (const url of newUrls) {
        reportedUrls.add(url);
      }
      lastReportedTitle = currentTitle;
      void sendMessage({
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: newUrls,
        title: currentTitle,
      });
      return;
    }

    if (currentTitle !== lastReportedTitle) {
      lastReportedTitle = currentTitle;
      void sendMessage({
        type: 'PAGE_TITLE_UPDATED',
        target: 'background',
        title: currentTitle,
      });
    }
  }

  function scheduleScan(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      scanAndReport();
    }, debounceMs);
  }

  scanAndReport();

  let observer: MutationObserver | null = null;
  const rootNode = doc.documentElement ?? doc.body;
  if (typeof MutationObserver !== 'undefined' && rootNode) {
    observer = new MutationObserver(() => {
      scheduleScan();
    });
    observer.observe(rootNode, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
  }

  const onLoadStart = () => {
    scheduleScan();
  };
  doc.addEventListener('loadstart', onLoadStart, true);

  return {
    rescan: scanAndReport,
    disconnect: () => {
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      observer?.disconnect();
      observer = null;
      doc.removeEventListener('loadstart', onLoadStart, true);
    },
  };
}

/**
 * Handles synchronous `GET_PAGE_METADATA` queries while ignoring messages
 * targeted at other extension contexts.
 */
export function createDetectorMessageHandler(doc: Document = document) {
  return (
    message: unknown,
    _sender: unknown,
    sendResponse: (response?: unknown) => void,
  ): boolean => {
    if (!message || typeof message !== 'object') {
      return false;
    }
    const candidate = message as { type?: unknown; target?: unknown };
    if (candidate.target !== undefined && candidate.target !== 'content') {
      return false;
    }
    if (candidate.type === 'GET_PAGE_METADATA') {
      sendResponse({
        urls: collectMediaUrls(doc),
        title: doc.title ?? '',
      });
    }
    return false;
  };
}

if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  typeof chrome.runtime?.sendMessage === 'function'
) {
  chrome.runtime.onMessage?.addListener(createDetectorMessageHandler(document));
  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        startMediaDetector({ doc: document });
      },
      { once: true },
    );
  } else {
    startMediaDetector({ doc: document });
  }
}
