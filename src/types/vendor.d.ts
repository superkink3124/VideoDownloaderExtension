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
    export class Transmuxer {
      constructor(options?: Record<string, unknown>);
      on(event: string, listener: (...args: unknown[]) => void): void;
      off(event: string, listener: (...args: unknown[]) => void): void;
      push(data: Uint8Array): void;
      flush(): void;
      dispose(): void;
    }
  }
}

declare module 'mp4box' {
  export interface MP4File {
    onReady?: (info: unknown) => void;
    onError?: (error: string) => void;
    appendBuffer(buffer: ArrayBuffer & { fileStart: number }): number;
    flush(): void;
    getInfo?(): unknown;
    [key: string]: unknown;
  }

  export function createFile(): MP4File;
}
