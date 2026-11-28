import { describe, expect, it } from 'vitest';
import {
  inspectHlsManifest,
  parseHlsMediaPlaylist,
} from '../src/lib/hlsParser';
import { buildSequenceIv, parseHexIv } from '../src/lib/aes128';

const BASE_URL = 'https://cdn.example.com/videos/stream/master.m3u8';

describe('hlsParser', () => {
  describe('inspectHlsManifest - master playlists', () => {
    it('parses and sorts variants highest height/bandwidth first with resolved URLs and paired audio', () => {
      const master = [
        '#EXTM3U',
        '#EXT-X-VERSION:4',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac-hi",NAME="Spanish",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE="es",URI="audio/es/prog.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac-hi",NAME="English",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="audio/en/prog.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac-lo",NAME="English Low",DEFAULT=YES,URI="audio/en-lo/prog.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aac-lo"',
        '360p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac-hi"',
        '1080p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac-hi"',
        'https://other.cdn.example.com/720p/index.m3u8',
      ].join('\n');

      const result = inspectHlsManifest(master, BASE_URL);

      expect(result.isLive).toBe(false);
      expect(result.isDrm).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.variants).toHaveLength(3);

      expect(result.variants[0]).toMatchObject({
        height: 1080,
        width: 1920,
        bandwidth: 4500000,
        codecs: 'avc1.640028,mp4a.40.2',
        url: 'https://cdn.example.com/videos/stream/1080p/index.m3u8',
        audioUrl: 'https://cdn.example.com/videos/stream/audio/en/prog.m3u8',
        supported: true,
      });

      expect(result.variants[1]).toMatchObject({
        height: 720,
        width: 1280,
        bandwidth: 2400000,
        url: 'https://other.cdn.example.com/720p/index.m3u8',
        audioUrl: 'https://cdn.example.com/videos/stream/audio/en/prog.m3u8',
        supported: true,
      });

      expect(result.variants[2]).toMatchObject({
        height: 360,
        width: 640,
        bandwidth: 800000,
        url: 'https://cdn.example.com/videos/stream/360p/index.m3u8',
        audioUrl: 'https://cdn.example.com/videos/stream/audio/en-lo/prog.m3u8',
        supported: true,
      });
    });

    it('falls back to default audio group when STREAM-INF omits AUDIO attribute', () => {
      const master = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
        'video.m3u8',
      ].join('\n');

      const result = inspectHlsManifest(master, BASE_URL);
      expect(result.variants).toHaveLength(1);
      expect(result.variants[0].audioUrl).toBe(
        'https://cdn.example.com/videos/stream/audio.m3u8',
      );
    });

    it('breaks height ties by bandwidth descending', () => {
      const master = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
        '720p-low.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
        '720p-high.m3u8',
      ].join('\n');

      const result = inspectHlsManifest(master, BASE_URL);
      expect(result.variants.map((v) => v.bandwidth)).toEqual([3000000, 1500000]);
    });

    it('rejects master playlists with DRM #EXT-X-SESSION-KEY', () => {
      const master = [
        '#EXTM3U',
        '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key.example.com/123",KEYFORMAT="com.apple.streamingkeydelivery"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
        '720p.m3u8',
      ].join('\n');

      const result = inspectHlsManifest(master, BASE_URL);
      expect(result.isDrm).toBe(true);
      expect(result.variants).toEqual([]);
      expect(result.error).toMatch(/DRM/i);
    });
  });

  describe('single media playlist inspection & parsing', () => {
    const mediaUrl = 'https://cdn.example.com/videos/stream/720p/prog.m3u8';

    it('inspectHlsManifest returns 1 supported default variant for VOD TS media playlist', () => {
      const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:6.0,',
        'seg0.ts',
        '#EXTINF:5.5,',
        'seg1.ts',
        '#EXT-X-ENDLIST',
      ].join('\n');

      const inspected = inspectHlsManifest(playlist, mediaUrl);
      expect(inspected.isLive).toBe(false);
      expect(inspected.isDrm).toBe(false);
      expect(inspected.error).toBeUndefined();
      expect(inspected.variants).toHaveLength(1);
      expect(inspected.variants[0]).toMatchObject({
        container: 'ts',
        url: mediaUrl,
        supported: true,
      });

      const parsed = parseHlsMediaPlaylist(playlist, mediaUrl);
      expect(parsed.isLive).toBe(false);
      expect(parsed.isDrm).toBe(false);
      expect(parsed.container).toBe('ts');
      expect(parsed.segments).toEqual([
        {
          url: 'https://cdn.example.com/videos/stream/720p/seg0.ts',
          duration: 6.0,
        },
        {
          url: 'https://cdn.example.com/videos/stream/720p/seg1.ts',
          duration: 5.5,
        },
      ]);
    });

    it('detects fMP4 container and resolves EXT-X-MAP initUrl', () => {
      const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:4',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:4.0,',
        'seg1.m4s',
        '#EXTINF:4.0,',
        'seg2.m4s',
        '#EXT-X-ENDLIST',
      ].join('\n');

      const inspected = inspectHlsManifest(playlist, mediaUrl);
      expect(inspected.variants[0].container).toBe('fmp4');

      const parsed = parseHlsMediaPlaylist(playlist, mediaUrl);
      expect(parsed.container).toBe('fmp4');
      expect(parsed.segments).toEqual([
        {
          url: 'https://cdn.example.com/videos/stream/720p/seg1.m4s',
          initUrl: 'https://cdn.example.com/videos/stream/720p/init.mp4',
          duration: 4.0,
        },
        {
          url: 'https://cdn.example.com/videos/stream/720p/seg2.m4s',
          initUrl: 'https://cdn.example.com/videos/stream/720p/init.mp4',
          duration: 4.0,
        },
      ]);
    });

    it('parses AES-128 keys with explicit IV, implicit sequence IV, and METHOD=NONE', () => {
      const explicitIvHex = '0x0102030405060708090a0b0c0d0e0f10';
      const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MEDIA-SEQUENCE:10',
        `#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.bin",IV=${explicitIvHex}`,
        '#EXTINF:6.0,',
        'seg10.ts',
        '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/k2.bin"',
        '#EXTINF:6.0,',
        'seg11.ts',
        '#EXTINF:6.0,',
        'seg12.ts',
        '#EXT-X-KEY:METHOD=NONE',
        '#EXTINF:6.0,',
        'seg13.ts',
        '#EXT-X-ENDLIST',
      ].join('\n');

      const parsed = parseHlsMediaPlaylist(playlist, mediaUrl);
      expect(parsed.isDrm).toBe(false);
      expect(parsed.segments).toHaveLength(4);

      expect(parsed.segments[0].key).toEqual({
        method: 'AES-128',
        uri: 'https://cdn.example.com/videos/stream/keys/k1.bin',
        iv: parseHexIv(explicitIvHex),
      });

      expect(parsed.segments[1].key).toEqual({
        method: 'AES-128',
        uri: 'https://keys.example.com/k2.bin',
        iv: buildSequenceIv(11),
      });

      expect(parsed.segments[2].key).toEqual({
        method: 'AES-128',
        uri: 'https://keys.example.com/k2.bin',
        iv: buildSequenceIv(12),
      });

      expect(parsed.segments[3].key).toBeUndefined();
    });

    it('rejects live media playlists missing #EXT-X-ENDLIST', () => {
      const livePlaylist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MEDIA-SEQUENCE:100',
        '#EXTINF:6.0,',
        'seg100.ts',
        '#EXTINF:6.0,',
        'seg101.ts',
      ].join('\n');

      const inspected = inspectHlsManifest(livePlaylist, mediaUrl);
      expect(inspected.isLive).toBe(true);
      expect(inspected.variants).toEqual([]);
      expect(inspected.error).toMatch(/live/i);

      const parsed = parseHlsMediaPlaylist(livePlaylist, mediaUrl);
      expect(parsed.isLive).toBe(true);
    });

    it('rejects SAMPLE-AES and SAMPLE-AES-CTR DRM media playlists', () => {
      const sampleAes = [
        '#EXTM3U',
        '#EXT-X-VERSION:5',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay.example.com/key"',
        '#EXTINF:6.0,',
        'seg0.ts',
        '#EXT-X-ENDLIST',
      ].join('\n');

      const inspected1 = inspectHlsManifest(sampleAes, mediaUrl);
      expect(inspected1.isDrm).toBe(true);
      expect(inspected1.variants).toEqual([]);
      expect(inspected1.error).toMatch(/DRM/i);

      const parsed1 = parseHlsMediaPlaylist(sampleAes, mediaUrl);
      expect(parsed1.isDrm).toBe(true);
      expect(parsed1.drmMethod).toBe('SAMPLE-AES');

      const sampleAesCtr = [
        '#EXTM3U',
        '#EXT-X-VERSION:5',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYID=0x1234567890abcdef1234567890abcdef',
        '#EXTINF:6.0,',
        'seg0.m4s',
        '#EXT-X-ENDLIST',
      ].join('\n');

      const inspected2 = inspectHlsManifest(sampleAesCtr, mediaUrl);
      expect(inspected2.isDrm).toBe(true);
      expect(inspected2.variants).toEqual([]);
      expect(inspected2.error).toMatch(/DRM/i);

      const parsed2 = parseHlsMediaPlaylist(sampleAesCtr, mediaUrl);
      expect(parsed2.isDrm).toBe(true);
      expect(parsed2.drmMethod).toMatch(/SAMPLE-AES-CTR|Widevine/i);
    });
  });
});
