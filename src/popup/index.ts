import './popup.css';
import type {
  ActiveDownloadJob,
  DownloadJobStatus,
  DownloadProgress,
  ManifestInspectionResult,
  MediaItem,
  RuntimeMessage,
  StreamVariant,
  VideoPreviewMedia,
} from '../shared/types.js';
import { mountVideoPreview, type HlsStaticLike } from './previewPlayer.js';

export interface TabStateResponse {
  items: MediaItem[];
  jobs: ActiveDownloadJob[];
  title?: string;
  preview?: VideoPreviewMedia;
}

export interface PopupDeps {
  chrome?: typeof chrome;
  HlsImpl?: HlsStaticLike;
}

interface ActivePreviewState {
  itemId: string;
  previewId?: string;
  panelEl: HTMLDivElement;
  player: { destroy: () => void };
}

interface CardNodes {
  itemId: string;
  card: HTMLElement;
  headerEl: HTMLDivElement;
  thumbWrapEl?: HTMLDivElement;
  thumbEl?: HTMLDivElement;
  durationBadgeEl?: HTMLSpanElement;
  playOverlayEl?: HTMLSpanElement;
  renderedThumbSrc?: string;
  metaEl: HTMLDivElement;
  titleEl: HTMLDivElement;
  badgesEl: HTMLDivElement;
  urlEl: HTMLDivElement;
  detailsEl: HTMLDivElement;
  actionsEl: HTMLDivElement;
  variantKey?: string;
  variantSelect?: HTMLSelectElement;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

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
  if (item.kind === 'hls' || item.kind === 'dash' || item.kind === 'youtube') {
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

const PRIORITY_URL_QUERY_KEYS = [
  'itag',
  'id',
  'v',
  'quality',
  'res',
  'format',
  'mime',
  'type',
  'stream',
  'name',
];

export function formatDuration(seconds?: number): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  const total = Math.floor(seconds);
  if (total <= 0) {
    return undefined;
  }
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function getBaseUrlLabel(parsed: URL): string {
  const segment = parsed.pathname.split('/').filter(Boolean).pop();
  return segment ? `${parsed.hostname}/${segment}` : parsed.hostname;
}

function truncateLabelToken(value: string, maxLen = 20): string {
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
}

function extractDistinguishingPath(parsed: URL, others: URL[]): string | undefined {
  const segs = parsed.pathname.split('/').filter(Boolean);
  if (segs.length <= 1) {
    return undefined;
  }
  const lastIdx = segs.length - 1;
  for (let offset = 1; offset <= lastIdx; offset += 1) {
    const idx = lastIdx - offset;
    const val = segs[idx];
    const differs = others.some((other) => {
      const otherSegs = other.pathname.split('/').filter(Boolean);
      const otherIdx = otherSegs.length - 1 - offset;
      return otherIdx < 0 || otherSegs[otherIdx] !== val;
    });
    if (differs) {
      const prev = idx > 0 ? segs[idx - 1] : undefined;
      if (prev && /^[a-z_][a-z0-9_-]{0,12}$/i.test(prev) && !/^\d+$/.test(prev)) {
        return `${truncateLabelToken(prev)}/${truncateLabelToken(val)}`;
      }
      return truncateLabelToken(val);
    }
  }
  return undefined;
}

function extractDistinguishingQuery(parsed: URL, others: URL[]): string | undefined {
  const allKeys = new Set<string>();
  for (const key of parsed.searchParams.keys()) {
    allKeys.add(key);
  }
  const differingKeys: string[] = [];
  for (const key of allKeys) {
    const val = parsed.searchParams.get(key) ?? '';
    if (others.some((other) => (other.searchParams.get(key) ?? '') !== val)) {
      differingKeys.push(key);
    }
  }
  if (differingKeys.length === 0) {
    return undefined;
  }
  differingKeys.sort((a, b) => {
    const ia = PRIORITY_URL_QUERY_KEYS.indexOf(a);
    const ib = PRIORITY_URL_QUERY_KEYS.indexOf(b);
    if (ia !== -1 && ib !== -1) {
      return ia - ib;
    }
    if (ia !== -1) {
      return -1;
    }
    if (ib !== -1) {
      return 1;
    }
    return 0;
  });
  const parts = differingKeys.slice(0, 2).map((key) => {
    const val = parsed.searchParams.get(key) ?? '';
    return val ? `${key}=${truncateLabelToken(val, 16)}` : key;
  });
  return parts.length > 0 ? parts.join('&') : undefined;
}

export function extractUrlLabel(rawUrl: string, allItems?: MediaItem[]): string {
  try {
    const parsed = new URL(rawUrl);
    const base = getBaseUrlLabel(parsed);
    if (!allItems || allItems.length <= 1) {
      return base;
    }

    const collidingMap = new Map<string, URL>();
    for (const item of allItems) {
      try {
        const candidate = new URL(item.url);
        if (getBaseUrlLabel(candidate) === base) {
          collidingMap.set(candidate.href, candidate);
        }
      } catch {
        // Ignore unparseable URLs when grouping collisions.
      }
    }

    if (collidingMap.size <= 1) {
      return base;
    }

    const others = Array.from(collidingMap.values()).filter((u) => u.href !== parsed.href);
    if (others.length === 0) {
      return base;
    }

    const segs = parsed.pathname.split('/').filter(Boolean);
    const lastSeg = segs.pop();
    const distPath = extractDistinguishingPath(parsed, others);
    const distQuery = extractDistinguishingQuery(parsed, others);

    let label = base;
    if (distPath && lastSeg) {
      label = `${parsed.hostname}/…/${distPath}/${lastSeg}`;
    } else if (distPath) {
      label = `${parsed.hostname}/…/${distPath}`;
    }

    if (distQuery) {
      label = `${label}?${distQuery}`;
    } else if (!distPath && parsed.search) {
      label = `${label}${truncateLabelToken(parsed.search, 28)}`;
    }
    return label;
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
  if (item.kind === 'youtube') {
    return 'YT';
  }
  if (item.extension) {
    return item.extension.toUpperCase();
  }
  return isAudioItem(item) ? 'AUDIO' : 'VIDEO';
}

function formatJobStatusText(
  job: Pick<ActiveDownloadJob, 'status' | 'percent' | 'detail' | 'error'>,
): string {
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

function getSafeThumbnailUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^data:image\//i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function createThumbPlaceholderSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'media-thumb-placeholder');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const frame = document.createElementNS(SVG_NS, 'rect');
  frame.setAttribute('x', '2.5');
  frame.setAttribute('y', '4.5');
  frame.setAttribute('width', '19');
  frame.setAttribute('height', '15');
  frame.setAttribute('rx', '2.5');
  frame.setAttribute('stroke', 'currentColor');
  frame.setAttribute('stroke-width', '1.75');

  const play = document.createElementNS(SVG_NS, 'polygon');
  play.setAttribute('points', '10,8.75 16,12 10,15.25');
  play.setAttribute('fill', 'currentColor');

  svg.append(frame, play);
  return svg;
}

function createThumbPlayOverlay(): HTMLSpanElement {
  const overlay = document.createElement('span');
  overlay.className = 'thumb-play-overlay';
  overlay.setAttribute('aria-hidden', 'true');

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'thumb-play-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');

  const play = document.createElementNS(SVG_NS, 'polygon');
  play.setAttribute('points', '8,5.5 19,12 8,18.5');
  svg.appendChild(play);

  overlay.appendChild(svg);
  return overlay;
}

function buildVariantKey(inspection: ManifestInspectionResult): string {
  return inspection.variants
    .map(
      (v) =>
        `${v.id}:${v.label}:${v.hasAudio === false ? '0' : '1'}:${v.supported ? '1' : '0'}:${v.unsupportedReason ?? ''}`,
    )
    .join('|');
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

  let destroyed = false;
  let activeTabId: number | null = null;
  let items: MediaItem[] = [];
  let tabPreview: VideoPreviewMedia | undefined;
  const jobsByItemId = new Map<string, ActiveDownloadJob>();
  const inspectionsByItemId = new Map<string, ManifestInspectionResult>();
  const inspectingItemIds = new Set<string>();
  const startingItemIds = new Set<string>();
  const selectedVariantByItemId = new Map<string, string>();
  const inlineErrorsByItemId = new Map<string, string>();
  const itemById = new Map<string, MediaItem>();
  const cardsByItemId = new Map<string, CardNodes>();
  let copiedItemId: string | null = null;
  let activePreview: ActivePreviewState | null = null;
  let startingPreviewItemId: string | null = null;
  let previewRequestSeq = 0;
  const HOVER_PREVIEW_DELAY_MS = 200;
  let hoverPreviewTimer: ReturnType<typeof setTimeout> | null = null;
  let hoverPreviewItemId: string | null = null;
  let hoveredThumbItemId: string | null = null;
  let hoverSuppressedItemId: string | null = null;

  function clearHoverPreviewTimer(): void {
    if (hoverPreviewTimer !== null) {
      clearTimeout(hoverPreviewTimer);
      hoverPreviewTimer = null;
    }
    hoverPreviewItemId = null;
  }

  function getSelectedVariant(item: MediaItem): StreamVariant | undefined {
    const inspection = inspectionsByItemId.get(item.id);
    const variants = inspection?.variants ?? item.youtubeVariants ?? [];
    if (variants.length === 0) {
      return undefined;
    }
    const chosenId = selectedVariantByItemId.get(item.id);
    if (chosenId) {
      const found = variants.find((v) => v.id === chosenId);
      if (found) {
        return found;
      }
    }
    return variants.find((v) => v.supported) ?? variants[0];
  }

  function isPreviewableItem(item: MediaItem): boolean {
    if (item.kind === 'hls') {
      return true;
    }
    if (item.kind === 'direct') {
      return !isAudioItem(item);
    }
    if (item.kind === 'youtube') {
      const variant = getSelectedVariant(item);
      return Boolean(variant && variant.supported && variant.url && !variant.audioUrl);
    }
    return false;
  }

  const previewPort = chromeApi.runtime.connect?.({ name: 'popup-preview' });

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

  function sendStopPreview(previewId: string): Promise<void> {
    return chromeApi.runtime
      .sendMessage({
        type: 'STOP_PREVIEW',
        target: 'background',
        previewId,
      } satisfies RuntimeMessage)
      .then(() => undefined)
      .catch(() => undefined);
  }

  async function closeActivePreview(
    options: { skipRender?: boolean } = {},
  ): Promise<void> {
    const current = activePreview;
    if (!current) {
      return;
    }
    activePreview = null;
    current.player.destroy();
    current.panelEl.remove();
    if (!options.skipRender && !destroyed) {
      render();
    }
    if (current.previewId) {
      await sendStopPreview(current.previewId);
    }
  }

  function createEmptyState(): HTMLDivElement {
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
    return empty;
  }

  function createCardNodes(item: MediaItem): CardNodes {
    const card = document.createElement('article');
    card.className = 'media-card';
    card.dataset.itemId = item.id;

    const headerEl = document.createElement('div');
    headerEl.className = 'media-card-header';

    const metaEl = document.createElement('div');
    metaEl.className = 'media-meta';

    const cardTop = document.createElement('div');
    cardTop.className = 'media-card-top';

    const titleEl = document.createElement('div');
    titleEl.className = 'media-title';

    const badgesEl = document.createElement('div');
    badgesEl.className = 'media-badges';

    cardTop.append(titleEl, badgesEl);

    const urlEl = document.createElement('div');
    urlEl.className = 'media-url';

    metaEl.append(cardTop, urlEl);
    headerEl.append(metaEl);

    const detailsEl = document.createElement('div');
    detailsEl.className = 'media-card-details';
    detailsEl.hidden = true;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'media-actions';

    card.append(headerEl, detailsEl, actionsEl);

    return {
      itemId: item.id,
      card,
      headerEl,
      metaEl,
      titleEl,
      badgesEl,
      urlEl,
      detailsEl,
      actionsEl,
    };
  }

  function updateCardThumb(
    nodes: CardNodes,
    item: MediaItem,
    durationText: string | undefined,
    previewable: boolean,
  ): void {
    if (isAudioItem(item)) {
      if (hoveredThumbItemId === item.id) {
        hoveredThumbItemId = null;
      }
      if (nodes.thumbWrapEl) {
        nodes.thumbWrapEl.remove();
        nodes.thumbWrapEl = undefined;
        nodes.thumbEl = undefined;
        nodes.durationBadgeEl = undefined;
        nodes.playOverlayEl = undefined;
        nodes.renderedThumbSrc = undefined;
      }
      return;
    }

    if (!nodes.thumbWrapEl) {
      const thumbWrapEl = document.createElement('div');
      thumbWrapEl.className = 'thumb-wrap';

      const thumbEl = document.createElement('div');
      thumbEl.className = 'media-thumb';
      thumbWrapEl.appendChild(thumbEl);

      thumbWrapEl.addEventListener('mouseenter', () => {
        hoveredThumbItemId = item.id;
        const latest = itemById.get(item.id);
        if (
          destroyed ||
          !latest ||
          !isPreviewableItem(latest) ||
          activePreview?.itemId === latest.id ||
          startingPreviewItemId === latest.id ||
          hoverSuppressedItemId === latest.id
        ) {
          return;
        }
        clearHoverPreviewTimer();
        hoverPreviewItemId = latest.id;
        hoverPreviewTimer = setTimeout(() => {
          const currentItem = itemById.get(item.id);
          hoverPreviewTimer = null;
          hoverPreviewItemId = null;
          if (
            destroyed ||
            !currentItem ||
            !isPreviewableItem(currentItem) ||
            activePreview?.itemId === currentItem.id ||
            startingPreviewItemId === currentItem.id ||
            hoverSuppressedItemId === currentItem.id
          ) {
            return;
          }
          void handleStartPreview(currentItem);
        }, HOVER_PREVIEW_DELAY_MS);
      });

      thumbWrapEl.addEventListener('mouseleave', () => {
        if (hoveredThumbItemId === item.id) {
          hoveredThumbItemId = null;
        }
        if (hoverPreviewItemId === item.id) {
          clearHoverPreviewTimer();
        }
        if (hoverSuppressedItemId === item.id) {
          hoverSuppressedItemId = null;
        }
      });

      thumbWrapEl.addEventListener('click', () => {
        const latest = itemById.get(item.id);
        if (!latest || (!isPreviewableItem(latest) && activePreview?.itemId !== latest.id)) {
          return;
        }
        clearHoverPreviewTimer();
        if (activePreview?.itemId === latest.id) {
          if (hoveredThumbItemId === latest.id) {
            hoverSuppressedItemId = latest.id;
          }
          previewRequestSeq += 1;
          void closeActivePreview();
          return;
        }
        hoverSuppressedItemId = null;
        void handleStartPreview(latest);
      });

      nodes.thumbWrapEl = thumbWrapEl;
      nodes.thumbEl = thumbEl;
      nodes.headerEl.insertBefore(thumbWrapEl, nodes.metaEl);
    }

    nodes.thumbWrapEl.classList.toggle('thumb-previewable', previewable);

    if (previewable) {
      if (!nodes.playOverlayEl) {
        nodes.playOverlayEl = createThumbPlayOverlay();
        nodes.thumbWrapEl.appendChild(nodes.playOverlayEl);
      }
    } else if (nodes.playOverlayEl) {
      nodes.playOverlayEl.remove();
      nodes.playOverlayEl = undefined;
    }

    if (durationText) {
      if (!nodes.durationBadgeEl) {
        const durationBadgeEl = document.createElement('span');
        durationBadgeEl.className = 'thumb-duration';
        nodes.durationBadgeEl = durationBadgeEl;
        nodes.thumbWrapEl.appendChild(durationBadgeEl);
      }
      nodes.durationBadgeEl.textContent = durationText;
    } else if (nodes.durationBadgeEl) {
      nodes.durationBadgeEl.remove();
      nodes.durationBadgeEl = undefined;
    }

    const thumbEl = nodes.thumbEl!;

    const nextThumbSrc =
      getSafeThumbnailUrl(item.thumbnailDataUrl) ??
      getSafeThumbnailUrl(tabPreview?.thumbnailDataUrl) ??
      getSafeThumbnailUrl(item.posterUrl) ??
      getSafeThumbnailUrl(tabPreview?.posterUrl);

    if (!nextThumbSrc) {
      nodes.renderedThumbSrc = undefined;
      if (
        thumbEl.querySelector('img') ||
        !thumbEl.querySelector('svg')
      ) {
        thumbEl.replaceChildren(createThumbPlaceholderSvg());
      }
      return;
    }

    if (nodes.renderedThumbSrc === nextThumbSrc) {
      return;
    }

    nodes.renderedThumbSrc = nextThumbSrc;

    const img = document.createElement('img');
    img.className = 'media-thumb-img';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('error', () => {
      if (nodes.renderedThumbSrc !== nextThumbSrc) {
        return;
      }
      thumbEl.replaceChildren(createThumbPlaceholderSvg());
    });
    img.src = nextThumbSrc;
    thumbEl.replaceChildren(img);
  }

  function updateCardNodes(nodes: CardNodes, item: MediaItem): void {
    const job = jobsByItemId.get(item.id);
    const isJobActive = Boolean(job && ACTIVE_JOB_STATUSES.has(job.status));
    const inspection = inspectionsByItemId.get(item.id);
    const isStream =
      item.kind === 'hls' || item.kind === 'dash' || item.kind === 'youtube';
    const isAudio = isAudioItem(item);

    const resolvedDuration =
      item.durationSeconds ??
      inspection?.durationSeconds ??
      (!isAudio ? tabPreview?.durationSeconds : undefined);
    const durationText = formatDuration(resolvedDuration);

    const displayTitle = extractDisplayTitle(item);
    nodes.titleEl.textContent = displayTitle;
    nodes.titleEl.title = displayTitle;

    const badges: HTMLSpanElement[] = [];
    const kindBadge = document.createElement('span');
    kindBadge.className = `badge badge-${item.kind}`;
    kindBadge.textContent = formatKindBadge(item);
    badges.push(kindBadge);

    if (isAudio) {
      const audioBadge = document.createElement('span');
      audioBadge.className = 'badge badge-audio';
      audioBadge.textContent = 'AUDIO';
      badges.push(audioBadge);

      if (durationText) {
        const durationBadge = document.createElement('span');
        durationBadge.className = 'badge badge-duration';
        durationBadge.textContent = durationText;
        badges.push(durationBadge);
      }
    }

    const sizeText =
      item.kind === 'direct' && typeof item.sizeBytes === 'number' && item.sizeBytes > 0
        ? formatBytes(item.sizeBytes)
        : undefined;
    if (sizeText) {
      const sizeBadge = document.createElement('span');
      sizeBadge.className = 'badge badge-size';
      sizeBadge.textContent = sizeText;
      badges.push(sizeBadge);
    }
    nodes.badgesEl.replaceChildren(...badges);

    nodes.urlEl.textContent = extractUrlLabel(item.url, items);
    nodes.urlEl.title = item.url;

    const detailChildren: HTMLElement[] = [];

    if (isStream && inspection && inspection.variants.length > 0) {
      const variantKey = buildVariantKey(inspection);
      let chosenId = selectedVariantByItemId.get(item.id);
      if (!chosenId || !inspection.variants.some((v) => v.id === chosenId)) {
        chosenId =
          inspection.variants.find((v) => v.supported)?.id ??
          inspection.variants[0]?.id;
        if (chosenId) {
          selectedVariantByItemId.set(item.id, chosenId);
        }
      }

      if (!nodes.variantSelect || nodes.variantKey !== variantKey) {
        const select = document.createElement('select');
        select.className = 'variant-select';
        select.setAttribute('aria-label', 'Stream quality');

        for (const variant of inspection.variants) {
          const option = document.createElement('option');
          option.value = variant.id;
          option.disabled = !variant.supported;
          if (!variant.supported) {
            option.textContent = `${variant.label} (${variant.unsupportedReason ?? 'Unsupported'})`;
          } else if (variant.hasAudio === false) {
            option.textContent = `${variant.label} (video only — no audio)`;
          } else {
            option.textContent = variant.label;
          }
          select.appendChild(option);
        }

        select.addEventListener('change', () => {
          selectedVariantByItemId.set(item.id, select.value);
          render();
        });

        nodes.variantSelect = select;
        nodes.variantKey = variantKey;
      }

      nodes.variantSelect.disabled = isJobActive;
      if (chosenId) {
        nodes.variantSelect.value = chosenId;
      }

      const variantRow = document.createElement('div');
      variantRow.className = 'variant-row';
      variantRow.appendChild(nodes.variantSelect);
      detailChildren.push(variantRow);
    } else {
      nodes.variantSelect = undefined;
      nodes.variantKey = undefined;
    }

    const previewable = isPreviewableItem(item);
    updateCardThumb(nodes, item, durationText, previewable);

    const cipheredWarning = item.cipheredOnly
      ? 'YouTube encrypted this stream (signatureCipher); pure-browser download without yt-dlp is unavailable for this video.'
      : undefined;

    const emptyYoutubeWarning =
      item.kind === 'youtube' &&
      !item.cipheredOnly &&
      (!item.youtubeVariants || item.youtubeVariants.length === 0)
        ? 'No downloadable YouTube stream variants found.'
        : undefined;

    const warningMessage =
      inlineErrorsByItemId.get(item.id) ??
      cipheredWarning ??
      emptyYoutubeWarning ??
      (inspection ? getInspectionWarning(inspection) : undefined);

    if (warningMessage) {
      const warningEl = document.createElement('div');
      warningEl.className = 'inline-warning';
      warningEl.textContent = warningMessage;
      detailChildren.push(warningEl);
    }

    const selectedVariant = getSelectedVariant(item);
    const isVideoOnly =
      !isAudio &&
      (selectedVariant ? selectedVariant.hasAudio === false : inspection?.hasAudio === false);
    if (isVideoOnly && !cipheredWarning) {
      const videoOnlyEl = document.createElement('div');
      videoOnlyEl.className = 'inline-warning inline-video-only';
      videoOnlyEl.textContent = 'Video only — this stream has no audio track.';
      detailChildren.push(videoOnlyEl);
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
      detailChildren.push(progressWrap);
    } else if (job?.status === 'completed') {
      const statusNote = document.createElement('div');
      statusNote.className = 'status-note status-completed';
      statusNote.textContent = 'Download complete';
      detailChildren.push(statusNote);
    } else if (job?.status === 'cancelled') {
      const statusNote = document.createElement('div');
      statusNote.className = 'status-note status-cancelled';
      statusNote.textContent = 'Cancelled';
      detailChildren.push(statusNote);
    }

    nodes.detailsEl.replaceChildren(...detailChildren);
    nodes.detailsEl.hidden = detailChildren.length === 0;

    const actions: HTMLButtonElement[] = [];

    if (isStream && item.kind !== 'youtube' && !inspection && !isJobActive) {
      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.className = 'btn btn-secondary';
      inspectBtn.dataset.action = 'inspect';
      inspectBtn.disabled = inspectingItemIds.has(item.id);
      inspectBtn.textContent = inspectingItemIds.has(item.id)
        ? 'Loading...'
        : 'Load qualities';
      inspectBtn.addEventListener('click', () => {
        const latest = itemById.get(item.id) ?? item;
        void handleInspect(latest);
      });
      actions.push(inspectBtn);
    }

    const hasSupportedVariant = Boolean(inspection?.variants.some((v) => v.supported));
    const blockedByCipher = Boolean(item.cipheredOnly && !hasSupportedVariant);
    const blockedByEmptyYoutube =
      item.kind === 'youtube' &&
      !item.cipheredOnly &&
      (!item.youtubeVariants || item.youtubeVariants.length === 0);

    if (isJobActive && job) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-danger';
      cancelBtn.dataset.action = 'cancel';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        const latestJob = jobsByItemId.get(item.id) ?? job;
        void handleCancel(latestJob);
      });
      actions.push(cancelBtn);
    } else {
      const downloadBtn = document.createElement('button');
      downloadBtn.type = 'button';
      downloadBtn.className = 'btn btn-primary';
      downloadBtn.dataset.action = 'download';
      downloadBtn.disabled =
        startingItemIds.has(item.id) ||
        blockedByCipher ||
        blockedByEmptyYoutube ||
        Boolean(inspection && isInspectionBlocked(inspection));
      downloadBtn.textContent = 'Download';
      downloadBtn.addEventListener('click', () => {
        const latest = itemById.get(item.id) ?? item;
        void handleDownload(latest);
      });
      actions.push(downloadBtn);
    }

    const isThisActive = activePreview?.itemId === item.id;
    if (previewable || isThisActive) {
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'btn btn-secondary';
      previewBtn.dataset.action = isThisActive ? 'close' : 'preview';
      previewBtn.disabled = !isThisActive && startingPreviewItemId === item.id;
      previewBtn.textContent = isThisActive
        ? 'Close'
        : startingPreviewItemId === item.id
          ? 'Loading...'
          : 'Preview';
      previewBtn.addEventListener('click', () => {
        if (activePreview?.itemId === item.id) {
          if (hoveredThumbItemId === item.id) {
            hoverSuppressedItemId = item.id;
          }
          previewRequestSeq += 1;
          void closeActivePreview();
          return;
        }
        const latest = itemById.get(item.id) ?? item;
        void handleStartPreview(latest);
      });
      actions.push(previewBtn);
    }

    if (item.kind === 'dash' || item.kind === 'youtube') {
      const focusBtn = document.createElement('button');
      focusBtn.type = 'button';
      focusBtn.className = 'btn btn-secondary';
      focusBtn.dataset.action = 'focus';
      focusBtn.textContent = 'Focus';
      focusBtn.addEventListener('click', () => {
        const latest = itemById.get(item.id) ?? item;
        void handleFocusVideo(latest);
      });
      actions.push(focusBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-ghost';
    copyBtn.dataset.action = 'copy';
    copyBtn.textContent = copiedItemId === item.id ? 'Copied' : 'Copy URL';
    copyBtn.addEventListener('click', () => {
      const latest = itemById.get(item.id) ?? item;
      void handleCopyUrl(latest);
    });
    actions.push(copyBtn);

    nodes.actionsEl.replaceChildren(...actions);
  }

  function reconcileCardOrder(sorted: MediaItem[]): void {
    const activeCard = activePreview
      ? cardsByItemId.get(activePreview.itemId)?.card
      : undefined;

    if (activeCard && activeCard.parentElement === listEl) {
      const activeIdx = sorted.findIndex((item) => item.id === activePreview?.itemId);
      if (activeIdx >= 0) {
        let nextRef: ChildNode = activeCard;
        for (let i = activeIdx - 1; i >= 0; i -= 1) {
          const card = cardsByItemId.get(sorted[i].id)!.card;
          if (card.nextSibling !== nextRef) {
            listEl.insertBefore(card, nextRef);
          }
          nextRef = card;
        }

        let prevRef: ChildNode = activeCard;
        for (let i = activeIdx + 1; i < sorted.length; i += 1) {
          const card = cardsByItemId.get(sorted[i].id)!.card;
          if (prevRef.nextSibling !== card) {
            listEl.insertBefore(card, prevRef.nextSibling);
          }
          prevRef = card;
        }
        return;
      }
    }

    let prevRef: ChildNode | null = null;
    for (const item of sorted) {
      const card = cardsByItemId.get(item.id)!.card;
      const expectedTarget: ChildNode | null = prevRef
        ? prevRef.nextSibling
        : listEl.firstChild;
      if (card !== expectedTarget) {
        listEl.insertBefore(card, expectedTarget);
      }
      prevRef = card;
    }
  }

  function render(): void {
    const sorted = sortMediaItems(items);
    itemById.clear();
    for (const item of sorted) {
      itemById.set(item.id, item);
    }

    countBadge.textContent = String(sorted.length);
    clearBtn.disabled = activeTabId === null || sorted.length === 0;

    if (activePreview && !itemById.has(activePreview.itemId)) {
      previewRequestSeq += 1;
      void closeActivePreview({ skipRender: true });
    }

    if (sorted.length === 0) {
      cardsByItemId.clear();
      listEl.replaceChildren(createEmptyState());
      return;
    }

    listEl.querySelector('.empty-state')?.remove();

    for (const [id, nodes] of cardsByItemId.entries()) {
      if (!itemById.has(id)) {
        nodes.card.remove();
        cardsByItemId.delete(id);
      }
    }

    for (const item of sorted) {
      let nodes = cardsByItemId.get(item.id);
      if (!nodes) {
        nodes = createCardNodes(item);
        cardsByItemId.set(item.id, nodes);
      }
      updateCardNodes(nodes, item);
    }

    reconcileCardOrder(sorted);
  }

  async function refreshTabState(): Promise<void> {
    if (destroyed) {
      return;
    }
    if (activeTabId === null) {
      items = [];
      tabPreview = undefined;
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

    if (destroyed) {
      return;
    }

    items = Array.isArray(response?.items) ? response.items : [];
    tabPreview = response?.preview;
    const activeIds = new Set(items.map((item) => item.id));

    for (const key of Array.from(inspectionsByItemId.keys())) {
      if (!activeIds.has(key)) {
        inspectionsByItemId.delete(key);
        selectedVariantByItemId.delete(key);
        inlineErrorsByItemId.delete(key);
      }
    }

    if (hoverPreviewItemId && !activeIds.has(hoverPreviewItemId)) {
      clearHoverPreviewTimer();
    }
    if (hoveredThumbItemId && !activeIds.has(hoveredThumbItemId)) {
      hoveredThumbItemId = null;
    }
    if (hoverSuppressedItemId && !activeIds.has(hoverSuppressedItemId)) {
      hoverSuppressedItemId = null;
    }

    for (const item of items) {
      if (item.kind === 'youtube') {
        if (item.youtubeVariants && item.youtubeVariants.length > 0) {
          inspectionsByItemId.set(item.id, {
            isLive: false,
            isDrm: false,
            ...(item.durationSeconds !== undefined
              ? { durationSeconds: item.durationSeconds }
              : {}),
            hasAudio: item.youtubeVariants.some((v) => v.hasAudio !== false),
            variants: item.youtubeVariants,
          });
          const existingSelected = selectedVariantByItemId.get(item.id);
          const stillValid =
            existingSelected &&
            item.youtubeVariants.some((v) => v.id === existingSelected);
          if (!stillValid) {
            const defaultVariant =
              item.youtubeVariants.find((v) => v.supported) ??
              item.youtubeVariants[0];
            if (defaultVariant) {
              selectedVariantByItemId.set(item.id, defaultVariant.id);
            }
          }
        } else {
          inspectionsByItemId.delete(item.id);
          selectedVariantByItemId.delete(item.id);
        }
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
    if (destroyed || activeTabId === null) {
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

      if (destroyed) {
        return;
      }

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
      if (!destroyed) {
        render();
      }
    }
  }

  async function handleDownload(item: MediaItem): Promise<void> {
    if (destroyed || activeTabId === null || startingItemIds.has(item.id)) {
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

      if (destroyed) {
        return;
      }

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
      if (!destroyed) {
        render();
      }
    }
  }

  function getPreviewUrl(item: MediaItem): string {
    if (item.kind === 'hls') {
      const inspection = inspectionsByItemId.get(item.id);
      const selectedId = selectedVariantByItemId.get(item.id);
      if (inspection && selectedId) {
        const selected = inspection.variants.find(
          (variant) => variant.id === selectedId && variant.supported,
        );
        if (selected?.url) {
          return selected.url;
        }
      }
    }
    if (item.kind === 'youtube') {
      const variant = getSelectedVariant(item);
      if (variant?.supported && variant.url && !variant.audioUrl) {
        return variant.url;
      }
    }
    return item.url;
  }

  async function handleStartPreview(item: MediaItem): Promise<void> {
    if (
      destroyed ||
      activeTabId === null ||
      startingPreviewItemId === item.id ||
      !isPreviewableItem(item)
    ) {
      return;
    }

    const previewKind = item.kind === 'hls' ? 'hls' : 'direct';
    const requestSeq = ++previewRequestSeq;

    await closeActivePreview({ skipRender: true });
    if (destroyed || requestSeq !== previewRequestSeq) {
      return;
    }

    startingPreviewItemId = item.id;
    inlineErrorsByItemId.delete(item.id);
    render();

    const previewUrl = getPreviewUrl(item);
    let previewId: string | undefined;

    try {
      const response = (await chromeApi.runtime.sendMessage({
        type: 'START_PREVIEW',
        target: 'background',
        tabId: activeTabId,
        itemId: item.id,
        extraUrls: [previewUrl],
      } satisfies RuntimeMessage)) as
        | { ok?: boolean; previewId?: string; ruleIds?: number[]; error?: string }
        | undefined;

      previewId =
        typeof response?.previewId === 'string' ? response.previewId : undefined;

      if (response?.ok === false) {
        if (previewId) {
          void sendStopPreview(previewId);
        }
        if (destroyed || requestSeq !== previewRequestSeq) {
          return;
        }
        inlineErrorsByItemId.set(
          item.id,
          response.error ?? 'Failed to start preview.',
        );
        return;
      }

      if (
        destroyed ||
        requestSeq !== previewRequestSeq ||
        !itemById.has(item.id)
      ) {
        if (previewId) {
          void sendStopPreview(previewId);
        }
        return;
      }

      const cardNodes = cardsByItemId.get(item.id);
      if (!cardNodes) {
        if (previewId) {
          void sendStopPreview(previewId);
        }
        return;
      }

      const panelEl = document.createElement('div');
      panelEl.className = 'preview-panel';
      cardNodes.card.insertBefore(panelEl, cardNodes.detailsEl);

      let mountFailed = false;
      let mounted = false;
      const activePreviewId = previewId;

      const player = mountVideoPreview({
        container: panelEl,
        url: previewUrl,
        kind: previewKind,
        HlsImpl: deps.HlsImpl,
        ensureUrls: async (urls) => {
          if (!activePreviewId || destroyed) {
            return;
          }
          await chromeApi.runtime
            .sendMessage({
              type: 'ENSURE_PREVIEW_HEADER_RULES',
              target: 'background',
              previewId: activePreviewId,
              urls,
            } satisfies RuntimeMessage)
            .catch(() => undefined);
        },
        onError: (message) => {
          if (destroyed || requestSeq !== previewRequestSeq) {
            return;
          }
          inlineErrorsByItemId.set(item.id, message);
          if (!mounted) {
            mountFailed = true;
            return;
          }
          void closeActivePreview();
        },
      });
      mounted = true;

      if (mountFailed || destroyed || requestSeq !== previewRequestSeq) {
        player.destroy();
        panelEl.remove();
        if (activePreviewId) {
          void sendStopPreview(activePreviewId);
        }
        return;
      }

      activePreview = {
        itemId: item.id,
        previewId: activePreviewId,
        panelEl,
        player,
      };
    } catch (error) {
      if (previewId) {
        void sendStopPreview(previewId);
      }
      if (destroyed || requestSeq !== previewRequestSeq) {
        return;
      }
      inlineErrorsByItemId.set(
        item.id,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (startingPreviewItemId === item.id) {
        startingPreviewItemId = null;
      }
      if (!destroyed) {
        render();
      }
    }
  }

  async function handleFocusVideo(item: MediaItem): Promise<void> {
    if (destroyed || activeTabId === null) {
      return;
    }
    const clearedError = inlineErrorsByItemId.delete(item.id);
    try {
      const response = (await chromeApi.runtime.sendMessage({
        type: 'FOCUS_PAGE_VIDEO',
        target: 'background',
        tabId: activeTabId,
        url: item.url,
      } satisfies RuntimeMessage)) as
        | { ok?: boolean; focused?: boolean; error?: string }
        | undefined;

      if (destroyed) {
        return;
      }

      if (response?.ok === false) {
        inlineErrorsByItemId.set(
          item.id,
          response.error ?? 'Could not focus video on the page.',
        );
        render();
      } else if (response?.focused === false) {
        inlineErrorsByItemId.set(
          item.id,
          'No matching video element found on the page.',
        );
        render();
      } else if (clearedError) {
        render();
      }
    } catch (error) {
      inlineErrorsByItemId.set(
        item.id,
        error instanceof Error ? error.message : String(error),
      );
      if (!destroyed) {
        render();
      }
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
    if (!destroyed) {
      render();
    }
  }

  async function handleCopyUrl(item: MediaItem): Promise<void> {
    try {
      await navigator.clipboard?.writeText(item.url);
      copiedItemId = item.id;
      if (!destroyed) {
        render();
      }
    } catch {
      // Clipboard write may fail if unavailable.
    }
  }

  clearBtn.addEventListener('click', () => {
    if (activeTabId === null) {
      return;
    }
    clearHoverPreviewTimer();
    hoveredThumbItemId = null;
    hoverSuppressedItemId = null;
    previewRequestSeq += 1;
    void closeActivePreview({ skipRender: true });
    void chromeApi.runtime
      .sendMessage({
        type: 'CLEAR_TAB_STATE',
        target: 'background',
        tabId: activeTabId,
      } satisfies RuntimeMessage)
      .then(() => {
        if (destroyed) {
          return;
        }
        items = [];
        tabPreview = undefined;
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
      destroyed = true;
      clearHoverPreviewTimer();
      hoveredThumbItemId = null;
      hoverSuppressedItemId = null;
      previewRequestSeq += 1;
      if (activePreview) {
        activePreview.player.destroy();
        activePreview.panelEl.remove();
        activePreview = null;
      }
      chromeApi.runtime.onMessage.removeListener?.(onRuntimeMessage);
      previewPort?.disconnect?.();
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
