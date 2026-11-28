import { describe, expect, it, vi } from 'vitest';
import { buildDownloadBlob, handleOffscreenMessage } from '../src/offscreen/index';

describe('offscreen blob assembly', () => {
  it('splits oversized chunks into independent ArrayBuffer-backed parts below maxPartBytes', async () => {
    const bigChunk = new Uint8Array(25);
    for (let i = 0; i < bigChunk.length; i += 1) {
      bigChunk[i] = i + 1;
    }
    const smallChunk = new Uint8Array([99, 100]);
    const chunks = [bigChunk, smallChunk];

    const capturedParts: Uint8Array[] = [];
    class InspectableBlob extends Blob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        for (const p of parts ?? []) {
          if (p instanceof Uint8Array) {
            capturedParts.push(p);
          }
        }
      }
    }

    const result = await buildDownloadBlob(chunks, 'video/mp4', 'job-split', {
      maxPartBytes: 10,
      BlobCtor: InspectableBlob,
    });

    expect(capturedParts.length).toBe(4); // 10 + 10 + 5 + 2
    for (const part of capturedParts) {
      expect(part.byteLength).toBeLessThanOrEqual(10);
      expect(part.buffer.byteLength).toBe(part.byteLength);
    }
    const assembled = new Uint8Array(await result.blob.arrayBuffer());
    expect(Array.from(assembled)).toEqual([...Array.from(bigChunk), 99, 100]);
    expect(chunks.every((c) => c.byteLength === 0)).toBe(true);
  });

  it('falls back to OPFS temp file when Blob constructor throws RangeError and removes it on revoke', async () => {
    const written: Uint8Array[] = [];
    let removedName: string | undefined;
    const mockFile = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });
    const mockStorage = {
      getDirectory: vi.fn().mockResolvedValue({
        getFileHandle: vi.fn().mockResolvedValue({
          createWritable: vi.fn().mockResolvedValue({
            write: vi.fn(async (data: Uint8Array) => {
              written.push(new Uint8Array(data));
            }),
            close: vi.fn().mockResolvedValue(undefined),
          }),
          getFile: vi.fn().mockResolvedValue(mockFile),
        }),
        removeEntry: vi.fn(async (name: string) => {
          removedName = name;
        }),
      }),
    } as unknown as StorageManager;

    class ThrowingBlob {
      constructor() {
        throw new RangeError(
          "Failed to construct 'Blob': The ArrayBuffer/ArrayBufferView size exceeds the supported range.",
        );
      }
    }

    const result = await buildDownloadBlob(
      [new Uint8Array([1, 2]), new Uint8Array([3, 4])],
      'video/mp4',
      'job-opfs',
      {
        BlobCtor: ThrowingBlob as unknown as typeof Blob,
        storage: mockStorage,
      },
    );

    expect(written).toHaveLength(2);
    expect(result.blob).toBe(mockFile);
    expect(result.cleanup).toBeDefined();
    await result.cleanup?.();
    expect(removedName).toBe('vde-job-opfs.tmp');
  });

  it('ignores non-offscreen runtime messages without returning true', () => {
    const sendResponse = vi.fn();
    expect(
      handleOffscreenMessage(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 1 },
        {} as chrome.runtime.MessageSender,
        sendResponse,
      ),
    ).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('re-slices subarray views and SharedArrayBuffer views into independent ArrayBuffer parts and falls back on non-finite maxPartBytes', async () => {
    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    const subView = backing.subarray(1, 4); // [20, 30, 40], byteOffset = 1
    const partsSeen: Uint8Array[] = [];

    class InspectableBlob extends Blob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        for (const p of parts ?? []) {
          if (p instanceof Uint8Array) {
            partsSeen.push(p);
          }
        }
      }
    }

    const inputs: Uint8Array[] = [subView];
    if (typeof SharedArrayBuffer !== 'undefined') {
      const sab = new SharedArrayBuffer(3);
      const sabView = new Uint8Array(sab);
      sabView.set([60, 70, 80]);
      inputs.push(sabView);
    }

    const built = await buildDownloadBlob(inputs, 'video/mp4', 'job-subarray', {
      maxPartBytes: Number.NaN,
      BlobCtor: InspectableBlob,
    });

    expect(partsSeen.length).toBe(inputs.length);
    for (const part of partsSeen) {
      expect(part.buffer).toBeInstanceOf(ArrayBuffer);
      expect(part.byteOffset).toBe(0);
      expect(part.byteLength).toBe(part.buffer.byteLength);
    }
    const bytes = new Uint8Array(await built.blob.arrayBuffer());
    expect(Array.from(bytes)).toEqual(
      typeof SharedArrayBuffer !== 'undefined'
        ? [20, 30, 40, 60, 70, 80]
        : [20, 30, 40],
    );
  });

  it('cleans up OPFS temp file if createWritable or getFile throws', async () => {
    class ThrowingBlob {
      constructor() {
        throw new RangeError('Blob range exceeded');
      }
    }

    const removeOnWritableFail = vi.fn().mockResolvedValue(undefined);
    await expect(
      buildDownloadBlob([new Uint8Array([1, 2])], 'video/mp4', 'job-create-fail', {
        BlobCtor: ThrowingBlob as unknown as typeof Blob,
        storage: {
          getDirectory: vi.fn().mockResolvedValue({
            getFileHandle: vi.fn().mockResolvedValue({
              createWritable: vi.fn().mockRejectedValue(new Error('QuotaExceededError')),
            }),
            removeEntry: removeOnWritableFail,
          }),
        } as unknown as StorageManager,
      }),
    ).rejects.toThrow('QuotaExceededError');
    expect(removeOnWritableFail).toHaveBeenCalledWith('vde-job-create-fail.tmp');

    const removeOnGetFileFail = vi.fn().mockResolvedValue(undefined);
    await expect(
      buildDownloadBlob([new Uint8Array([1, 2])], 'video/mp4', 'job-getfile-fail', {
        BlobCtor: ThrowingBlob as unknown as typeof Blob,
        storage: {
          getDirectory: vi.fn().mockResolvedValue({
            getFileHandle: vi.fn().mockResolvedValue({
              createWritable: vi.fn().mockResolvedValue({
                write: vi.fn().mockResolvedValue(undefined),
                close: vi.fn().mockResolvedValue(undefined),
              }),
              getFile: vi.fn().mockRejectedValue(new Error('ReadFailed')),
            }),
            removeEntry: removeOnGetFileFail,
          }),
        } as unknown as StorageManager,
      }),
    ).rejects.toThrow('ReadFailed');
    expect(removeOnGetFileFail).toHaveBeenCalledWith('vde-job-getfile-fail.tmp');
  });

  it('aborts OPFS write loop early and removes temp file when aborted', async () => {
    class ThrowingBlob {
      constructor() {
        throw new RangeError('Blob range exceeded');
      }
    }

    const controller = new AbortController();
    const written: Uint8Array[] = [];
    const abortFn = vi.fn().mockResolvedValue(undefined);
    const removeEntry = vi.fn().mockResolvedValue(undefined);

    await expect(
      buildDownloadBlob(
        [new Uint8Array([1, 2]), new Uint8Array([3, 4])],
        'video/mp4',
        'job-abort-opfs',
        {
          BlobCtor: ThrowingBlob as unknown as typeof Blob,
          signal: controller.signal,
          storage: {
            getDirectory: vi.fn().mockResolvedValue({
              getFileHandle: vi.fn().mockResolvedValue({
                createWritable: vi.fn().mockResolvedValue({
                  write: vi.fn(async (data: Uint8Array) => {
                    written.push(new Uint8Array(data));
                    controller.abort();
                  }),
                  abort: abortFn,
                  close: vi.fn().mockResolvedValue(undefined),
                }),
              }),
              removeEntry,
            }),
          } as unknown as StorageManager,
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(written).toHaveLength(1);
    expect(abortFn).toHaveBeenCalledTimes(1);
    expect(removeEntry).toHaveBeenCalledWith('vde-job-abort-opfs.tmp');
  });

  it('rethrows the original Blob error when OPFS storage is unavailable', async () => {
    class ThrowingBlob {
      constructor() {
        throw new RangeError('Original Blob RangeError');
      }
    }

    await expect(
      buildDownloadBlob([new Uint8Array([1, 2])], 'video/mp4', 'job-no-opfs', {
        BlobCtor: ThrowingBlob as unknown as typeof Blob,
        storage: {} as unknown as StorageManager,
      }),
    ).rejects.toThrow('Original Blob RangeError');
  });
});
