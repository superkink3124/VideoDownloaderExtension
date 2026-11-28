import { downloadAndAssembleStream, inspectStream } from '../lib/streamDownloader';
import type { RuntimeMessage } from '../shared/types';

type OffscreenMessage = Extract<RuntimeMessage, { target: 'offscreen' }>;

const activeJobs = new Map<string, AbortController>();
const blobUrls = new Map<string, string>();

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name: unknown }).name === 'AbortError')
  );
}

function safeSendMessage(message: RuntimeMessage): Promise<unknown> {
  return chrome.runtime.sendMessage(message).catch(() => undefined);
}

async function runDownloadJob(
  message: Extract<OffscreenMessage, { type: 'OFFSCREEN_START_DOWNLOAD' }>,
  controller: AbortController,
): Promise<void> {
  try {
    const result = await downloadAndAssembleStream({
      jobId: message.jobId,
      url: message.url,
      kind: message.kind,
      variantId: message.variantId,
      ...(message.variants ? { variants: message.variants } : {}),
      title: message.title,
      referer: message.referer,
      origin: message.origin,
      signal: controller.signal,
      ensureHeaderRules: async (urls) => {
        if (urls.length === 0 || controller.signal.aborted) {
          return;
        }
        await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_ENSURE_HEADER_RULES',
          target: 'background',
          jobId: message.jobId,
          urls,
        } satisfies RuntimeMessage);
      },
      onProgress: (progress) => {
        if (controller.signal.aborted) {
          return;
        }
        void safeSendMessage({
          type: 'OFFSCREEN_PROGRESS',
          target: 'background',
          progress: {
            ...progress,
            itemId: message.itemId,
            tabId: message.tabId,
          },
        });
      },
    });

    if (controller.signal.aborted) {
      return;
    }

    const blobPart: Uint8Array<ArrayBuffer> =
      result.bytes.buffer instanceof ArrayBuffer
        ? (result.bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(result.bytes);
    const blob = new Blob([blobPart], {
      type: result.mimeType,
    });
    const blobUrl = URL.createObjectURL(blob);
    blobUrls.set(message.jobId, blobUrl);

    await safeSendMessage({
      type: 'OFFSCREEN_BLOB_READY',
      target: 'background',
      jobId: message.jobId,
      blobUrl,
      filename: result.filename,
    });
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      return;
    }
    await safeSendMessage({
      type: 'OFFSCREEN_JOB_ERROR',
      target: 'background',
      jobId: message.jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (activeJobs.get(message.jobId) === controller) {
      activeJobs.delete(message.jobId);
    }
  }
}

export function handleOffscreenMessage(
  message: unknown,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean {
  if (!message || typeof message !== 'object') {
    return false;
  }

  const candidate = message as Partial<RuntimeMessage>;
  if (candidate.target !== 'offscreen') {
    return false;
  }

  const msg = candidate as OffscreenMessage;

  switch (msg.type) {
    case 'OFFSCREEN_INSPECT_STREAM': {
      void inspectStream({ url: msg.url, kind: msg.kind })
        .then((result) => sendResponse(result))
        .catch((error: unknown) => {
          sendResponse({
            isLive: false,
            isDrm: false,
            variants: [],
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return true;
    }

    case 'OFFSCREEN_START_DOWNLOAD': {
      const existing = activeJobs.get(msg.jobId);
      if (existing) {
        existing.abort();
      }
      const controller = new AbortController();
      activeJobs.set(msg.jobId, controller);
      void runDownloadJob(msg, controller);
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_CANCEL_DOWNLOAD': {
      const controller = activeJobs.get(msg.jobId);
      if (controller) {
        controller.abort();
        activeJobs.delete(msg.jobId);
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_REVOKE_BLOB': {
      const blobUrl = blobUrls.get(msg.jobId);
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrls.delete(msg.jobId);
      }
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener(handleOffscreenMessage);
}
