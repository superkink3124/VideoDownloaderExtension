export type MediaKind = 'direct' | 'hls' | 'dash' | 'youtube';

export interface VideoPreviewMedia {
  thumbnailDataUrl?: string;
  posterUrl?: string;
  durationSeconds?: number;
}

export interface PageMediaEntry {
  url: string;
  thumbnailDataUrl?: string;
  posterUrl?: string;
  durationSeconds?: number;
}

export interface MediaItem {
  id: string;
  tabId: number;
  url: string;
  kind: MediaKind;
  mimeType?: string;
  extension?: string;
  sizeBytes?: number;
  durationSeconds?: number;
  title?: string;
  referer?: string;
  origin?: string;
  detectedAt: number;
  source: 'network' | 'dom';
  thumbnailDataUrl?: string;
  posterUrl?: string;
  youtubeVariants?: StreamVariant[];
  cipheredOnly?: boolean;
}

export interface StreamVariant {
  id: string;
  label: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  codecs?: string;
  container: 'ts' | 'fmp4' | 'webm' | 'unknown';
  url: string;
  audioUrl?: string;
  hasAudio?: boolean;
  supported: boolean;
  unsupportedReason?: string;
}

export interface ManifestInspectionResult {
  isLive: boolean;
  isDrm: boolean;
  durationSeconds?: number;
  hasAudio?: boolean;
  variants: StreamVariant[];
  error?: string;
}

export type DownloadJobStatus =
  | 'queued'
  | 'downloading'
  | 'remuxing'
  | 'saving'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface DownloadProgress {
  jobId: string;
  itemId: string;
  tabId: number;
  status: DownloadJobStatus;
  percent: number;
  detail?: string;
  error?: string;
}

export interface ActiveDownloadJob {
  jobId: string;
  itemId: string;
  tabId: number;
  filename: string;
  downloadId?: number;
  ruleIds: number[];
  status: DownloadJobStatus;
  percent: number;
  detail?: string;
  error?: string;
}

export type MessageTarget = 'background' | 'offscreen' | 'popup' | 'content';

export type RuntimeMessage =
  | {
      type: 'PAGE_MEDIA_FOUND';
      target: 'background';
      urls: string[];
      entries?: PageMediaEntry[];
      pagePreview?: VideoPreviewMedia;
      title: string;
      youtubeData?: {
        videoId: string;
        title: string;
        durationSeconds?: number;
        thumbnailUrl?: string;
        variants: StreamVariant[];
        cipheredOnly: boolean;
      };
    }
  | {
      type: 'PAGE_PREVIEW_UPDATED';
      target: 'background';
      pagePreview: VideoPreviewMedia;
      entries?: PageMediaEntry[];
    }
  | {
      type: 'PAGE_TITLE_UPDATED';
      target: 'background';
      title: string;
    }
  | {
      type: 'GET_TAB_STATE';
      target: 'background';
      tabId: number;
    }
  | {
      type: 'CLEAR_TAB_STATE';
      target: 'background';
      tabId: number;
    }
  | {
      type: 'INSPECT_STREAM';
      target: 'background';
      tabId: number;
      itemId: string;
    }
  | {
      type: 'START_DOWNLOAD';
      target: 'background';
      tabId: number;
      itemId: string;
      variantId?: string;
    }
  | {
      type: 'CANCEL_DOWNLOAD';
      target: 'background';
      jobId: string;
    }
  | {
      type: 'START_PREVIEW';
      target: 'background';
      tabId: number;
      itemId: string;
      extraUrls?: string[];
    }
  | {
      type: 'ENSURE_PREVIEW_HEADER_RULES';
      target: 'background';
      previewId: string;
      urls: string[];
    }
  | {
      type: 'STOP_PREVIEW';
      target: 'background';
      previewId: string;
    }
  | {
      type: 'FOCUS_PAGE_VIDEO';
      target: 'background';
      tabId: number;
      url?: string;
    }
  | {
      type: 'CONTENT_FOCUS_VIDEO';
      target: 'content';
      url?: string;
    }
  | {
      type: 'DOWNLOAD_PROGRESS';
      target: 'popup';
      progress: DownloadProgress;
    }
  | {
      type: 'TAB_STATE_UPDATED';
      target: 'popup';
      tabId: number;
    }
  | {
      type: 'OFFSCREEN_INSPECT_STREAM';
      target: 'offscreen';
      url: string;
      kind: 'hls' | 'dash';
    }
  | {
      type: 'OFFSCREEN_START_DOWNLOAD';
      target: 'offscreen';
      jobId: string;
      itemId: string;
      tabId: number;
      url: string;
      kind: 'hls' | 'dash' | 'youtube';
      variantId?: string;
      variants?: StreamVariant[];
      title: string;
      referer?: string;
      origin?: string;
    }
  | {
      type: 'OFFSCREEN_CANCEL_DOWNLOAD';
      target: 'offscreen';
      jobId: string;
    }
  | {
      type: 'OFFSCREEN_REVOKE_BLOB';
      target: 'offscreen';
      jobId: string;
    }
  | {
      type: 'OFFSCREEN_ENSURE_HEADER_RULES';
      target: 'background';
      jobId: string;
      urls: string[];
    }
  | {
      type: 'OFFSCREEN_PROGRESS';
      target: 'background';
      progress: DownloadProgress;
    }
  | {
      type: 'OFFSCREEN_BLOB_READY';
      target: 'background';
      jobId: string;
      blobUrl: string;
      filename: string;
    }
  | {
      type: 'OFFSCREEN_JOB_ERROR';
      target: 'background';
      jobId: string;
      error: string;
    };
