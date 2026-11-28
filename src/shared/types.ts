export type MediaKind = 'direct' | 'hls' | 'dash';

export interface MediaItem {
  id: string;
  tabId: number;
  url: string;
  kind: MediaKind;
  mimeType?: string;
  extension?: string;
  sizeBytes?: number;
  title?: string;
  referer?: string;
  origin?: string;
  detectedAt: number;
  source: 'network' | 'dom';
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
  supported: boolean;
  unsupportedReason?: string;
}

export interface ManifestInspectionResult {
  isLive: boolean;
  isDrm: boolean;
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

export type MessageTarget = 'background' | 'offscreen' | 'popup';

export type RuntimeMessage =
  | {
      type: 'PAGE_MEDIA_FOUND';
      target: 'background';
      urls: string[];
      title: string;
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
      kind: 'hls' | 'dash';
      variantId?: string;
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
