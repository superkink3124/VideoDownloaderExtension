import { describe, expect, it } from 'vitest';
import {
  parseYouTubePlayerResponse,
  type RawYouTubePlayerResponse,
} from '../src/shared/youtubeFormats';

describe('shared/youtubeFormats', () => {
  it('returns null for invalid or missing playerResponse payloads', () => {
    expect(parseYouTubePlayerResponse(null)).toBeNull();
    expect(parseYouTubePlayerResponse(undefined)).toBeNull();
    expect(parseYouTubePlayerResponse('not-an-object')).toBeNull();
    expect(parseYouTubePlayerResponse({})).toBeNull();
    expect(parseYouTubePlayerResponse({ videoDetails: { videoId: '   ' } })).toBeNull();
  });

  it('extracts video metadata, highest-resolution safe thumbnail, muxed formats, paired adaptive MP4+M4A, and audio-only M4A preferring avc1 over av01/vp09', () => {
    const raw: RawYouTubePlayerResponse = {
      videoDetails: {
        videoId: 'abc123XYZ00',
        title: '  Demo YouTube Video  ',
        lengthSeconds: '283',
        thumbnail: {
          thumbnails: [
            { url: 'javascript:alert(1)', width: 9999, height: 9999 },
            { url: 'https://i.ytimg.com/vi/abc123XYZ00/mqdefault.jpg', width: 320, height: 180 },
            { url: 'https://i.ytimg.com/vi/abc123XYZ00/maxresdefault.jpg', width: 1280, height: 720 },
          ],
        },
      },
      streamingData: {
        formats: [
          {
            itag: 18,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
            mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
            bitrate: 500_000,
            width: 640,
            height: 360,
            qualityLabel: '360p',
          },
          {
            itag: 22,
            signatureCipher: 's=encrypted&sp=sig&url=https%3A%2F%2Fexample.com',
            mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"',
            width: 1280,
            height: 720,
            qualityLabel: '720p',
          },
        ],
        adaptiveFormats: [
          {
            itag: 399,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=399',
            mimeType: 'video/mp4; codecs="av01.0.08M.08"',
            bitrate: 2_800_000,
            width: 1920,
            height: 1080,
            qualityLabel: '1080p',
          },
          {
            itag: 137,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
            mimeType: 'video/mp4; codecs="avc1.640028"',
            bitrate: 2_200_000,
            width: 1920,
            height: 1080,
            qualityLabel: '1080p',
          },
          {
            itag: 298,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=298',
            mimeType: 'video/mp4; codecs="vp09.00.41.08"',
            bitrate: 2_500_000,
            width: 1920,
            height: 1080,
            qualityLabel: '1080p60',
          },
          {
            itag: 136,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=136',
            mimeType: 'video/mp4; codecs="avc1.4d401f"',
            bitrate: 1_200_000,
            width: 1280,
            height: 720,
            qualityLabel: '720p',
          },
          {
            itag: 248,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=248',
            mimeType: 'video/webm; codecs="vp9"',
            bitrate: 1_900_000,
            width: 1920,
            height: 1080,
            qualityLabel: '1080p',
          },
          {
            itag: 139,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=139',
            mimeType: 'audio/mp4; codecs="mp4a.40.5"',
            bitrate: 48_000,
          },
          {
            itag: 140,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128_000,
          },
        ],
      },
    };

    const parsed = parseYouTubePlayerResponse(raw);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      videoId: 'abc123XYZ00',
      title: 'Demo YouTube Video',
      durationSeconds: 283,
      thumbnailUrl: 'https://i.ytimg.com/vi/abc123XYZ00/maxresdefault.jpg',
      cipheredOnly: false,
    });

    // Order: 1080p avc1 first (despite lower bitrate than av01/vp09), then vp09, then av01, then 720p, then 360p muxed, then audio M4A
    const variants = parsed!.variants;
    expect(variants.map((v) => v.id)).toEqual([
      'yt-adaptive-137',
      'yt-adaptive-298',
      'yt-adaptive-399',
      'yt-adaptive-136',
      'yt-muxed-18',
      'yt-audio-140',
    ]);

    // Adaptive video paired with best audio (itag 140 @ 128 kbps)
    expect(variants[0]).toMatchObject({
      height: 1080,
      width: 1920,
      container: 'fmp4',
      url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
      audioUrl: 'https://rr1.googlevideo.com/videoplayback?itag=140',
      hasAudio: true,
      supported: true,
    });
    expect(variants[0].codecs).toContain('avc1');

    // Muxed 360p has no audioUrl and is direct
    expect(variants[4]).toMatchObject({
      height: 360,
      container: 'fmp4',
      url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
      hasAudio: true,
      supported: true,
    });
    expect(variants[4].audioUrl).toBeUndefined();

    // Audio-only M4A option
    expect(variants[5]).toMatchObject({
      container: 'fmp4',
      url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
      hasAudio: true,
      supported: true,
    });
    expect(variants[5].label).toContain('M4A');
  });

  it('falls back to i.ytimg.com/vi/<id>/hqdefault.jpg when thumbnails are missing or invalid, and marks adaptive video without mp4a audio as hasAudio: false', () => {
    const parsed = parseYouTubePlayerResponse({
      videoDetails: {
        videoId: 'vid987',
        title: 'Video Only Adaptive',
        lengthSeconds: '0',
        thumbnail: {
          thumbnails: [{ url: 'data:text/html,<script>1</script>', width: 1280, height: 720 }],
        },
      },
      streamingData: {
        adaptiveFormats: [
          {
            itag: 137,
            url: 'https://rr2.googlevideo.com/videoplayback?itag=137',
            mimeType: 'video/mp4; codecs="avc1.640028"',
            bitrate: 2_000_000,
            width: 1920,
            height: 1080,
            qualityLabel: '1080p',
          },
        ],
      },
    });

    expect(parsed).toEqual({
      videoId: 'vid987',
      title: 'Video Only Adaptive',
      thumbnailUrl: 'https://i.ytimg.com/vi/vid987/hqdefault.jpg',
      cipheredOnly: false,
      variants: [
        {
          id: 'yt-adaptive-137',
          label: '1080p MP4',
          width: 1920,
          height: 1080,
          bandwidth: 2_000_000,
          codecs: 'avc1.640028',
          container: 'fmp4',
          url: 'https://rr2.googlevideo.com/videoplayback?itag=137',
          hasAudio: false,
          supported: true,
        },
      ],
    });
  });

  it('sets cipheredOnly = true when formats exist in streamingData but none expose a direct url', () => {
    const parsed = parseYouTubePlayerResponse({
      videoDetails: {
        videoId: 'ciphered01',
        title: 'Ciphered Video',
        lengthSeconds: 120,
      },
      streamingData: {
        formats: [
          {
            itag: 18,
            signatureCipher: 's=XYZ&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2F18',
            mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
            height: 360,
          },
        ],
        adaptiveFormats: [
          {
            itag: 137,
            cipher: 's=ABC&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2F137',
            mimeType: 'video/mp4; codecs="avc1.640028"',
            height: 1080,
          },
        ],
      },
    });

    expect(parsed).toEqual({
      videoId: 'ciphered01',
      title: 'Ciphered Video',
      durationSeconds: 120,
      thumbnailUrl: 'https://i.ytimg.com/vi/ciphered01/hqdefault.jpg',
      variants: [],
      cipheredOnly: true,
    });
  });
});
