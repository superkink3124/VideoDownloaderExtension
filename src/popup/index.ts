import './popup.css';
import type {
  ActiveDownloadJob,
  DownloadJobStatus,
  DownloadProgress,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
} from '../shared/types.js';

export interface TabStateResponse {
  items: MediaItem[];
  jobs: ActiveDownloadJob[];
  title?: string;
}

export interface PopupDeps {
  chrome?: typeof chrome;
}

const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac']);

const ACTIVE_JOB_STATUSES = new Set<DownloadJobStatus>([
  'queued',
  'downloading',
  'remuxing',
  'saving',
]);

function isAudioItem(item: MediaItem): boolean {
  if (item.mimeType?.toLowerCase().startsWith('audio/')) {
    return true;
  }
  return Boolean(item.extension && AUDIO_EXTENSIONS.has(item.extension.toLowerCase()));
}

function getSortRank(item: MediaItem): number {
  if (item.kind === 'hls' || item.kind === 'dash') {
    return 0;
  }
  if (!isAudioItem(item)) {
    return 1;
  }
  return 2;
}

/**
 * Sorts detected media items with adaptive streams and videos first, followed by audio.
 */
export function sortMediaItems(items: MediaItem[]): MediaItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = getSortRank(a) - getSortRank(b);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return b.detectedAt - a.detectedAt;
  });
}

function formatBytes(bytes?: number): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return undefined;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function extractUrlLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split('/').filter(Boolean).pop();
    return segment ? `${parsed.hostname}/${segment}` : parsed.hostname;
  } catch {
    return rawUrl;
  }
}

function extractDisplayTitle(item: MediaItem): string {
  if (item.title?.trim()) {
    return item.title.trim();
  }
  try {
    const parsed = new URL(item.url);
    const lastSegment = decodeURIComponent(parsed.pathname.split('/').pop() ?? '');
    if (lastSegment) {
      return lastSegment;
    }
    return parsed.hostname;
  } catch {
    return 'Untitled media';
  }
}

function formatKindBadge(item: MediaItem): string {
  if (item.kind === 'hls') {
    return 'HLS';
  }
  if (item.kind === 'dash') {
    return 'DASH';
  }
  if (item.extension) {
    return item.extension.toUpperCase();
  }
  return isAudioItem(item) ? 'AUDIO' : 'VIDEO';
}

function formatJobStatusText(job: Pick<ActiveDownloadJob, 'status' | 'percent' | 'detail' | 'error'>): string {
  switch (job.status) {
    case 'queued':
      return `Queued (${job.percent}%)`;
    case 'downloading':
      return job.detail ? `${job.detail} ${job.percent}%` : `Downloading ${job.percent}%`;
    case 'remuxing':
      return job.detail ? `${job.detail} ${job.percent}%` : `Remuxing ${job.percent}%`;
    case 'saving':
      return `Saving ${job.percent}%`;
    case 'completed':
      return 'Completed (100%)';
    case 'cancelled':
      return 'Cancelled';
    case 'error':
      return job.error ?? 'Download failed.';
  }
}

function isInspectionBlocked(result: ManifestInspectionResult): boolean {
  if (result.error || result.isLive || result.isDrm) {
    return true;
  }
  return result.variants.length === 0 || !result.variants.some((v) => v.supported);
}

function getInspectionWarning(result: ManifestInspectionResult): string | undefined {
  if (result.error) {
    return result.error;
  }
  if (result.isDrm) {
    return 'DRM-protected streams are not supported.';
  }
  if (result.isLive) {
    return 'Live streams are not supported (VOD only).';
  }
  if (result.variants.length === 0) {
    return 'No stream variants found.';
  }
  const firstSupported = result.variants.find((v) => v.supported);
  if (!firstSupported) {
    return (
      result.variants[0]?.unsupportedReason ??
      'No supported stream variants found.'
    );
  }
  return undefined;
}

/**
 * Mounts the Video Downloader popup UI into `root`, loads active tab state,
 * and subscribes to live background progress and tab state updates.
 */
export async function initPopup(
  root: HTMLElement,
  deps: PopupDeps = {},
): Promise<{ destroy: () => void }> {
  const chromeApi = deps.chrome ?? chrome;

  let activeTabId: number | null = null;
  let items: MediaItem[] = [];
  const jobsByItemId = new Map<string, ActiveDownloadJob>();
  const inspectionsByItemId = new Map<string, ManifestInspectionResult>();
  const inspectingItemIds = new Set<string>();
  const startingItemIds = new Set<string>();
  const selectedVariantByItemId = new Map<string, string>();
  const inlineErrorsByItemId = new Map<string, string>();
  let copiedItemId: string | null = null;

  root.replaceChildren();

  const shell = document.createElement('div');
  shell.className = 'popup-shell';

  const header = document.createElement('header');
  header.className = 'popup-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'popup-title-wrap';

  const heading = document.createElement('h1');
  heading.className = 'popup-title';
  heading.textContent = 'Video Downloader';

  const countBadge = document.createElement('span');
  countBadge.className = 'count-badge';
  countBadge.textContent = '0';

  titleWrap.append(heading, countBadge);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn btn-ghost';
  clearBtn.dataset.action = 'clear';
  clearBtn.textContent = 'Clear';

  header.append(titleWrap, clearBtn);

  const listEl = document.createElement('main');
  listEl.className = 'media-list';

  shell.append(header, listEl);
  root.appendChild(shell);

  function render(): void {
    const sorted = sortMediaItems(items);
    countBadge.textContent = String(sorted.length);
    clearBtn.disabled = activeTabId === null || sorted.length === 0;
    listEl.replaceChildren();

    if (sorted.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';

      const emptyTitle = document.createElement('p');
      emptyTitle.className = 'empty-title';
      emptyTitle.textContent = 'No media detected on this page yet.';

      const emptyHint = document.createElement('p');
      emptyHint.className = 'empty-hint';
      emptyHint.textContent =
        'Play a video or reload the page to capture direct, HLS, or DASH streams.';

      empty.append(emptyTitle, emptyHint);
      listEl.appendChild(empty);
      return;
    }

    for (const item of sorted) {
      const card = document.createElement('article');
      card.className = 'media-card';
      card.dataset.itemId = item.id;

      const cardTop = document.createElement('div');
      cardTop.className = 'media-card-top';

      const titleEl = document.createElement('div');
      titleEl.className = 'media-title';
      titleEl.textContent = extractDisplayTitle(item);
      titleEl.title = extractDisplayTitle(item);

      const badgesEl = document.createElement('div');
      badgesEl.className = 'media-badges';

      const kindBadge = document.createElement('span');
      kindBadge.className = `badge badge-${item.kind}`;
      kindBadge.textContent = formatKindBadge(item);
      badgesEl.appendChild(kindBadge);

      if (isAudioItem(item)) {
        const audioBadge = document.createElement('span');
        audioBadge.className = 'badge badge-audio';
        audioBadge.textContent = 'AUDIO';
        badgesEl.appendChild(audioBadge);
      }

      const sizeText = formatBytes(item.sizeBytes);
      if (sizeText) {
        const sizeBadge = document.createElement('span');
        sizeBadge.className = 'badge badge-size';
        sizeBadge.textContent = sizeText;
        badgesEl.appendChild(sizeBadge);
      }

      cardTop.append(titleEl, badgesEl);

      const urlEl = document.createElement('div');
      urlEl.className = 'media-url';
      urlEl.textContent = extractUrlLabel(item.url);
      urlEl.title = item.url;

      card.append(cardTop, urlEl);

      const job = jobsByItemId.get(item.id);
      const isJobActive = Boolean(job && ACTIVE_JOB_STATUSES.has(job.status));
      const inspection = inspectionsByItemId.get(item.id);
      const isStream = item.kind === 'hls' || item.kind === 'dash';

      if (isStream && inspection && inspection.variants.length > 0) {
        const variantRow = document.createElement('div');
        variantRow.className = 'variant-row';

        const select = document.createElement('select');
        select.className = 'variant-select';
        select.setAttribute('aria-label', 'Stream quality');
        select.disabled = isJobActive;

        let chosenId = selectedVariantByItemId.get(item.id);
        if (!chosenId) {
          chosenId =
            inspection.variants.find((v) => v.supported)?.id ??
            inspection.variants[0]?.id;
          if (chosenId) {
            selectedVariantByItemId.set(item.id, chosenId);
          }
        }

        for (const variant of inspection.variants) {
          const option = document.createElement('option');
          option.value = variant.id;
          option.disabled = !variant.supported;
          option.textContent = variant.supported
            ? variant.label
            : `${variant.label} (${variant.unsupportedReason ?? 'Unsupported'})`;
          select.appendChild(option);
        }

        if (chosenId) {
          select.value = chosenId;
        }

        select.addEventListener('change', () => {
          selectedVariantByItemId.set(item.id, select.value);
        });

        variantRow.appendChild(select);
        card.appendChild(variantRow);
      }

      const warningMessage =
        inlineErrorsByItemId.get(item.id) ??
        (inspection ? getInspectionWarning(inspection) : undefined);

      if (warningMessage) {
        const warningEl = document.createElement('div');
        warningEl.className = 'inline-warning';
        warningEl.textContent = warningMessage;
        card.appendChild(warningEl);
      }

      if (job && isJobActive) {
        const progressWrap = document.createElement('div');
        progressWrap.className = 'progress-wrap';

        const progressBar = document.createElement('div');
        progressBar.className = 'progress-bar';

        const progressFill = document.createElement('div');
        progressFill.className = 'progress-fill';
        const clampedPercent = Math.max(0, Math.min(100, job.percent));
        progressFill.style.width = `${clampedPercent}%`;
        progressBar.appendChild(progressFill);

        const progressLabel = document.createElement('div');
        progressLabel.className = 'progress-label';
        progressLabel.textContent = formatJobStatusText(job);

        progressWrap.append(progressBar, progressLabel);
        card.appendChild(progressWrap);
      } else if (job?.status === 'completed') {
        const statusNote = document.createElement('div');
        statusNote.className = 'status-note status-completed';
        statusNote.textContent = 'Download complete';
        card.appendChild(statusNote);
      } else if (job?.status === 'cancelled') {
        const statusNote = document.createElement('div');
        statusNote.className = 'status-note status-cancelled';
        statusNote.textContent = 'Cancelled';
        card.appendChild(statusNote);
      }

      const actionsEl = document.createElement('div');
      actionsEl.className = 'media-actions';

      if (isStream && !inspection && !isJobActive) {
        const inspectBtn = document.createElement('button');
        inspectBtn.type = 'button';
        inspectBtn.className = 'btn btn-secondary';
        inspectBtn.dataset.action = 'inspect';
        inspectBtn.disabled = inspectingItemIds.has(item.id);
        inspectBtn.textContent = inspectingItemIds.has(item.id)
          ? 'Loading...'
          : 'Load qualities';
        inspectBtn.addEventListener('click', () => {
          void handleInspect(item);
        });
        actionsEl.appendChild(inspectBtn);
      }

      if (isJobActive && job) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-danger';
        cancelBtn.dataset.action = 'cancel';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          void handleCancel(job);
        });
        actionsEl.appendChild(cancelBtn);
      } else {
        const downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'btn btn-primary';
        downloadBtn.dataset.action = 'download';
        downloadBtn.disabled =
          startingItemIds.has(item.id) ||
          Boolean(inspection && isInspectionBlocked(inspection));
        downloadBtn.textContent = 'Download';
        downloadBtn.addEventListener('click', () => {
          void handleDownload(item);
        });
        actionsEl.appendChild(downloadBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost';
      copyBtn.dataset.action = 'copy';
      copyBtn.textContent = copiedItemId === item.id ? 'Copied' : 'Copy URL';
      copyBtn.addEventListener('click', () => {
        void handleCopyUrl(item);
      });
      actionsEl.appendChild(copyBtn);

      card.appendChild(actionsEl);
      listEl.appendChild(card);
    }
  }

  async function refreshTabState(): Promise<void> {
    if (activeTabId === null) {
      items = [];
      jobsByItemId.clear();
      render();
      return;
    }

    const response = (await chromeApi.runtime
      .sendMessage({
        type: 'GET_TAB_STATE',
        target: 'background',
        tabId: activeTabId,
      } satisfies RuntimeMessage)
      .catch(() => undefined)) as TabStateResponse | undefined;

    items = Array.isArray(response?.items) ? response.items : [];
    const activeIds = new Set(items.map((item) => item.id));

    for (const key of Array.from(inspectionsByItemId.keys())) {
      if (!activeIds.has(key)) {
        inspectionsByItemId.delete(key);
        selectedVariantByItemId.delete(key);
        inlineErrorsByItemId.delete(key);
      }
    }

    jobsByItemId.clear();
    if (Array.isArray(response?.jobs)) {
      for (const job of response.jobs) {
        jobsByItemId.set(job.itemId, job);
      }
    }

    render();
  }

  async function handleInspect(item: MediaItem): Promise<void> {
    if (activeTabId === null) {
      return;
    }
    inspectingItemIds.add(item.id);
    inlineErrorsByItemId.delete(item.id);
    render();

    try {
      const result = (await chromeApi.runtime.sendMessage({
        type: 'INSPECT_STREAM',
        target: 'background',
        tabId: activeTabId,
        itemId: item.id,
      } satisfies RuntimeMessage)) as ManifestInspectionResult | undefined;

      if (result) {
        if (
          !result.isLive &&
          !result.isDrm &&
          result.error &&
          result.variants.length === 0
        ) {
          inlineErrorsByItemId.set(item.id, result.error);
        } else {
          inspectionsByItemId.set(item.id, result);
          const firstSupported = result.variants.find((v) => v.supported);
          if (firstSupported) {
            selectedVariantByItemId.set(item.id, firstSupported.id);
          }
        }
      }
    } catch (error) {
      inlineErrorsByItemId.set(
        item.id,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      inspectingItemIds.delete(item.id);
      render();
    }
  }

  async function handleDownload(item: MediaItem): Promise<void> {
    if (activeTabId === null || startingItemIds.has(item.id)) {
      return;
    }
    startingItemIds.add(item.id);
    inlineErrorsByItemId.delete(item.id);
    render();
    const variantId = selectedVariantByItemId.get(item.id);

    try {
      const response = (await chromeApi.runtime.sendMessage({
        type: 'START_DOWNLOAD',
        target: 'background',
        tabId: activeTabId,
        itemId: item.id,
        ...(variantId !== undefined ? { variantId } : {}),
      } satisfies RuntimeMessage)) as
        | { ok?: boolean; job?: ActiveDownloadJob; error?: string }
        | undefined;

      if (response?.ok === false) {
        inlineErrorsByItemId.set(
          item.id,
          response.error ?? 'Failed to start download.',
        );
      } else if (response?.job) {
        const existingJob = jobsByItemId.get(item.id);
        if (
          !existingJob ||
          existingJob.jobId !== response.job.jobId ||
          existingJob.status === 'queued'
        ) {
          jobsByItemId.set(item.id, response.job);
        }
      }
    } catch (error) {
      inlineErrorsByItemId.set(
        item.id,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      startingItemIds.delete(item.id);
      render();
    }
  }

  async function handleCancel(job: ActiveDownloadJob): Promise<void> {
    await chromeApi.runtime
      .sendMessage({
        type: 'CANCEL_DOWNLOAD',
        target: 'background',
        jobId: job.jobId,
      } satisfies RuntimeMessage)
      .catch(() => undefined);
    jobsByItemId.set(job.itemId, { ...job, status: 'cancelled' });
    render();
  }

  async function handleCopyUrl(item: MediaItem): Promise<void> {
    try {
      await navigator.clipboard?.writeText(item.url);
      copiedItemId = item.id;
      render();
    } catch {
      // Clipboard write may fail if unavailable.
    }
  }

  clearBtn.addEventListener('click', () => {
    if (activeTabId === null) {
      return;
    }
    void chromeApi.runtime
      .sendMessage({
        type: 'CLEAR_TAB_STATE',
        target: 'background',
        tabId: activeTabId,
      } satisfies RuntimeMessage)
      .then(() => {
        items = [];
        jobsByItemId.clear();
        inspectionsByItemId.clear();
        selectedVariantByItemId.clear();
        inlineErrorsByItemId.clear();
        render();
      })
      .catch(() => undefined);
  });

  function applyProgress(progress: DownloadProgress): void {
    if (activeTabId === null || progress.tabId !== activeTabId) {
      return;
    }
    const existing = jobsByItemId.get(progress.itemId);
    const nextJob: ActiveDownloadJob = {
      jobId: progress.jobId,
      itemId: progress.itemId,
      tabId: progress.tabId,
      filename: existing?.filename ?? 'video.mp4',
      downloadId: existing?.downloadId,
      ruleIds: existing?.ruleIds ?? [],
      status: progress.status,
      percent: progress.percent,
      detail: progress.detail,
      error: progress.error,
    };
    jobsByItemId.set(progress.itemId, nextJob);
    if (progress.status === 'error' && progress.error) {
      inlineErrorsByItemId.set(progress.itemId, progress.error);
    } else if (ACTIVE_JOB_STATUSES.has(progress.status)) {
      inlineErrorsByItemId.delete(progress.itemId);
    }
    render();
  }

  const onRuntimeMessage = (message: unknown): boolean => {
    if (!message || typeof message !== 'object') {
      return false;
    }
    const candidate = message as Partial<RuntimeMessage>;
    if (candidate.target !== 'popup') {
      return false;
    }

    const msg = candidate as Extract<RuntimeMessage, { target: 'popup' }>;
    if (msg.type === 'DOWNLOAD_PROGRESS') {
      applyProgress(msg.progress);
    } else if (msg.type === 'TAB_STATE_UPDATED') {
      if (activeTabId !== null && msg.tabId === activeTabId) {
        void refreshTabState();
      }
    }
    return false;
  };

  chromeApi.runtime.onMessage.addListener(onRuntimeMessage);

  try {
    const [activeTab] = await chromeApi.tabs.query({
      active: true,
      currentWindow: true,
    });
    activeTabId =
      typeof activeTab?.id === 'number' && activeTab.id >= 0
        ? activeTab.id
        : null;
  } catch {
    activeTabId = null;
  }

  await refreshTabState();

  return {
    destroy: () => {
      chromeApi.runtime.onMessage.removeListener?.(onRuntimeMessage);
    },
  };
}

if (
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  chrome.tabs &&
  chrome.runtime?.onMessage
) {
  const app = document.getElementById('app');
  if (app) {
    void initPopup(app);
  }
}
