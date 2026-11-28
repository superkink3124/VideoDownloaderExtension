export interface FetchRetryOptions {
  signal?: AbortSignal;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  credentials?: RequestCredentials;
  range?: { offset: number; length: number };
}

export interface FetchPoolOptions {
  concurrency?: number;
  signal?: AbortSignal;
}

class HttpFetchError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, statusText: string, retryable: boolean) {
    const suffix = statusText ? ` ${statusText}` : '';
    super(`HTTP ${status}${suffix}`);
    this.name = 'HttpFetchError';
    this.status = status;
    this.retryable = retryable;
  }
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name: unknown }).name === 'AbortError'
  );
}

function isRetryableError(error: unknown, signal?: AbortSignal): boolean {
  if (isAbortError(error, signal)) {
    return false;
  }
  if (error instanceof HttpFetchError) {
    return error.retryable;
  }
  // Network/transport failures from fetch() are transient and safe to retry.
  return true;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Fetch binary bytes from `url` with `credentials: 'include'` by default and
 * bounded retries for transient HTTP 5xx or network errors.
 * Does NOT retry HTTP 4xx responses or AbortError.
 */
export async function fetchBytesWithRetry(
  url: string,
  options: FetchRetryOptions = {},
): Promise<Uint8Array> {
  const {
    signal,
    maxRetries = 2,
    fetchImpl = fetch,
    credentials = 'include',
    range,
  } = options;

  const rangeOffset = range ? Math.floor(range.offset) : -1;
  const rangeLength = range ? Math.floor(range.length) : 0;
  const rangeHeader =
    range !== undefined &&
    Number.isFinite(range.offset) &&
    Number.isFinite(range.length) &&
    rangeOffset >= 0 &&
    rangeLength > 0
      ? `bytes=${rangeOffset}-${rangeOffset + rangeLength - 1}`
      : undefined;

  const retries = Math.max(0, Math.floor(maxRetries));

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    try {
      const response = await fetchImpl(url, {
        credentials,
        signal,
        ...(rangeHeader ? { headers: { Range: rangeHeader } } : {}),
      });

      if (!response.ok) {
        const retryable = response.status >= 500 && response.status < 600;
        throw new HttpFetchError(response.status, response.statusText, retryable);
      }

      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (error) {
      if (attempt >= retries || !isRetryableError(error, signal)) {
        if (isAbortError(error, signal)) {
          throw createAbortError(signal);
        }
        throw error;
      }

      const backoffMs = 50 * (attempt + 1);
      await sleepWithAbort(backoffMs, signal);
    }
  }

  throw new Error('Unexpected fetch retry exhaustion');
}

/**
 * Fetch UTF-8 text from `url` with the same retry, credentials, and abort
 * semantics as `fetchBytesWithRetry`.
 */
export async function fetchTextWithRetry(
  url: string,
  options: FetchRetryOptions = {},
): Promise<string> {
  const bytes = await fetchBytesWithRetry(url, options);
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Run `worker` across `items` with at most `concurrency` (default 4) workers
 * active simultaneously. Stops dispatching new items when `signal` aborts or
 * when a worker fails.
 */
export async function runFetchPool<T>(
  items: T[],
  worker: (item: T, index: number) => Promise<void>,
  options: FetchPoolOptions = {},
): Promise<void> {
  const { concurrency = 4, signal } = options;

  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new RangeError(`Invalid concurrency: ${concurrency}`);
  }
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  if (items.length === 0) {
    return;
  }

  const workerCount = Math.min(items.length, Math.floor(concurrency));
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  async function runWorker(): Promise<void> {
    while (true) {
      if (hasError || signal?.aborted) {
        return;
      }

      const index = nextIndex;
      if (index >= items.length) {
        return;
      }
      nextIndex += 1;

      try {
        await worker(items[index], index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (hasError) {
    if (isAbortError(firstError, signal)) {
      throw createAbortError(signal);
    }
    throw firstError;
  }

  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}
