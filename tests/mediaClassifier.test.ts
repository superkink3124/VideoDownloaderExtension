import { describe, expect, it } from 'vitest';
import {
  classifyMediaCandidate,
  normalizeMediaUrl,
  parseContentRangeTotal,
} from '../src/shared/mediaClassifier';

describe('parseContentRangeTotal', () => {
  it('extracts total byte length from valid Content-Range headers', () => {
    expect(parseContentRangeTotal('bytes 0-1023/20480')).toBe(20480);
    expect(parseContentRangeTotal('Bytes 100-199/5000000')).toBe(5000000);
    expect(parseContentRangeTotal('bytes */12345')).toBe(12345);
  });

  it('returns undefined for unknown total (*) or invalid headers', () => {
    expect(parseContentRangeTotal('bytes 0-1/*')).toBeUndefined();
    expect(parseContentRangeTotal('bytes */*')).toBeUndefined();
    expect(parseContentRangeTotal(undefined)).toBeUndefined();
    expect(parseContentRangeTotal('')).toBeUndefined();
    expect(parseContentRangeTotal('invalid')).toBeUndefined();
  });
});

describe('normalizeMediaUrl', () => {
  it('strips hash fragments while preserving query parameters', () => {
    expect(normalizeMediaUrl('https://cdn.example.com/video.mp4?token=abc&hd=1#t=10')).toBe(
      'https://cdn.example.com/video.mp4?token=abc&hd=1',
    );
    expect(normalizeMediaUrl('https://cdn.example.com/master.m3u8#frag')).toBe(
      'https://cdn.example.com/master.m3u8',
    );
    expect(normalizeMediaUrl('https://cdn.example.com/audio.mp3?x=1')).toBe(
      'https://cdn.example.com/audio.mp3?x=1',
    );
  });
});

describe('classifyMediaCandidate', () => {
  it('classifies HLS manifests by extension or MIME type (case-insensitive, with params)', () => {
    expect(classifyMediaCandidate({ url: 'https://cdn.example.com/live/master.m3u8?auth=1' })).toEqual(
      {
        kind: 'hls',
        extension: 'm3u8',
        mimeType: undefined,
        totalSizeBytes: undefined,
      },
    );

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/stream/playlist',
        contentType: 'Application/VND.Apple.MPEGURL; charset=utf-8',
        contentLength: 512,
      }),
    ).toEqual({
      kind: 'hls',
      extension: 'm3u8',
      mimeType: 'application/vnd.apple.mpegurl',
      totalSizeBytes: undefined,
    });

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/stream',
        contentType: 'application/x-mpegURL',
      }),
    ).toEqual({
      kind: 'hls',
      extension: 'm3u8',
      mimeType: 'application/x-mpegurl',
      totalSizeBytes: undefined,
    });
  });

  it('classifies DASH manifests by extension or MIME type', () => {
    expect(classifyMediaCandidate({ url: 'https://cdn.example.com/manifest.mpd' })).toEqual({
      kind: 'dash',
      extension: 'mpd',
      mimeType: undefined,
      totalSizeBytes: undefined,
    });

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/dash-entry',
        contentType: 'application/dash+xml; charset=utf-8',
        contentLength: 1024,
      }),
    ).toEqual({
      kind: 'dash',
      extension: 'mpd',
      mimeType: 'application/dash+xml',
      totalSizeBytes: undefined,
    });
  });

  it('classifies direct video and audio files by extension or MIME type', () => {
    for (const ext of ['mp4', 'webm', 'mov', 'm4v', 'mkv']) {
      expect(
        classifyMediaCandidate({
          url: `https://cdn.example.com/media/file.${ext}?q=1`,
          contentLength: 20480,
        }),
      ).toEqual({
        kind: 'direct',
        extension: ext,
        mimeType: undefined,
        totalSizeBytes: 20480,
      });
    }

    for (const ext of ['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac']) {
      expect(
        classifyMediaCandidate({
          url: `https://cdn.example.com/audio/track.${ext}`,
          contentLength: 2048,
        }),
      ).toEqual({
        kind: 'direct',
        extension: ext,
        mimeType: undefined,
        totalSizeBytes: 2048,
      });
    }

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/playback?id=99',
        contentType: 'video/mp4; codecs="avc1.42E01E"',
        contentLength: 500000,
      }),
    ).toEqual({
      kind: 'direct',
      extension: 'mp4',
      mimeType: 'video/mp4',
      totalSizeBytes: 500000,
    });

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/audio-stream?id=7',
        contentType: 'audio/mpeg',
        contentLength: 1500,
      }),
    ).toEqual({
      kind: 'direct',
      extension: 'mp3',
      mimeType: 'audio/mpeg',
      totalSizeBytes: 1500,
    });
  });

  it('rejects segment chunks, non-http(s) URLs, and non-media MIME types', () => {
    expect(classifyMediaCandidate({ url: 'https://cdn.example.com/seg-1.ts' })).toBeNull();
    expect(classifyMediaCandidate({ url: 'https://cdn.example.com/seg-1.m4s' })).toBeNull();
    expect(classifyMediaCandidate({ url: 'https://cdn.example.com/seg-1.cmf' })).toBeNull();
    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/chunk',
        contentType: 'video/mp2t',
        contentLength: 500000,
      }),
    ).toBeNull();

    expect(classifyMediaCandidate({ url: 'blob:https://example.com/1234' })).toBeNull();
    expect(classifyMediaCandidate({ url: 'data:video/mp4;base64,AAAA' })).toBeNull();
    expect(classifyMediaCandidate({ url: 'chrome-extension://abcdef/video.mp4' })).toBeNull();

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/video.mp4',
        contentType: 'text/html; charset=utf-8',
        contentLength: 50000,
      }),
    ).toBeNull();
    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/api',
        contentType: 'application/json',
        contentLength: 50000,
      }),
    ).toBeNull();
    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/thumb.mp4',
        contentType: 'image/webp',
        contentLength: 50000,
      }),
    ).toBeNull();
  });

  it('filters direct video files < 10240 bytes unless 206 partial content has valid total or unknown *', () => {
    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/probe.mp4',
        contentType: 'video/mp4',
        contentLength: 10239,
        statusCode: 200,
      }),
    ).toBeNull();

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/probe.mp4',
        contentType: 'video/mp4',
        contentLength: 2,
        contentRange: 'bytes 0-1/5000',
        statusCode: 206,
      }),
    ).toBeNull();

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/video.mp4',
        contentType: 'video/mp4',
        contentLength: 2,
        contentRange: 'bytes 0-1/1048576',
        statusCode: 206,
      }),
    ).toEqual({
      kind: 'direct',
      extension: 'mp4',
      mimeType: 'video/mp4',
      totalSizeBytes: 1048576,
    });

    expect(
      classifyMediaCandidate({
        url: 'https://cdn.example.com/video.mp4',
        contentType: 'video/mp4',
        contentLength: 2,
        contentRange: 'bytes 0-1/*',
        statusCode: 206,
      }),
    ).toEqual({
      kind: 'direct',
      extension: 'mp4',
      mimeType: 'video/mp4',
      totalSizeBytes: undefined,
    });
  });
});
