import { describe, expect, it, vi } from 'vitest';
import {
  fetchBytesWithRetry,
  fetchTextWithRetry,
  runFetchPool,
} from '../src/lib/fetchPool';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runFetchPool', () => {
  it('caps active concurrent workers at concurrency (default 4) and processes all items', async () => {
    const items = Array.from({ length: 10 }, (_, i) => `item-${i}`);
    let active = 0;
    let maxActive = 0;
    const seen: Array<{ item: string; index: number }> = [];
    const gates = items.map(() => deferred<void>());

    const poolPromise = runFetchPool(items, async (item, index) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push({ item, index });
      await gates[index].promise;
      active -= 1;
    });

    // Yield microtasks so initial batch starts
    await Promise.resolve();
    await Promise.resolve();

    expect(active).toBe(4);
    expect(maxActive).toBe(4);
    expect(seen).toHaveLength(4);

    // Resolve items one by one and confirm concurrency never exceeds 4
    for (let i = 0; i < items.length; i += 1) {
      gates[i].resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(maxActive).toBeLessThanOrEqual(4);
    }

    await poolPromise;
    expect(seen).toHaveLength(10);
    expect(seen.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('respects custom concurrency and handles empty input', async () => {
    await expect(runFetchPool([], async () => {})).resolves.toBeUndefined();

    const items = [1, 2, 3, 4, 5];
    let active = 0;
    let maxActive = 0;
    await runFetchPool(
      items,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
      },
      { concurrency: 2 },
    );

    expect(maxActive).toBe(2);
  });

  it('stops dispatching new items when AbortSignal aborts', async () => {
    const controller = new AbortController();
    const items = [0, 1, 2, 3, 4, 5];
    const started: number[] = [];
    const gates = items.map(() => deferred<void>());

    const poolPromise = runFetchPool(
      items,
      async (_item, index) => {
        started.push(index);
        await gates[index].promise;
      },
      { concurrency: 2, signal: controller.signal },
    );

    await Promise.resolve();
    expect(started).toEqual([0, 1]);

    controller.abort();
    gates[0].resolve();
    gates[1].resolve();

    await expect(poolPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(started).toEqual([0, 1]);
  });
});

describe('fetchBytesWithRetry', () => {
  it('passes credentials: include by default and returns response bytes', async () => {
    const expected = new Uint8Array([1, 2, 3, 4, 5]);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(expected, { status: 200 }),
    );

    const bytes = await fetchBytesWithRetry('https://cdn.example.com/seg-1.ts', {
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.com/seg-1.ts',
      expect.objectContaining({
        credentials: 'include',
      }),
    );
    expect(bytes).toEqual(expected);
  });

  it('retries HTTP 500 and 503 up to maxRetries (default 2) and succeeds on 3rd attempt', async () => {
    const expected = new Uint8Array([9, 8, 7]);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(expected, { status: 200 }));

    const bytes = await fetchBytesWithRetry('https://cdn.example.com/seg-2.ts', {
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bytes).toEqual(expected);
  });

  it('retries network errors up to maxRetries and rejects when exhausted', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(
      fetchBytesWithRetry('https://cdn.example.com/seg-fail.ts', {
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow('Failed to fetch');

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry HTTP 403 or 404', async () => {
    const fetch403 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('Forbidden', { status: 403 }));

    await expect(
      fetchBytesWithRetry('https://cdn.example.com/forbidden.ts', {
        fetchImpl: fetch403,
      }),
    ).rejects.toThrow(/403/);
    expect(fetch403).toHaveBeenCalledTimes(1);

    const fetch404 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('Not Found', { status: 404 }));

    await expect(
      fetchBytesWithRetry('https://cdn.example.com/missing.ts', {
        fetchImpl: fetch404,
      }),
    ).rejects.toThrow(/404/);
    expect(fetch404).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry AbortError and rejects immediately on pre-aborted signal', async () => {
    const abortErr = new DOMException('The operation was aborted.', 'AbortError');
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(abortErr);

    await expect(
      fetchBytesWithRetry('https://cdn.example.com/aborted.ts', {
        fetchImpl: fetchMock,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    const preAbortedFetch = vi.fn<typeof fetch>();
    await expect(
      fetchBytesWithRetry('https://cdn.example.com/pre-aborted.ts', {
        signal: controller.signal,
        fetchImpl: preAbortedFetch,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(preAbortedFetch).not.toHaveBeenCalled();
  });

  it('sends Range header when valid range { offset, length } is specified', async () => {
    const slice = new Uint8Array([10, 20, 30, 40]);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(slice, {
        status: 206,
        headers: { 'content-range': 'bytes 100-103/500' },
      }),
    );

    const bytes = await fetchBytesWithRetry('https://cdn.example.com/media.mp4', {
      fetchImpl: fetchMock,
      range: { offset: 100, length: 4 },
    });

    expect(bytes).toEqual(slice);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.com/media.mp4',
      expect.objectContaining({
        credentials: 'include',
        headers: { Range: 'bytes=100-103' },
      }),
    );
  });

  it('omits Range header when range has invalid offset or non-positive length', async () => {
    const body = new Uint8Array([1, 2]);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockResolvedValueOnce(new Response(body, { status: 200 }));

    await fetchBytesWithRetry('https://cdn.example.com/a.mp4', {
      fetchImpl: fetchMock,
      range: { offset: 0, length: 0 },
    });
    await fetchBytesWithRetry('https://cdn.example.com/b.mp4', {
      fetchImpl: fetchMock,
      range: { offset: -5, length: 10 },
    });

    expect(fetchMock.mock.calls[0][1]?.headers).toBeUndefined();
    expect(fetchMock.mock.calls[1][1]?.headers).toBeUndefined();
  });
});

describe('fetchTextWithRetry', () => {
  it('decodes UTF-8 response text cleanly', async () => {
    const playlist = '#EXTM3U\n#EXTINF:6.0,\nseg-0.ts\n# utf8-test: café 日本語\n';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(new TextEncoder().encode(playlist), {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl; charset=utf-8' },
      }),
    );

    const text = await fetchTextWithRetry('https://cdn.example.com/master.m3u8', {
      fetchImpl: fetchMock,
    });

    expect(text).toBe(playlist);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
