import { createFile, MP4BoxBuffer } from 'mp4box';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSequenceIv } from '../src/lib/aes128';
import {
  downloadAndAssembleStream,
  inspectStream,
} from '../src/lib/streamDownloader';
import { handleOffscreenMessage } from '../src/offscreen/index';
import type { DownloadProgress, RuntimeMessage } from '../src/shared/types';

// ---------------------------------------------------------------------------
// Test Helpers: MPEG-TS, fMP4, AES-128 encryption, and MP4Box validation
// ---------------------------------------------------------------------------

function concatArrays(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, item) => acc + item.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const item of arrays) {
    out.set(item, offset);
    offset += item.byteLength;
  }
  return out;
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i);
  }
  return out;
}

function u16(val: number): Uint8Array {
  return new Uint8Array([(val >>> 8) & 0xff, val & 0xff]);
}

function u32(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, false);
  return out;
}

function u64(val: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(val / 0x100000000) >>> 0, false);
  view.setUint32(4, val >>> 0, false);
  return out;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let payloadSize = 0;
  for (const part of parts) {
    payloadSize += part.byteLength;
  }
  const out = new Uint8Array(8 + payloadSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i);
  }
  let offset = 8;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: Uint8Array[]
): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeBox(type, vf, ...parts);
}

function parseWithMp4Box(bytes: Uint8Array) {
  const iso = createFile(true);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const mp4Buf = MP4BoxBuffer.fromArrayBuffer(ab, 0);
  iso.appendBuffer(mp4Buf, true);
  iso.flush();
  return iso;
}

function mpeg2Crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    crc ^= data[i] << 24;
    for (let b = 0; b < 8; b += 1) {
      if ((crc & 0x80000000) !== 0) {
        crc = ((crc << 1) ^ 0x04c11db7) >>> 0;
      } else {
        crc = (crc << 1) >>> 0;
      }
    }
  }
  return crc >>> 0;
}

function encodePts(pts: number): Uint8Array {
  const hi = Math.floor(pts / 0x40000000) & 0x07;
  return new Uint8Array([
    0x21 | (hi << 1),
    (pts >>> 22) & 0xff,
    (((pts >>> 15) & 0x7f) << 1) | 0x01,
    (pts >>> 7) & 0xff,
    ((pts & 0x7f) << 1) | 0x01,
  ]);
}

function buildPsiPacket(pid: number, section: Uint8Array, cc: number): Uint8Array {
  const pkt = new Uint8Array(188).fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pid >>> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10 | (cc & 0x0f);
  pkt[4] = 0x00;
  pkt.set(section, 5);
  return pkt;
}

function buildPatPacket(pmtPid: number, cc = 0): Uint8Array {
  const body = new Uint8Array([
    0x00,
    0xb0,
    0x0d,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0x00,
    0x01,
    0xe0 | ((pmtPid >>> 8) & 0x1f),
    pmtPid & 0xff,
  ]);
  const section = concatArrays(body, u32(mpeg2Crc32(body)));
  return buildPsiPacket(0x0000, section, cc);
}

function buildPmtPacket(
  pmtPid: number,
  streams: Array<{ streamType: number; pid: number }>,
  pcrPid: number,
  cc = 0,
): Uint8Array {
  const streamEntries = concatArrays(
    ...streams.map(
      (s) =>
        new Uint8Array([
          s.streamType,
          0xe0 | ((s.pid >>> 8) & 0x1f),
          s.pid & 0xff,
          0xf0,
          0x00,
        ]),
    ),
  );
  const sectionLength = 9 + streamEntries.byteLength + 4;
  const header = new Uint8Array([
    0x02,
    0xb0 | ((sectionLength >>> 8) & 0x0f),
    sectionLength & 0xff,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0xe0 | ((pcrPid >>> 8) & 0x1f),
    pcrPid & 0xff,
    0xf0,
    0x00,
  ]);
  const body = concatArrays(header, streamEntries);
  const section = concatArrays(body, u32(mpeg2Crc32(body)));
  return buildPsiPacket(pmtPid, section, cc);
}

function packetizePes(
  pid: number,
  streamId: number,
  pts: number,
  esPayload: Uint8Array,
  unboundedLength: boolean,
  ccStart = 0,
): { packets: Uint8Array[]; nextCc: number } {
  const pesHeaderLen = 5;
  const pesLengthField = unboundedLength ? 0 : 3 + pesHeaderLen + esPayload.byteLength;
  const pesHeader = new Uint8Array([
    0x00,
    0x00,
    0x01,
    streamId,
    (pesLengthField >>> 8) & 0xff,
    pesLengthField & 0xff,
    0x80,
    0x80,
    pesHeaderLen,
    ...encodePts(pts),
  ]);
  const pes = concatArrays(pesHeader, esPayload);
  const packets: Uint8Array[] = [];
  let offset = 0;
  let cc = ccStart;
  let first = true;

  while (offset < pes.byteLength) {
    const chunk = pes.subarray(offset, Math.min(offset + 184, pes.byteLength));
    const pkt = new Uint8Array(188);
    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >>> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    const pad = 184 - chunk.byteLength;
    if (pad === 0) {
      pkt[3] = 0x10 | (cc & 0x0f);
      pkt.set(chunk, 4);
    } else {
      pkt[3] = 0x30 | (cc & 0x0f);
      pkt[4] = pad - 1;
      if (pad >= 2) {
        pkt[5] = 0x00;
        pkt.fill(0xff, 6, 4 + pad);
      }
      pkt.set(chunk, 4 + pad);
    }
    packets.push(pkt);
    offset += chunk.byteLength;
    cc = (cc + 1) & 0x0f;
    first = false;
  }

  return { packets, nextCc: cc };
}

function buildAdtsFrame(payloadBytes: Uint8Array): Uint8Array {
  const frameLen = 7 + payloadBytes.byteLength;
  const header = new Uint8Array([
    0xff,
    0xf1,
    0x50,
    0x80 | ((frameLen >>> 11) & 0x03),
    (frameLen >>> 3) & 0xff,
    ((frameLen & 0x07) << 5) | 0x1f,
    0xfc,
  ]);
  return concatArrays(header, payloadBytes);
}

const TEST_SPS_NAL = new Uint8Array([0x67, 0x42, 0xc0, 0x1e, 0xf4, 0x21, 0x22]);
const TEST_PPS_NAL = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
const TEST_AUD_NAL = new Uint8Array([0x09, 0xf0]);
const TEST_IDR_NAL = new Uint8Array([0x65, 0x88, 0x84, 0x21, 0xa0, 0x01, 0x02, 0x03]);
const TEST_SLICE_NAL = new Uint8Array([0x41, 0x9a, 0x24, 0x68, 0x90, 0x04, 0x05]);

function annexBFrame(nals: Uint8Array[]): Uint8Array {
  const startCode = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
  return concatArrays(...nals.flatMap((nal) => [startCode, nal]));
}

function buildValidTsSegment(options: {
  startPts: number;
  includeVideo?: boolean;
  includeAudio?: boolean;
}): Uint8Array {
  const includeVideo = options.includeVideo ?? true;
  const includeAudio = options.includeAudio ?? true;
  const pmtPid = 0x1000;
  const videoPid = 0x0100;
  const audioPid = 0x0101;

  const streams: Array<{ streamType: number; pid: number }> = [];
  if (includeVideo) {
    streams.push({ streamType: 0x1b, pid: videoPid });
  }
  if (includeAudio) {
    streams.push({ streamType: 0x0f, pid: audioPid });
  }

  const packets: Uint8Array[] = [
    buildPatPacket(pmtPid, 0),
    buildPmtPacket(pmtPid, streams, includeVideo ? videoPid : audioPid, 0),
  ];

  if (includeVideo) {
    const frame0 = annexBFrame([TEST_AUD_NAL, TEST_SPS_NAL, TEST_PPS_NAL, TEST_IDR_NAL]);
    const frame1 = annexBFrame([TEST_AUD_NAL, TEST_SLICE_NAL]);
    const v0 = packetizePes(videoPid, 0xe0, options.startPts, frame0, true, 0);
    const v1 = packetizePes(videoPid, 0xe0, options.startPts + 3000, frame1, true, v0.nextCc);
    packets.push(...v0.packets, ...v1.packets);
  }

  if (includeAudio) {
    const adts0 = buildAdtsFrame(new Uint8Array(9).fill(0x21));
    const adts1 = buildAdtsFrame(new Uint8Array(9).fill(0x22));
    const a0 = packetizePes(
      audioPid,
      0xc0,
      options.startPts,
      concatArrays(adts0, adts1),
      false,
      0,
    );
    packets.push(...a0.packets);
  }

  return concatArrays(...packets);
}

function makeAvcSampleEntry(width: number, height: number): Uint8Array {
  const avcC = makeBox(
    'avcC',
    new Uint8Array([
      0x01,
      TEST_SPS_NAL[1],
      TEST_SPS_NAL[2],
      TEST_SPS_NAL[3],
      0xff,
      0xe1,
      0x00,
      TEST_SPS_NAL.byteLength,
      ...TEST_SPS_NAL,
      0x01,
      0x00,
      TEST_PPS_NAL.byteLength,
      ...TEST_PPS_NAL,
    ]),
  );
  const compressor = new Uint8Array(32);
  const avc1Header = concatArrays(
    new Uint8Array(6),
    u16(1),
    new Uint8Array(16),
    u16(width),
    u16(height),
    u32(0x00480000),
    u32(0x00480000),
    u32(0),
    u16(1),
    compressor,
    u16(24),
    u16(0xffff),
  );
  return makeBox('avc1', avc1Header, avcC);
}

function makeMp4aSampleEntry(sampleRate: number, channels: number): Uint8Array {
  const asc = sampleRate === 48000 ? new Uint8Array([0x11, 0x90]) : new Uint8Array([0x12, 0x10]);
  const esds = makeFullBox(
    'esds',
    0,
    0,
    new Uint8Array([
      0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0x00, 0x06, 0x00,
      0x00, 0x01, 0xf4, 0x00, 0x00, 0x01, 0xf4, 0x00, 0x05, 0x02, asc[0], asc[1],
      0x06, 0x01, 0x02,
    ]),
  );
  const mp4aHeader = concatArrays(
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(channels),
    u16(16),
    u16(0),
    u16(0),
    u32(sampleRate << 16),
  );
  return makeBox('mp4a', mp4aHeader, esds);
}

function makeUnityMatrix(): Uint8Array {
  return concatArrays(
    u32(0x00010000),
    u32(0),
    u32(0),
    u32(0),
    u32(0x00010000),
    u32(0),
    u32(0),
    u32(0),
    u32(0x40000000),
  );
}

function makeFmp4InitSegment(options: {
  kind: 'video' | 'audio';
  trackId: number;
  timescale: number;
}): Uint8Array {
  const isVideo = options.kind === 'video';
  const ftyp = makeBox(
    'ftyp',
    asciiBytes('isom'),
    u32(0x00000200),
    asciiBytes('isom'),
    asciiBytes('iso6'),
    asciiBytes('mp41'),
  );
  const mdhd = makeFullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(options.timescale),
    u32(0),
    u16(0x55c4),
    u16(0),
  );
  const hdlr = makeFullBox(
    'hdlr',
    0,
    0,
    u32(0),
    asciiBytes(isVideo ? 'vide' : 'soun'),
    new Uint8Array(12),
    asciiBytes(isVideo ? 'VideoHandler\0' : 'SoundHandler\0'),
  );
  const mediaHeader = isVideo
    ? makeFullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0))
    : makeFullBox('smhd', 0, 0, u16(0), u16(0));
  const dinf = makeBox('dinf', makeFullBox('dref', 0, 0, u32(1), makeFullBox('url ', 0, 1)));
  const sampleEntry = isVideo ? makeAvcSampleEntry(64, 64) : makeMp4aSampleEntry(48000, 2);
  const stbl = makeBox(
    'stbl',
    makeFullBox('stsd', 0, 0, u32(1), sampleEntry),
    makeFullBox('stts', 0, 0, u32(0)),
    makeFullBox('stsc', 0, 0, u32(0)),
    makeFullBox('stsz', 0, 0, u32(0), u32(0)),
    makeFullBox('stco', 0, 0, u32(0)),
  );
  const minf = makeBox('minf', mediaHeader, dinf, stbl);
  const mdia = makeBox('mdia', mdhd, hdlr, minf);
  const tkhd = makeFullBox(
    'tkhd',
    0,
    0x000007,
    u32(0),
    u32(0),
    u32(options.trackId),
    u32(0),
    u32(0),
    new Uint8Array(8),
    u16(0),
    u16(0),
    u16(isVideo ? 0 : 0x0100),
    u16(0),
    makeUnityMatrix(),
    u32(isVideo ? 64 << 16 : 0),
    u32(isVideo ? 64 << 16 : 0),
  );
  const trak = makeBox('trak', tkhd, mdia);
  const trex = makeFullBox('trex', 0, 0, u32(options.trackId), u32(1), u32(0), u32(0), u32(0));
  const mvex = makeBox('mvex', trex);
  const mvhd = makeFullBox(
    'mvhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(options.timescale),
    u32(0),
    u32(0x00010000),
    u16(0x0100),
    new Uint8Array(10),
    makeUnityMatrix(),
    new Uint8Array(24),
    u32(options.trackId + 1),
  );
  return concatArrays(ftyp, makeBox('moov', mvhd, trak, mvex));
}

function makeFmp4MediaSegment(options: {
  trackId: number;
  sequenceNumber: number;
  baseMediaDecodeTime: number;
  samples: Array<{ data: Uint8Array; duration: number; isSync: boolean }>;
}): Uint8Array {
  const mfhd = makeFullBox('mfhd', 0, 0, u32(options.sequenceNumber));
  const tfhd = makeFullBox('tfhd', 0, 0x020000, u32(options.trackId));
  const tfdt = makeFullBox('tfdt', 1, 0, u64(options.baseMediaDecodeTime));
  const buildTrun = (dataOffset: number) =>
    makeFullBox(
      'trun',
      0,
      0x000701,
      u32(options.samples.length),
      u32(dataOffset),
      ...options.samples.flatMap((s) => [
        u32(s.duration),
        u32(s.data.byteLength),
        u32(s.isSync ? 0x02000000 : 0x01010000),
      ]),
    );
  const placeholderMoof = makeBox('moof', mfhd, makeBox('traf', tfhd, tfdt, buildTrun(0)));
  const moof = makeBox(
    'moof',
    mfhd,
    makeBox('traf', tfhd, tfdt, buildTrun(placeholderMoof.byteLength + 8)),
  );
  const mdat = makeBox('mdat', ...options.samples.map((s) => s.data));
  return concatArrays(moof, mdat);
}

async function encryptAes128(
  plainBytes: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes),
    { name: 'AES-CBC' },
    false,
    ['encrypt'],
  );
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: new Uint8Array(iv) },
    cryptoKey,
    new Uint8Array(plainBytes),
  );
  return new Uint8Array(encrypted);
}

function getFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

function createRouteFetch(routes: Record<string, string | Uint8Array>) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = getFetchUrl(input);
    const body = routes[url];
    if (body === undefined) {
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }
    if (typeof body === 'string') {
      return new Response(body, { status: 200 });
    }
    return new Response(new Uint8Array(body), { status: 200 });
  });
}

function expectMonotonicProgress(events: Array<Omit<DownloadProgress, 'itemId' | 'tabId'>>) {
  expect(events.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < events.length; i += 1) {
    expect(events[i].percent).toBeGreaterThanOrEqual(events[i - 1].percent);
  }
  const downloadingPercents = events
    .filter((e) => e.status === 'downloading')
    .map((e) => e.percent);
  expect(downloadingPercents.length).toBeGreaterThan(0);
  expect(Math.max(...downloadingPercents)).toBeLessThanOrEqual(85);
  expect(events.some((e) => e.status === 'remuxing' && e.percent === 90)).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// streamDownloader tests
// ---------------------------------------------------------------------------

describe('inspectStream', () => {
  it('inspects a master HLS playlist and returns variants sorted by quality', async () => {
    const masterUrl = 'https://cdn.example.com/vod/master.m3u8';
    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      '360p/prog.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080',
      'https://alt-cdn.example.com/1080p/prog.m3u8',
    ].join('\n');
    const fetchMock = createRouteFetch({ [masterUrl]: masterM3u8 });

    const result = await inspectStream({
      url: masterUrl,
      kind: 'hls',
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      masterUrl,
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(result.isLive).toBe(false);
    expect(result.isDrm).toBe(false);
    expect(result.variants).toHaveLength(2);
    expect(result.variants[0]).toMatchObject({
      height: 1080,
      url: 'https://alt-cdn.example.com/1080p/prog.m3u8',
      supported: true,
    });
  });

  it('reports live HLS playlist as unsupported live stream', async () => {
    const liveUrl = 'https://cdn.example.com/live/stream.m3u8';
    const liveM3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:100',
      '#EXTINF:4.0,',
      'seg-100.ts',
    ].join('\n');
    const fetchMock = createRouteFetch({ [liveUrl]: liveM3u8 });

    const result = await inspectStream({
      url: liveUrl,
      kind: 'hls',
      fetchImpl: fetchMock,
    });

    expect(result.isLive).toBe(true);
    expect(result.variants).toEqual([]);
    expect(result.error).toMatch(/live/i);
  });

  it('inspects a static DASH manifest and returns sorted fMP4 variants', async () => {
    const mpdUrl = 'https://cdn.example.com/dash/manifest.mpd';
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="v/$RepresentationID$/init.mp4" media="v/$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="360p" bandwidth="700000" width="640" height="360"/>
      <Representation id="720p" bandwidth="2500000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <SegmentTemplate initialization="a/init.mp4" media="a/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="aud" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    const fetchMock = createRouteFetch({ [mpdUrl]: mpd });

    const result = await inspectStream({
      url: mpdUrl,
      kind: 'dash',
      fetchImpl: fetchMock,
    });

    expect(result.isLive).toBe(false);
    expect(result.isDrm).toBe(false);
    expect(result.variants.map((v) => v.id)).toEqual(['720p', '360p']);
    expect(result.variants[0].container).toBe('fmp4');
  });
});

describe('downloadAndAssembleStream', () => {
  it('downloads master HLS highest variant, calls ensureHeaderRules for cross-host playlists/segments, remuxes to MP4, and reports monotonic progress', async () => {
    const masterUrl = 'https://cdn.example.com/video/master.m3u8';
    const child1080Url = 'https://edge1.cdn.example.net/1080p/index.m3u8';
    const seg0Url = 'https://media-a.example.org/seg0.ts';
    const seg1Url = 'https://media-b.example.org/seg1.ts';

    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360',
      '360p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080',
      child1080Url,
    ].join('\n');

    const child1080M3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:2.0,',
      seg0Url,
      '#EXTINF:2.0,',
      seg1Url,
      '#EXT-X-ENDLIST',
    ].join('\n');

    const seg0 = buildValidTsSegment({ startPts: 0 });
    const seg1 = buildValidTsSegment({ startPts: 6000 });
    const fetchMock = createRouteFetch({
      [masterUrl]: masterM3u8,
      [child1080Url]: child1080M3u8,
      [seg0Url]: seg0,
      [seg1Url]: seg1,
    });

    const ruleBatches: string[][] = [];
    const ensureHeaderRules = vi.fn(async (urls: string[]) => {
      ruleBatches.push(urls);
    });
    const progressEvents: Array<Omit<DownloadProgress, 'itemId' | 'tabId'>> = [];

    const result = await downloadAndAssembleStream({
      jobId: 'job-hls-1',
      url: masterUrl,
      kind: 'hls',
      title: 'My Cool: Video?',
      ensureHeaderRules,
      signal: new AbortController().signal,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: fetchMock,
    });

    expect(ensureHeaderRules).toHaveBeenCalled();
    const flattenedRuleUrls = ruleBatches.flat();
    expect(flattenedRuleUrls).toContain(child1080Url);
    expect(flattenedRuleUrls).toContain(seg0Url);
    expect(flattenedRuleUrls).toContain(seg1Url);
    // Child playlist rules must be ensured before segment rules/fetches
    expect(ruleBatches[0]).toContain(child1080Url);

    expect(result.mimeType).toBe('video/mp4');
    expect(result.filename).toBe('My Cool Video.mp4');
    const assembled = concatArrays(...result.chunks);
    expect(assembled.byteLength).toBeGreaterThan(0);

    const parsed = parseWithMp4Box(assembled);
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
    expect(parsed.getInfo().audioTracks).toHaveLength(1);

    expectMonotonicProgress(progressEvents);
  });

  it('downloads master HLS with separate paired audio playlist and merges video + audio into MP4', async () => {
    const masterUrl = 'https://cdn.example.com/master.m3u8';
    const videoListUrl = 'https://video-host.example.com/v/prog.m3u8';
    const audioListUrl = 'https://audio-host.example.com/a/prog.m3u8';
    const vSegUrl = 'https://video-seg.example.com/v0.ts';
    const aSegUrl = 'https://audio-seg.example.com/a0.ts';

    const masterM3u8 = [
      '#EXTM3U',
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",DEFAULT=YES,URI="${audioListUrl}"`,
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aac"',
      videoListUrl,
    ].join('\n');

    const videoM3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      vSegUrl,
      '#EXT-X-ENDLIST',
    ].join('\n');

    const audioM3u8 = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      aSegUrl,
      '#EXT-X-ENDLIST',
    ].join('\n');

    const fetchMock = createRouteFetch({
      [masterUrl]: masterM3u8,
      [videoListUrl]: videoM3u8,
      [audioListUrl]: audioM3u8,
      [vSegUrl]: buildValidTsSegment({ startPts: 0, includeVideo: true, includeAudio: false }),
      [aSegUrl]: buildValidTsSegment({ startPts: 0, includeVideo: false, includeAudio: true }),
    });

    const ensured: string[] = [];
    const result = await downloadAndAssembleStream({
      jobId: 'job-hls-av',
      url: masterUrl,
      kind: 'hls',
      title: 'Dual Track HLS',
      ensureHeaderRules: async (urls) => {
        ensured.push(...urls);
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: fetchMock,
    });

    expect(ensured).toEqual(
      expect.arrayContaining([videoListUrl, audioListUrl, vSegUrl, aSegUrl]),
    );
    expect(result.mimeType).toBe('video/mp4');
    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
    expect(parsed.getInfo().audioTracks).toHaveLength(1);
  });

  it('fetches unique AES-128 key URI only once across segments, decrypts, and remuxes to MP4', async () => {
    const playlistUrl = 'https://cdn.example.com/aes/prog.m3u8';
    const keyUrl = 'https://keys.example.com/content.key';
    const segUrls = [
      'https://cdn.example.com/aes/seg0.ts',
      'https://cdn.example.com/aes/seg1.ts',
      'https://cdn.example.com/aes/seg2.ts',
    ];

    const keyBytes = new Uint8Array([
      0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87,
      0x98, 0xa9, 0xba, 0xcb, 0xdc, 0xed, 0xfe, 0x0f,
    ]);
    const mediaSequence = 7;

    const plain0 = buildValidTsSegment({ startPts: 0 });
    const plain1 = buildValidTsSegment({ startPts: 6000 });
    const plain2 = buildValidTsSegment({ startPts: 12000 });

    const enc0 = await encryptAes128(plain0, keyBytes, buildSequenceIv(mediaSequence));
    const enc1 = await encryptAes128(plain1, keyBytes, buildSequenceIv(mediaSequence + 1));
    const enc2 = await encryptAes128(plain2, keyBytes, buildSequenceIv(mediaSequence + 2));

    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`,
      `#EXT-X-KEY:METHOD=AES-128,URI="${keyUrl}"`,
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXTINF:2.0,',
      'seg1.ts',
      '#EXTINF:2.0,',
      'seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const fetchMock = createRouteFetch({
      [playlistUrl]: playlist,
      [keyUrl]: keyBytes,
      [segUrls[0]]: enc0,
      [segUrls[1]]: enc1,
      [segUrls[2]]: enc2,
    });

    const ensured: string[] = [];
    const result = await downloadAndAssembleStream({
      jobId: 'job-aes-1',
      url: playlistUrl,
      kind: 'hls',
      title: 'Encrypted Stream',
      ensureHeaderRules: async (urls) => {
        ensured.push(...urls);
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: fetchMock,
    });

    const keyFetchCalls = fetchMock.mock.calls.filter(([req]) => req === keyUrl);
    expect(keyFetchCalls).toHaveLength(1);
    expect(ensured).toContain(keyUrl);

    expect(result.mimeType).toBe('video/mp4');
    expect(result.filename).toBe('Encrypted Stream.mp4');
    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
  });

  it('deduplicates EXT-X-MAP init segment fetch in fMP4 HLS playlist', async () => {
    const playlistUrl = 'https://cdn.example.com/fmp4/prog.m3u8';
    const initUrl = 'https://cdn.example.com/fmp4/init.mp4';
    const seg0Url = 'https://cdn.example.com/fmp4/seg0.m4s';
    const seg1Url = 'https://cdn.example.com/fmp4/seg1.m4s';

    const initSeg = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const seg0 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: new Uint8Array(32).fill(0xaa), duration: 3000, isSync: true }],
    });
    const seg1 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 2,
      baseMediaDecodeTime: 3000,
      samples: [{ data: new Uint8Array(24).fill(0xbb), duration: 3000, isSync: false }],
    });

    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:2.0,',
      'seg0.m4s',
      '#EXTINF:2.0,',
      'seg1.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const fetchMock = createRouteFetch({
      [playlistUrl]: playlist,
      [initUrl]: initSeg,
      [seg0Url]: seg0,
      [seg1Url]: seg1,
    });

    const result = await downloadAndAssembleStream({
      jobId: 'job-hls-fmp4',
      url: playlistUrl,
      kind: 'hls',
      title: 'HLS fMP4',
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: fetchMock,
    });

    const initCalls = fetchMock.mock.calls.filter(([req]) => req === initUrl);
    expect(initCalls).toHaveLength(1);
    expect(result.mimeType).toBe('video/mp4');
    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
  });

  it('downloads dual-track fMP4 DASH, calls ensureHeaderRules, merges tracks into MP4, and reports monotonic progress', async () => {
    const mpdUrl = 'https://cdn.example.com/dash/manifest.mpd';
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <BaseURL>https://video-cdn.example.org/stream/</BaseURL>
      <SegmentTemplate initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="720p" bandwidth="2500000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <BaseURL>https://audio-cdn.example.org/stream/</BaseURL>
      <SegmentTemplate initialization="aud/init.mp4" media="aud/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="aud" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const vInit = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const vSeg1 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: new Uint8Array(40).fill(0x11), duration: 3000, isSync: true }],
    });
    const vSeg2 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 2,
      baseMediaDecodeTime: 3000,
      samples: [{ data: new Uint8Array(30).fill(0x22), duration: 3000, isSync: false }],
    });

    const aInit = makeFmp4InitSegment({ kind: 'audio', trackId: 1, timescale: 48000 });
    const aSeg1 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: new Uint8Array(20).fill(0x33), duration: 1024, isSync: true }],
    });
    const aSeg2 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 2,
      baseMediaDecodeTime: 1024,
      samples: [{ data: new Uint8Array(20).fill(0x44), duration: 1024, isSync: true }],
    });

    const fetchMock = createRouteFetch({
      [mpdUrl]: mpd,
      'https://video-cdn.example.org/stream/720p/init.mp4': vInit,
      'https://video-cdn.example.org/stream/720p/seg-1.m4s': vSeg1,
      'https://video-cdn.example.org/stream/720p/seg-2.m4s': vSeg2,
      'https://audio-cdn.example.org/stream/aud/init.mp4': aInit,
      'https://audio-cdn.example.org/stream/aud/seg-1.m4s': aSeg1,
      'https://audio-cdn.example.org/stream/aud/seg-2.m4s': aSeg2,
    });

    const ensured: string[] = [];
    const progressEvents: Array<Omit<DownloadProgress, 'itemId' | 'tabId'>> = [];

    const result = await downloadAndAssembleStream({
      jobId: 'job-dash-fmp4',
      url: mpdUrl,
      kind: 'dash',
      title: 'DASH Merge',
      ensureHeaderRules: async (urls) => {
        ensured.push(...urls);
      },
      signal: new AbortController().signal,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: fetchMock,
    });

    expect(ensured).toEqual(
      expect.arrayContaining([
        'https://video-cdn.example.org/stream/720p/init.mp4',
        'https://video-cdn.example.org/stream/720p/seg-1.m4s',
        'https://audio-cdn.example.org/stream/aud/init.mp4',
        'https://audio-cdn.example.org/stream/aud/seg-1.m4s',
      ]),
    );
    expect(result.mimeType).toBe('video/mp4');
    expect(result.filename).toBe('DASH Merge.mp4');

    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
    expect(parsed.getInfo().audioTracks).toHaveLength(1);
    expectMonotonicProgress(progressEvents);
  });

  it('supports single-track DASH WebM passthrough returning .webm bytes', async () => {
    const mpdUrl = 'https://cdn.example.com/webm/manifest.mpd';
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/webm" codecs="vp9">
      <SegmentTemplate initialization="init.webm" media="seg-$Number$.webm" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="vp9-720" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const initBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
    const seg1Bytes = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x02]);
    const seg2Bytes = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x03]);

    const fetchMock = createRouteFetch({
      [mpdUrl]: mpd,
      'https://cdn.example.com/webm/init.webm': initBytes,
      'https://cdn.example.com/webm/seg-1.webm': seg1Bytes,
      'https://cdn.example.com/webm/seg-2.webm': seg2Bytes,
    });

    const result = await downloadAndAssembleStream({
      jobId: 'job-dash-webm',
      url: mpdUrl,
      kind: 'dash',
      title: 'WebM Lecture',
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: fetchMock,
    });

    expect(result.mimeType).toBe('video/webm');
    expect(result.filename).toBe('WebM Lecture.webm');
    expect(concatArrays(...result.chunks)).toEqual(concatArrays(initBytes, seg1Bytes, seg2Bytes));
  });

  it('rejects cleanly with AbortError when cancelled via AbortController', async () => {
    const playlistUrl = 'https://cdn.example.com/cancel/prog.m3u8';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXTINF:2.0,',
      'seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = getFetchUrl(input);
      if (url === playlistUrl) {
        return new Response(playlist, { status: 200 });
      }
      controller.abort();
      if (init?.signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      return new Response(new Uint8Array(buildValidTsSegment({ startPts: 0 })), { status: 200 });
    });

    await expect(
      downloadAndAssembleStream({
        jobId: 'job-cancel-1',
        url: playlistUrl,
        kind: 'hls',
        title: 'Cancelled Video',
        signal: controller.signal,
        onProgress: () => {},
        fetchImpl: fetchMock,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('forwards byte-ranges for HLS segments and EXT-X-MAP init sections and keys initCache by initUrl+byterange', async () => {
    const playlistUrl = 'https://cdn.example.com/byterange/prog.m3u8';
    const mediaFileUrl = 'https://cdn.example.com/byterange/stream.mp4';

    const init0 = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const vSample0 = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0xaa, 0xbb, 0xcc]);
    const vSample1 = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x41, 0xdd, 0xee, 0xff]);
    const seg0 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: vSample0, duration: 3000, isSync: true }],
    });
    const init1 = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const seg1 = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 2,
      baseMediaDecodeTime: 3000,
      samples: [{ data: vSample1, duration: 3000, isSync: false }],
    });

    const combinedFile = concatArrays(init0, seg0, init1, seg1);
    const init0Start = 0;
    const init0Len = init0.byteLength;
    const seg0Start = init0Len;
    const seg0Len = seg0.byteLength;
    const init1Start = seg0Start + seg0Len;
    const init1Len = init1.byteLength;
    const seg1Start = init1Start + init1Len;
    const seg1Len = seg1.byteLength;

    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:4',
      `#EXT-X-MAP:URI="stream.mp4",BYTERANGE="${init0Len}@${init0Start}"`,
      '#EXTINF:2.0,',
      `#EXT-X-BYTERANGE:${seg0Len}@${seg0Start}`,
      'stream.mp4',
      `#EXT-X-MAP:URI="stream.mp4",BYTERANGE="${init1Len}@${init1Start}"`,
      '#EXTINF:2.0,',
      `#EXT-X-BYTERANGE:${seg1Len}@${seg1Start}`,
      'stream.mp4',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const requestedRanges: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = getFetchUrl(input);
      if (url === playlistUrl) {
        return new Response(playlist, { status: 200 });
      }
      if (url === mediaFileUrl) {
        const headers = new Headers(init?.headers);
        const rangeHeader = headers.get('Range');
        if (!rangeHeader) {
          return new Response('Missing Range', { status: 400 });
        }
        requestedRanges.push(rangeHeader);
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!m) {
          return new Response('Invalid Range', { status: 400 });
        }
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = combinedFile.subarray(start, end + 1);
        return new Response(new Uint8Array(slice), { status: 206 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const result = await downloadAndAssembleStream({
      jobId: 'job-hls-byterange',
      url: playlistUrl,
      kind: 'hls',
      title: 'Byterange Stream',
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: fetchMock,
    });

    expect(requestedRanges).toContain(`bytes=${init0Start}-${init0Start + init0Len - 1}`);
    expect(requestedRanges).toContain(`bytes=${init1Start}-${init1Start + init1Len - 1}`);
    expect(requestedRanges).toContain(`bytes=${seg0Start}-${seg0Start + seg0Len - 1}`);
    expect(requestedRanges).toContain(`bytes=${seg1Start}-${seg1Start + seg1Len - 1}`);
    expect(requestedRanges).toHaveLength(4);

    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
    expect(parsed.getInfo().videoTracks[0].nb_samples).toBe(2);
    expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample0));
    expect(Array.from(parsed.getTrackSample(1, 1).data ?? [])).toEqual(Array.from(vSample1));
  });

  it('supports kind: youtube paired video+audio adaptive MP4 downloads and merges into MP4 with sound', async () => {
    const watchUrl = 'https://www.youtube.com/watch?v=test123';
    const video720Url = 'https://rr1.googlevideo.com/videoplayback?itag=136';
    const video1080Url = 'https://rr1.googlevideo.com/videoplayback?itag=137';
    const audioUrl = 'https://rr1.googlevideo.com/videoplayback?itag=140';

    const vInit = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0x10, 0x20, 0x30]);
    const vSeg = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: vSample, duration: 3000, isSync: true }],
    });
    const videoFile = concatArrays(vInit, vSeg);

    const aInit = makeFmp4InitSegment({ kind: 'audio', trackId: 1, timescale: 48000 });
    const aSample = new Uint8Array([0x44, 0x55, 0x66, 0x77]);
    const aSeg = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: aSample, duration: 1024, isSync: true }],
    });
    const audioFile = concatArrays(aInit, aSeg);

    const fetchMock = createRouteFetch({
      [video1080Url]: videoFile,
      [audioUrl]: audioFile,
    });

    const ensured: string[] = [];
    const progressEvents: Array<Omit<DownloadProgress, 'itemId' | 'tabId'>> = [];

    // Pass unsorted variants to ensure highest supported is selected when variantId is omitted
    const result = await downloadAndAssembleStream({
      jobId: 'job-yt-paired',
      url: watchUrl,
      kind: 'youtube',
      title: 'YouTube Demo',
      variants: [
        {
          id: 'yt-720',
          label: '720p',
          width: 1280,
          height: 720,
          bandwidth: 1500000,
          container: 'fmp4',
          url: video720Url,
          audioUrl,
          hasAudio: true,
          supported: true,
        },
        {
          id: 'yt-1080',
          label: '1080p',
          width: 1920,
          height: 1080,
          bandwidth: 3500000,
          container: 'fmp4',
          url: video1080Url,
          audioUrl,
          hasAudio: true,
          supported: true,
        },
      ],
      ensureHeaderRules: async (urls) => {
        ensured.push(...urls);
      },
      signal: new AbortController().signal,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: fetchMock,
    });

    expect(fetchMock.mock.calls.map(([u]) => getFetchUrl(u))).not.toContain(watchUrl);
    expect(ensured).toEqual(expect.arrayContaining([video1080Url, audioUrl]));
    expect(result.mimeType).toBe('video/mp4');
    expect(result.filename).toBe('YouTube Demo.mp4');

    const parsed = parseWithMp4Box(concatArrays(...result.chunks));
    expect(parsed.getInfo().videoTracks).toHaveLength(1);
    expect(parsed.getInfo().audioTracks).toHaveLength(1);
    expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample));
    expect(Array.from(parsed.getTrackSample(2, 0).data ?? [])).toEqual(Array.from(aSample));
    expectMonotonicProgress(progressEvents);
  });

  it('supports kind: youtube single muxed URL without remuxing', async () => {
    const muxedUrl = 'https://rr2.googlevideo.com/videoplayback?itag=18';
    const muxedBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const fetchMock = createRouteFetch({ [muxedUrl]: muxedBytes });
    const progressEvents: Array<Omit<DownloadProgress, 'itemId' | 'tabId'>> = [];

    const result = await downloadAndAssembleStream({
      jobId: 'job-yt-muxed',
      url: 'https://www.youtube.com/watch?v=muxed1',
      kind: 'youtube',
      variantId: 'yt-360',
      title: 'YouTube Muxed',
      variants: [
        {
          id: 'yt-360',
          label: '360p',
          width: 640,
          height: 360,
          container: 'fmp4',
          url: muxedUrl,
          hasAudio: true,
          supported: true,
        },
      ],
      signal: new AbortController().signal,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: fetchMock,
    });

    expect(result.mimeType).toBe('video/mp4');
    expect(result.filename).toBe('YouTube Muxed.mp4');
    expect(concatArrays(...result.chunks)).toEqual(muxedBytes);
    expect(progressEvents.some((e) => e.status === 'downloading')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// offscreen/index.ts message handler tests
// ---------------------------------------------------------------------------

describe('offscreen message handler', () => {
  it('ignores non-object messages and messages targeting other contexts without returning true or calling sendResponse', () => {
    const sendResponse = vi.fn();

    expect(handleOffscreenMessage(null, {}, sendResponse)).not.toBe(true);
    expect(handleOffscreenMessage('string', {}, sendResponse)).not.toBe(true);
    expect(
      handleOffscreenMessage(
        { type: 'GET_TAB_STATE', target: 'background', tabId: 1 } satisfies RuntimeMessage,
        {},
        sendResponse,
      ),
    ).not.toBe(true);
    expect(
      handleOffscreenMessage(
        { type: 'TAB_STATE_UPDATED', target: 'popup', tabId: 1 } satisfies RuntimeMessage,
        {},
        sendResponse,
      ),
    ).not.toBe(true);

    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('handles OFFSCREEN_INSPECT_STREAM and responds asynchronously', async () => {
    const masterUrl = 'https://cdn.example.com/offscreen/prog.m3u8';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    vi.stubGlobal('fetch', createRouteFetch({ [masterUrl]: playlist }));

    const response = await new Promise<unknown>((resolve) => {
      const keepOpen = handleOffscreenMessage(
        {
          type: 'OFFSCREEN_INSPECT_STREAM',
          target: 'offscreen',
          url: masterUrl,
          kind: 'hls',
        } satisfies RuntimeMessage,
        {},
        resolve,
      );
      expect(keepOpen).toBe(true);
    });

    expect(response).toMatchObject({
      isLive: false,
      isDrm: false,
      variants: [expect.objectContaining({ id: 'default', supported: true })],
    });
  });

  it('handles OFFSCREEN_START_DOWNLOAD, emits progress and OFFSCREEN_BLOB_READY, and revokes on OFFSCREEN_REVOKE_BLOB', async () => {
    const playlistUrl = 'https://cdn.example.com/offscreen-dl/prog.m3u8';
    const segUrl = 'https://cdn.example.com/offscreen-dl/seg0.ts';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      createRouteFetch({
        [playlistUrl]: playlist,
        [segUrl]: buildValidTsSegment({ startPts: 0 }),
      }),
    );

    const sentMessages: RuntimeMessage[] = [];
    const sendMessageMock = vi.fn(async (msg: RuntimeMessage) => {
      sentMessages.push(msg);
      return undefined;
    });
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: sendMessageMock,
        onMessage: { addListener: vi.fn() },
      },
    });

    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:chrome-extension://test/job-1');
    const revokeObjectURLSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => {});

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'offscreen-job-1',
        itemId: 'item-1',
        tabId: 42,
        url: playlistUrl,
        kind: 'hls',
        title: 'Offscreen Test',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'OFFSCREEN_BLOB_READY')).toBe(true);
    });

    const readyMsg = sentMessages.find((m) => m.type === 'OFFSCREEN_BLOB_READY');
    expect(readyMsg).toEqual({
      type: 'OFFSCREEN_BLOB_READY',
      target: 'background',
      jobId: 'offscreen-job-1',
      blobUrl: 'blob:chrome-extension://test/job-1',
      filename: 'Offscreen Test.mp4',
    });
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_PROGRESS')).toBe(true);
    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_JOB_ERROR')).toBe(false);

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_REVOKE_BLOB',
        target: 'offscreen',
        jobId: 'offscreen-job-1',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:chrome-extension://test/job-1');
  });

  it('keeps OFFSCREEN_REVOKE_BLOB and OFFSCREEN_CANCEL_DOWNLOAD open until OPFS cleanup completes', async () => {
    const playlistUrl = 'https://cdn.example.com/offscreen-opfs-sync/prog.m3u8';
    const segUrl = 'https://cdn.example.com/offscreen-opfs-sync/seg0.ts';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    vi.stubGlobal(
      'fetch',
      createRouteFetch({
        [playlistUrl]: playlist,
        [segUrl]: buildValidTsSegment({ startPts: 0 }),
      }),
    );

    const sentMessages: RuntimeMessage[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: RuntimeMessage) => {
          sentMessages.push(msg);
          return undefined;
        }),
        onMessage: { addListener: vi.fn() },
      },
    });

    const OriginalBlob = globalThis.Blob;
    class RangeThrowingVideoBlob extends OriginalBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        if (options?.type === 'video/mp4') {
          throw new RangeError('Blob range exceeded');
        }
      }
    }
    vi.stubGlobal('Blob', RangeThrowingVideoBlob as unknown as typeof Blob);

    let resolveRemove!: () => void;
    const removeDone = new Promise<void>((res) => {
      resolveRemove = res;
    });
    const removeEntry = vi.fn(() => removeDone);
    const mockFile = new OriginalBlob([new Uint8Array([1, 2, 3, 4])]);
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi.fn().mockResolvedValue({
          getFileHandle: vi.fn().mockResolvedValue({
            createWritable: vi.fn().mockResolvedValue({
              write: vi.fn().mockResolvedValue(undefined),
              close: vi.fn().mockResolvedValue(undefined),
            }),
            getFile: vi.fn().mockResolvedValue(mockFile),
          }),
          removeEntry,
        }),
      },
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:chrome-extension://test/opfs-1');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'opfs-revoke-job',
        itemId: 'item-opfs-1',
        tabId: 42,
        url: playlistUrl,
        kind: 'hls',
        title: 'OPFS Revoke Test',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'OFFSCREEN_BLOB_READY')).toBe(true);
    });

    const revokeResponse = vi.fn();
    const revokeKeepOpen = handleOffscreenMessage(
      {
        type: 'OFFSCREEN_REVOKE_BLOB',
        target: 'offscreen',
        jobId: 'opfs-revoke-job',
      } satisfies RuntimeMessage,
      {},
      revokeResponse,
    );
    expect(revokeKeepOpen).toBe(true);
    expect(removeEntry).toHaveBeenCalledWith('vde-opfs-revoke-job.tmp');
    expect(revokeResponse).not.toHaveBeenCalled();

    resolveRemove();
    await vi.waitFor(() => {
      expect(revokeResponse).toHaveBeenCalledWith({ ok: true });
    });

    // Now verify OFFSCREEN_CANCEL_DOWNLOAD mid-OPFS-write waits for cleanup before responding.
    let writeStartedResolve!: () => void;
    const writeStarted = new Promise<void>((res) => {
      writeStartedResolve = res;
    });
    let allowWriteResolve!: () => void;
    const allowWrite = new Promise<void>((res) => {
      allowWriteResolve = res;
    });
    const abortWritable = vi.fn().mockResolvedValue(undefined);
    const removeCancelEntry = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: vi.fn().mockResolvedValue({
          getFileHandle: vi.fn().mockResolvedValue({
            createWritable: vi.fn().mockResolvedValue({
              write: vi.fn(async () => {
                writeStartedResolve();
                await allowWrite;
              }),
              abort: abortWritable,
              close: vi.fn().mockResolvedValue(undefined),
            }),
          }),
          removeEntry: removeCancelEntry,
        }),
      },
    });

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'opfs-cancel-job',
        itemId: 'item-opfs-2',
        tabId: 42,
        url: playlistUrl,
        kind: 'hls',
        title: 'OPFS Cancel Test',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await writeStarted;
    const cancelResponse = vi.fn();
    const cancelKeepOpen = handleOffscreenMessage(
      {
        type: 'OFFSCREEN_CANCEL_DOWNLOAD',
        target: 'offscreen',
        jobId: 'opfs-cancel-job',
      } satisfies RuntimeMessage,
      {},
      cancelResponse,
    );
    expect(cancelKeepOpen).toBe(true);
    expect(cancelResponse).not.toHaveBeenCalled();

    allowWriteResolve();
    await vi.waitFor(() => {
      expect(cancelResponse).toHaveBeenCalledWith({ ok: true });
    });
    expect(abortWritable).toHaveBeenCalledTimes(1);
    expect(removeCancelEntry).toHaveBeenCalledWith('vde-opfs-cancel-job.tmp');
    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_JOB_ERROR')).toBe(false);
  });

  it('handles OFFSCREEN_CANCEL_DOWNLOAD cleanly without emitting OFFSCREEN_JOB_ERROR', async () => {
    const playlistUrl = 'https://cdn.example.com/offscreen-cancel/prog.m3u8';
    const segUrl = 'https://cdn.example.com/offscreen-cancel/seg0.ts';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:2.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    let segFetchStartedResolve!: () => void;
    const segFetchStarted = new Promise<void>((res) => {
      segFetchStartedResolve = res;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = getFetchUrl(input);
        if (url === playlistUrl) {
          return new Response(playlist, { status: 200 });
        }
        if (url === segUrl) {
          segFetchStartedResolve();
          return await new Promise<Response>((_res, rej) => {
            if (init?.signal?.aborted) {
              rej(new DOMException('The operation was aborted.', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => rej(new DOMException('The operation was aborted.', 'AbortError')),
              { once: true },
            );
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    const sentMessages: RuntimeMessage[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: RuntimeMessage) => {
          sentMessages.push(msg);
          return undefined;
        }),
        onMessage: { addListener: vi.fn() },
      },
    });

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'offscreen-cancel-job',
        itemId: 'item-cancel',
        tabId: 7,
        url: playlistUrl,
        kind: 'hls',
        title: 'Cancel Test',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await segFetchStarted;

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_CANCEL_DOWNLOAD',
        target: 'offscreen',
        jobId: 'offscreen-cancel-job',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await new Promise((r) => setTimeout(r, 30));

    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_JOB_ERROR')).toBe(false);
    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_BLOB_READY')).toBe(false);
  });

  it('emits OFFSCREEN_JOB_ERROR when OFFSCREEN_START_DOWNLOAD fails with a non-abort error', async () => {
    const mpdUrl = 'https://cdn.example.com/offscreen-err/manifest.mpd';
    const liveMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minBufferTime="PT2S">
  <Period/>
</MPD>`;
    vi.stubGlobal('fetch', createRouteFetch({ [mpdUrl]: liveMpd }));

    const sentMessages: RuntimeMessage[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: RuntimeMessage) => {
          sentMessages.push(msg);
          return undefined;
        }),
        onMessage: { addListener: vi.fn() },
      },
    });

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'offscreen-err-job',
        itemId: 'item-err',
        tabId: 9,
        url: mpdUrl,
        kind: 'dash',
        title: 'Live Error Test',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'OFFSCREEN_JOB_ERROR')).toBe(true);
    });

    const errMsg = sentMessages.find((m) => m.type === 'OFFSCREEN_JOB_ERROR');
    expect(errMsg).toMatchObject({
      type: 'OFFSCREEN_JOB_ERROR',
      target: 'background',
      jobId: 'offscreen-err-job',
    });
  });

  it('handles OFFSCREEN_START_DOWNLOAD with kind: youtube and forwards variants', async () => {
    const vUrl = 'https://rr3.googlevideo.com/videoplayback?itag=137';
    const aUrl = 'https://rr3.googlevideo.com/videoplayback?itag=140';
    const vInit = makeFmp4InitSegment({ kind: 'video', trackId: 1, timescale: 90000 });
    const vSeg = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: new Uint8Array([0, 0, 0, 2, 0x65, 0x01]), duration: 3000, isSync: true }],
    });
    const aInit = makeFmp4InitSegment({ kind: 'audio', trackId: 1, timescale: 48000 });
    const aSeg = makeFmp4MediaSegment({
      trackId: 1,
      sequenceNumber: 1,
      baseMediaDecodeTime: 0,
      samples: [{ data: new Uint8Array([0x11, 0x22]), duration: 1024, isSync: true }],
    });

    vi.stubGlobal(
      'fetch',
      createRouteFetch({
        [vUrl]: concatArrays(vInit, vSeg),
        [aUrl]: concatArrays(aInit, aSeg),
      }),
    );

    const sentMessages: RuntimeMessage[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async (msg: RuntimeMessage) => {
          sentMessages.push(msg);
          return undefined;
        }),
        onMessage: { addListener: vi.fn() },
      },
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:chrome-extension://test/yt-1');

    handleOffscreenMessage(
      {
        type: 'OFFSCREEN_START_DOWNLOAD',
        target: 'offscreen',
        jobId: 'offscreen-yt-1',
        itemId: 'item-yt',
        tabId: 11,
        url: 'https://www.youtube.com/watch?v=off1',
        kind: 'youtube',
        variantId: 'yt-1080',
        variants: [
          {
            id: 'yt-1080',
            label: '1080p',
            height: 1080,
            container: 'fmp4',
            url: vUrl,
            audioUrl: aUrl,
            hasAudio: true,
            supported: true,
          },
        ],
        title: 'YT Offscreen',
      } satisfies RuntimeMessage,
      {},
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(sentMessages.some((m) => m.type === 'OFFSCREEN_BLOB_READY')).toBe(true);
    });

    expect(sentMessages.find((m) => m.type === 'OFFSCREEN_BLOB_READY')).toEqual({
      type: 'OFFSCREEN_BLOB_READY',
      target: 'background',
      jobId: 'offscreen-yt-1',
      blobUrl: 'blob:chrome-extension://test/yt-1',
      filename: 'YT Offscreen.mp4',
    });
    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_JOB_ERROR')).toBe(false);
  });
});
