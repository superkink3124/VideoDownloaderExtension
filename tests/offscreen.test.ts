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
});
