import { downloadAndAssembleStream, inspectStream } from '../lib/streamDownloader';
import type { RuntimeMessage } from '../shared/types';

type OffscreenMessage = Extract<RuntimeMessage, { target: 'offscreen' }>;

export const DEFAULT_MAX_BLOB_PART_BYTES = 16 * 1024 * 1024;

export interface BuildDownloadBlobOptions {
  maxPartBytes?: number;
  BlobCtor?: typeof Blob;
  storage?: Pick<StorageManager, 'getDirectory'>;
}

export interface BuiltDownloadBlob {
  blob: Blob;
  cleanup?: () => Promise<void>;
}

const activeJobs = new Map<string, AbortController>();
const blobUrls = new Map<string, string>();
const blobCleanups = new Map<string, () => Promise<void>>();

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

function splitChunksForBlob(
  chunks: Uint8Array[],
  maxPartBytes: number,
): Uint8Array<ArrayBuffer>[] {
  const limit = Math.max(1, Math.floor(maxPartBytes));
  const parts: Uint8Array<ArrayBuffer>[] = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (!chunk || chunk.byteLength === 0) {
      continue;
    }

    if (
      chunk.byteLength <= limit &&
      chunk.buffer instanceof ArrayBuffer &&
      chunk.byteOffset === 0 &&
      chunk.byteLength === chunk.buffer.byteLength
    ) {
      parts.push(chunk as Uint8Array<ArrayBuffer>);
    } else {
      for (let offset = 0; offset < chunk.byteLength; offset += limit) {
        const end = Math.min(chunk.byteLength, offset + limit);
        parts.push(chunk.slice(offset, end) as Uint8Array<ArrayBuffer>);
      }
    }

    // Drop caller reference immediately so oversized buffers can be GC'd.
    chunks[i] = new Uint8Array(0);
  }

  return parts;
}

/**
 * Assembles stream chunks into a Blob without concatenating everything into one
 * giant contiguous ArrayBuffer, splitting oversized chunks and falling back to
 * OPFS disk-backed File storage if Blink's Blob constructor hits memory/range limits.
 */
export async function buildDownloadBlob(
  chunks: Uint8Array[],
  mimeType: string,
  jobId: string,
  options: BuildDownloadBlobOptions = {},
): Promise<BuiltDownloadBlob> {
  const maxPartBytes = options.maxPartBytes ?? DEFAULT_MAX_BLOB_PART_BYTES;
  const BlobCtor = options.BlobCtor ?? Blob;
  const parts = splitChunksForBlob(chunks, maxPartBytes);

  try {
    return {
      blob: new BlobCtor(parts, { type: mimeType }),
    };
  } catch (blobError) {
    const storageApi =
      options.storage ??
      (typeof navigator !== 'undefined' ? navigator.storage : undefined);
    if (typeof storageApi?.getDirectory !== 'function') {
      throw blobError;
    }

    const safeJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const tempFilename = `vde-${safeJobId}.tmp`;
    const root = await storageApi.getDirectory();
    const fileHandle = await root.getFileHandle(tempFilename, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      for (let i = 0; i < parts.length; i += 1) {
        await writable.write(parts[i]);
        parts[i] = new Uint8Array(0);
      }
      await writable.close();
    } catch (writeError) {
      await writable.close().catch(() => undefined);
      await root.removeEntry(tempFilename).catch(() => undefined);
      throw writeError;
    }

    const file = await fileHandle.getFile();
    return {
      blob: file,
      cleanup: async () => {
        await root.removeEntry(tempFilename).catch(() => undefined);
      },
    };
  }
}

async function revokeJobBlob(jobId: string): Promise<void> {
  const blobUrl = blobUrls.get(jobId);
  if (blobUrl) {
    URL.revokeObjectURL(blobUrl);
    blobUrls.delete(jobId);
  }
  const cleanup = blobCleanups.get(jobId);
  if (cleanup) {
    blobCleanups.delete(jobId);
    await cleanup().catch(() => undefined);
  }
}

async function runDownloadJob(
  message: Extract<OffscreenMessage, { type: 'OFFSCREEN_START_DOWNLOAD' }>,
  controller: AbortController,
): Promise<void> {
  let pendingCleanup: (() => Promise<void>) | undefined;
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

    await revokeJobBlob(message.jobId);
    const built = await buildDownloadBlob(
      result.chunks,
      result.mimeType,
      message.jobId,
    );
    pendingCleanup = built.cleanup;

    if (controller.signal.aborted) {
      await pendingCleanup?.().catch(() => undefined);
      return;
    }

    const blobUrl = URL.createObjectURL(built.blob);
    blobUrls.set(message.jobId, blobUrl);
    if (pendingCleanup) {
      blobCleanups.set(message.jobId, pendingCleanup);
      pendingCleanup = undefined;
    }

    await safeSendMessage({
      type: 'OFFSCREEN_BLOB_READY',
      target: 'background',
      jobId: message.jobId,
      blobUrl,
      filename: result.filename,
    });
  } catch (error) {
    await pendingCleanup?.().catch(() => undefined);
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
      void revokeJobBlob(msg.jobId);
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
