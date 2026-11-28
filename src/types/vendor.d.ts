declare module 'mpd-parser' {
  export interface ParsedManifest {
    allowCache?: boolean;
    duration?: number;
    endList?: boolean;
    mediaGroups?: Record<string, unknown>;
    playlists?: Array<{
      attributes?: Record<string, unknown>;
      resolvedUri?: string;
      segments?: Array<Record<string, unknown>>;
      timeline?: number;
      uri?: string;
    }>;
    segments?: Array<Record<string, unknown>>;
    [key: string]: unknown;
  }

  export function parse(
    manifestString: string,
    options?: { manifestUri?: string; [key: string]: unknown }
  ): ParsedManifest;
}

declare module 'mux.js' {
  export namespace mp4 {
    export interface TransmuxerDataEvent {
      type: 'video' | 'audio' | 'combined';
      initSegment: Uint8Array;
      data: Uint8Array;
      [key: string]: unknown;
    }

    export class Transmuxer {
      constructor(options?: Record<string, unknown>);
      on(event: 'data', listener: (event: TransmuxerDataEvent) => void): void;
      on(event: string, listener: (...args: unknown[]) => void): void;
      off(event: string, listener: (...args: unknown[]) => void): void;
      push(data: Uint8Array): void;
      flush(): void;
      dispose(): void;
    }
  }
}

declare module 'hls.js/light' {
  import Hls from 'hls.js';
  export * from 'hls.js';
  export default Hls;
}
