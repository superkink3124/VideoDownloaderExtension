import { createFile, MP4BoxBuffer } from 'mp4box';
import muxjs from 'mux.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  concatRawSegments,
  mergeFmp4TracksToMp4,
  mergeFmp4TracksToMp4Chunks,
  remuxTsSegmentsToMp4,
  remuxTsSegmentsToMp4Chunks,
} from '../src/lib/remuxer';

// ---------------------------------------------------------------------------
// ISO-BMFF Box Inspection & Construction Helpers (for test verification/fixtures)
// ---------------------------------------------------------------------------

interface IsoBoxView {
  type: string;
  offset: number;
  headerSize: number;
  size: number;
  payload: Uint8Array;
  raw: Uint8Array;
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

function parseIsoBoxes(bytes: Uint8Array, start = 0, end = bytes.byteLength): IsoBoxView[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: IsoBoxView[] = [];
  let cursor = start;

  while (cursor + 8 <= end) {
    const size32 = view.getUint32(cursor, false);
    const type = readAscii(bytes, cursor + 4, 4);
    let headerSize = 8;
    let size = size32;

    if (size32 === 1) {
      if (cursor + 16 > end) break;
      const hi = view.getUint32(cursor + 8, false);
      const lo = view.getUint32(cursor + 12, false);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - cursor;
    }

    if (size < headerSize || cursor + size > end) {
      break;
    }

    boxes.push({
      type,
      offset: cursor,
      headerSize,
      size,
      payload: bytes.subarray(cursor + headerSize, cursor + size),
      raw: bytes.subarray(cursor, cursor + size),
    });
    cursor += size;
  }

  return boxes;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let payloadSize = 0;
  for (const part of parts) {
    payloadSize += part.byteLength;
  }
  const out = new Uint8Array(8 + payloadSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) {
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
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i);
  }
  return out;
}

function parseWithMp4Box(bytes: Uint8Array) {
  const iso = createFile(true);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const mp4Buf = MP4BoxBuffer.fromArrayBuffer(ab, 0);
  iso.appendBuffer(mp4Buf, true);
  iso.flush();
  return iso;
}

// ---------------------------------------------------------------------------
// Synthetic Valid MPEG-TS Fixture Generator (PAT + PMT + H.264 + ADTS AAC)
// ---------------------------------------------------------------------------

function mpeg2Crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc ^= data[i] << 24;
    for (let b = 0; b < 8; b++) {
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
  pkt[4] = 0x00; // pointer_field
  pkt.set(section, 5);
  return pkt;
}

function buildPatPacket(pmtPid: number, cc = 0): Uint8Array {
  const body = new Uint8Array([
    0x00, // table_id
    0xb0,
    0x0d, // section_length = 13
    0x00,
    0x01, // transport_stream_id
    0xc1, // current_next_indicator = 1
    0x00, // section_number
    0x00, // last_section_number
    0x00,
    0x01, // program_number = 1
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
    0x02, // table_id
    0xb0 | ((sectionLength >>> 8) & 0x0f),
    sectionLength & 0xff,
    0x00,
    0x01, // program_number = 1
    0xc1, // current_next_indicator = 1
    0x00, // section_number
    0x00, // last_section_number
    0xe0 | ((pcrPid >>> 8) & 0x1f),
    pcrPid & 0xff,
    0xf0,
    0x00, // program_info_length = 0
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
    0x80, // PTS present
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
      pkt[4] = pad - 1; // adaptation_field_length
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
  // 44100 Hz (index 4), AAC-LC (profile 1 -> objectType 2), stereo (2 channels)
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

// Valid 64x64 Baseline H.264 SPS (no emulation prevention needed)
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
  includeAudio: boolean;
}): Uint8Array {
  const pmtPid = 0x1000;
  const videoPid = 0x0100;
  const audioPid = 0x0101;

  const streams = [{ streamType: 0x1b, pid: videoPid }];
  if (options.includeAudio) {
    streams.push({ streamType: 0x0f, pid: audioPid });
  }

  const packets: Uint8Array[] = [
    buildPatPacket(pmtPid, 0),
    buildPmtPacket(pmtPid, streams, videoPid, 0),
  ];

  // Two video frames so duration between frames is well-defined
  const frame0 = annexBFrame([TEST_AUD_NAL, TEST_SPS_NAL, TEST_PPS_NAL, TEST_IDR_NAL]);
  const frame1 = annexBFrame([TEST_AUD_NAL, TEST_SLICE_NAL]);
  const v0 = packetizePes(videoPid, 0xe0, options.startPts, frame0, true, 0);
  const v1 = packetizePes(videoPid, 0xe0, options.startPts + 3000, frame1, true, v0.nextCc);
  packets.push(...v0.packets, ...v1.packets);

  if (options.includeAudio) {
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

// ---------------------------------------------------------------------------
// Synthetic Valid fMP4 & Progressive MP4 Fixture Generators
// ---------------------------------------------------------------------------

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
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // horizresolution 72 dpi
    u32(0x00480000), // vertresolution 72 dpi
    u32(0), // reserved
    u16(1), // frame_count
    compressor,
    u16(24), // depth
    u16(0xffff), // pre_defined = -1
  );

  return makeBox('avc1', avc1Header, avcC);
}

function makeMp4aSampleEntry(sampleRate: number, channels: number): Uint8Array {
  // AudioSpecificConfig for AAC-LC 48kHz stereo: 0x11 0x90 (or 44.1kHz stereo: 0x12 0x10)
  const asc = sampleRate === 48000 ? new Uint8Array([0x11, 0x90]) : new Uint8Array([0x12, 0x10]);
  const esds = makeFullBox(
    'esds',
    0,
    0,
    new Uint8Array([
      0x03,
      0x19,
      0x00,
      0x01,
      0x00,
      0x04,
      0x11,
      0x40,
      0x15,
      0x00,
      0x06,
      0x00,
      0x00,
      0x01,
      0xf4,
      0x00,
      0x00,
      0x01,
      0xf4,
      0x00,
      0x05,
      0x02,
      asc[0],
      asc[1],
      0x06,
      0x01,
      0x02,
    ]),
  );

  const mp4aHeader = concatArrays(
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(8), // reserved
    u16(channels),
    u16(16), // samplesize
    u16(0), // pre_defined
    u16(0), // reserved
    u32(sampleRate << 16), // 16.16 fixed-point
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

function makeMvhd(timescale: number, duration: number, nextTrackId: number): Uint8Array {
  return makeFullBox(
    'mvhd',
    0,
    0,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(duration),
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    makeUnityMatrix(),
    new Uint8Array(24), // pre_defined
    u32(nextTrackId),
  );
}

function makeTkhd(
  trackId: number,
  duration: number,
  isVideo: boolean,
  width = 0,
  height = 0,
): Uint8Array {
  return makeFullBox(
    'tkhd',
    0,
    0x000007,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(trackId),
    u32(0), // reserved
    u32(duration),
    new Uint8Array(8), // reserved
    u16(0), // layer
    u16(0), // alternate_group
    u16(isVideo ? 0 : 0x0100), // volume
    u16(0), // reserved
    makeUnityMatrix(),
    u32(isVideo ? width << 16 : 0),
    u32(isVideo ? height << 16 : 0),
  );
}

function makeFmp4InitSegment(options: {
  kind: 'video' | 'audio';
  trackId: number;
  timescale: number;
  width?: number;
  height?: number;
  sampleRate?: number;
  channels?: number;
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
    u16(0x55c4), // 'und'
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

  const urlBox = makeFullBox('url ', 0, 1);
  const dref = makeFullBox('dref', 0, 0, u32(1), urlBox);
  const dinf = makeBox('dinf', dref);

  const sampleEntry = isVideo
    ? makeAvcSampleEntry(options.width ?? 64, options.height ?? 64)
    : makeMp4aSampleEntry(options.sampleRate ?? 48000, options.channels ?? 2);

  const stsd = makeFullBox('stsd', 0, 0, u32(1), sampleEntry);
  const stts = makeFullBox('stts', 0, 0, u32(0));
  const stsc = makeFullBox('stsc', 0, 0, u32(0));
  const stsz = makeFullBox('stsz', 0, 0, u32(0), u32(0));
  const stco = makeFullBox('stco', 0, 0, u32(0));
  const stbl = makeBox('stbl', stsd, stts, stsc, stsz, stco);

  const minf = makeBox('minf', mediaHeader, dinf, stbl);
  const mdia = makeBox('mdia', mdhd, hdlr, minf);
  const tkhd = makeTkhd(
    options.trackId,
    0,
    isVideo,
    options.width ?? 64,
    options.height ?? 64,
  );
  const trak = makeBox('trak', tkhd, mdia);

  const trex = makeFullBox(
    'trex',
    0,
    0,
    u32(options.trackId),
    u32(1),
    u32(0),
    u32(0),
    u32(0),
  );
  const mvex = makeBox('mvex', trex);
  const mvhd = makeMvhd(options.timescale, 0, options.trackId + 1);
  const moov = makeBox('moov', mvhd, trak, mvex);

  return concatArrays(ftyp, moov);
}

function makeFmp4MediaSegment(options: {
  trackId: number;
  sequenceNumber: number;
  baseMediaDecodeTime: number;
  samples: Array<{ data: Uint8Array; duration: number; isSync: boolean }>;
  useBaseDataOffset?: boolean;
  baseDataOffsetValue?: number;
  trunDataOffsetOverride?: number;
  prependStyp?: boolean;
}): Uint8Array {
  const mfhd = makeFullBox('mfhd', 0, 0, u32(options.sequenceNumber));

  const useBdo = Boolean(options.useBaseDataOffset);
  const tfhdFlags = useBdo ? 0x000001 : 0x020000;
  const tfhdParts = [u32(options.trackId)];
  if (useBdo) {
    tfhdParts.push(u64(options.baseDataOffsetValue ?? 0));
  }
  const tfhd = makeFullBox('tfhd', 0, tfhdFlags, ...tfhdParts);
  const tfdt = makeFullBox('tfdt', 1, 0, u64(options.baseMediaDecodeTime));

  // trun flags: data_offset (0x01) + sample_duration (0x100) + sample_size (0x200) + sample_flags (0x400)
  const trunFlags = 0x000701;
  const buildTrun = (dataOffset: number) =>
    makeFullBox(
      'trun',
      0,
      trunFlags,
      u32(options.samples.length),
      u32(dataOffset),
      ...options.samples.flatMap((s) => [
        u32(s.duration),
        u32(s.data.byteLength),
        u32(s.isSync ? 0x02000000 : 0x01010000),
      ]),
    );

  // Measure moof size with placeholder data_offset = 0
  const placeholderMoof = makeBox(
    'moof',
    mfhd,
    makeBox('traf', tfhd, tfdt, buildTrun(0)),
  );
  const styp = options.prependStyp
    ? makeBox('styp', asciiBytes('msdh'), u32(0), asciiBytes('msdh'), asciiBytes('msix'))
    : new Uint8Array(0);

  const defaultDataOffset =
    useBdo && options.baseDataOffsetValue === 0 && options.prependStyp
      ? styp.byteLength + placeholderMoof.byteLength + 8
      : placeholderMoof.byteLength + 8;
  const dataOffset = options.trunDataOffsetOverride ?? defaultDataOffset;

  const moof = makeBox('moof', mfhd, makeBox('traf', tfhd, tfdt, buildTrun(dataOffset)));
  const mdat = makeBox('mdat', ...options.samples.map((s) => s.data));

  return concatArrays(styp, moof, mdat);
}

function makeProgressiveMp4(options: {
  kind: 'video' | 'audio';
  trackId: number;
  timescale: number;
  samples: Array<{ data: Uint8Array; duration: number }>;
  width?: number;
  height?: number;
  sampleRate?: number;
  channels?: number;
}): Uint8Array {
  const isVideo = options.kind === 'video';
  const ftyp = makeBox(
    'ftyp',
    asciiBytes('isom'),
    u32(0x00000200),
    asciiBytes('isom'),
    asciiBytes('mp41'),
  );

  const totalDuration = options.samples.reduce((sum, s) => sum + s.duration, 0);
  const mdhd = makeFullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(options.timescale),
    u32(totalDuration),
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
  const sampleEntry = isVideo
    ? makeAvcSampleEntry(options.width ?? 64, options.height ?? 64)
    : makeMp4aSampleEntry(options.sampleRate ?? 48000, options.channels ?? 2);
  const stsd = makeFullBox('stsd', 0, 0, u32(1), sampleEntry);
  const stts = makeFullBox(
    'stts',
    0,
    0,
    u32(options.samples.length),
    ...options.samples.flatMap((s) => [u32(1), u32(s.duration)]),
  );
  const stsc = makeFullBox(
    'stsc',
    0,
    0,
    u32(1),
    u32(1),
    u32(options.samples.length),
    u32(1),
  );
  const stsz = makeFullBox(
    'stsz',
    0,
    0,
    u32(0),
    u32(options.samples.length),
    ...options.samples.map((s) => u32(s.data.byteLength)),
  );

  const buildMoov = (chunkOffset: number) => {
    const stco = makeFullBox('stco', 0, 0, u32(1), u32(chunkOffset));
    const stbl = makeBox('stbl', stsd, stts, stsc, stsz, stco);
    const minf = makeBox('minf', mediaHeader, dinf, stbl);
    const mdia = makeBox('mdia', mdhd, hdlr, minf);
    const tkhd = makeTkhd(
      options.trackId,
      totalDuration,
      isVideo,
      options.width ?? 64,
      options.height ?? 64,
    );
    const trak = makeBox('trak', tkhd, mdia);
    return makeBox('moov', makeMvhd(options.timescale, totalDuration, options.trackId + 1), trak);
  };

  const placeholderMoov = buildMoov(0);
  const mdatPayloadOffset = ftyp.byteLength + placeholderMoov.byteLength + 8;
  const moov = buildMoov(mdatPayloadOffset);
  const mdat = makeBox('mdat', ...options.samples.map((s) => s.data));

  return concatArrays(ftyp, moov, mdat);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('remuxer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('concatRawSegments', () => {
    it('concatenates segments accurately in order', () => {
      const a = new Uint8Array([1, 2, 3]);
      const b = new Uint8Array([4, 5]);
      const c = new Uint8Array([6, 7, 8, 9]);

      const result = concatRawSegments([a, b, c]);

      expect(Array.from(result)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    it('throws a descriptive error when segments array is empty or all segments are empty', () => {
      expect(() => concatRawSegments([])).toThrow(/empty/i);
      expect(() => concatRawSegments([new Uint8Array(0)])).toThrow(/empty/i);
    });
  });

  describe('remuxTsSegmentsToMp4', () => {
    it('remuxes MPEG-TS segments with video and audio into valid MP4 starting with ftyp and containing moov and mdat', () => {
      const seg0 = buildValidTsSegment({ startPts: 90000, includeAudio: true });
      const seg1 = buildValidTsSegment({ startPts: 99000, includeAudio: true });

      const mp4 = remuxTsSegmentsToMp4([seg0, seg1]);
      const topBoxes = parseIsoBoxes(mp4);
      const types = topBoxes.map((b) => b.type);

      expect(types[0]).toBe('ftyp');
      expect(types.filter((t) => t === 'ftyp')).toHaveLength(1);
      expect(types.filter((t) => t === 'moov')).toHaveLength(1);
      expect(types).toContain('moof');
      expect(types).toContain('mdat');

      const parsed = parseWithMp4Box(mp4);
      const info = parsed.getInfo();
      expect(info.hasMoov).toBe(true);
      expect(info.videoTracks).toHaveLength(1);
      expect(info.audioTracks).toHaveLength(1);
      expect(info.videoTracks[0].nb_samples).toBe(4);
      expect(info.audioTracks[0].nb_samples).toBe(4);
      expect(info.videoTracks[0].video?.width).toBe(64);
      expect(info.videoTracks[0].video?.height).toBe(64);
    });

    it('remuxes video-only MPEG-TS segment into MP4 with one video track', () => {
      const seg0 = buildValidTsSegment({ startPts: 0, includeAudio: false });

      const mp4 = remuxTsSegmentsToMp4([seg0]);
      const parsed = parseWithMp4Box(mp4);
      const info = parsed.getInfo();

      expect(info.hasMoov).toBe(true);
      expect(info.tracks).toHaveLength(1);
      expect(info.videoTracks).toHaveLength(1);
      expect(info.videoTracks[0].nb_samples).toBe(2);
      expect(info.audioTracks).toHaveLength(0);
    });

    it('throws a descriptive error on empty segment arrays or non-TS input', () => {
      expect(() => remuxTsSegmentsToMp4([])).toThrow(/empty/i);
      expect(() => remuxTsSegmentsToMp4([new Uint8Array(0)])).toThrow(/empty/i);
      expect(() => remuxTsSegmentsToMp4([new Uint8Array([1, 2, 3, 4])])).toThrow(
        /remux|TS|media/i,
      );
    });

    it('merges separate video and audio initSegments via mergeFmp4TracksToMp4 when mux.js emits separate video and audio data events', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
        width: 1280,
        height: 720,
      });
      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
        sampleRate: 48000,
        channels: 2,
      });
      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x65, 0x11, 0x22]);
      const aSample = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
      const videoData = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample, duration: 3000, isSync: true }],
      });
      const audioData = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: aSample, duration: 1024, isSync: true }],
      });

      const runWithEvents = (
        events: Array<{ type: 'video' | 'audio'; initSegment: Uint8Array; data: Uint8Array }>,
      ) => {
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        vi.spyOn(muxjs.mp4, 'Transmuxer').mockImplementation(function () {
          return {
            on(ev: string, cb: (event: unknown) => void) {
              const list = listeners.get(ev) ?? [];
              list.push(cb);
              listeners.set(ev, list);
            },
            off() {},
            push() {},
            flush() {
              for (const event of events) {
                for (const cb of listeners.get('data') ?? []) {
                  cb(event);
                }
              }
            },
            dispose() {},
          } as unknown as InstanceType<typeof muxjs.mp4.Transmuxer>;
        });

        const mp4 = remuxTsSegmentsToMp4([new Uint8Array([0x47, 0x40, 0x00, 0x10])]);
        const parsed = parseWithMp4Box(mp4);
        const info = parsed.getInfo();
        expect(info.hasMoov).toBe(true);
        expect(parsed.moov.traks.map((t) => t.tkhd.track_id)).toEqual([1, 2]);
        expect(info.videoTracks).toHaveLength(1);
        expect(info.audioTracks).toHaveLength(1);
        expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample));
        expect(Array.from(parsed.getTrackSample(2, 0).data ?? [])).toEqual(Array.from(aSample));
      };

      runWithEvents([
        { type: 'video', initSegment: videoInit, data: videoData },
        { type: 'audio', initSegment: audioInit, data: audioData },
      ]);

      vi.restoreAllMocks();

      runWithEvents([
        { type: 'audio', initSegment: audioInit, data: audioData },
        { type: 'video', initSegment: videoInit, data: videoData },
      ]);
    });
  });

  describe('mergeFmp4TracksToMp4', () => {
    it('throws a descriptive error when both video and audio segments are empty', () => {
      expect(() =>
        mergeFmp4TracksToMp4({ videoSegments: [], audioSegments: [] }),
      ).toThrow(/empty/i);
      expect(() =>
        mergeFmp4TracksToMp4({
          videoSegments: [new Uint8Array(0)],
          audioSegments: [],
        }),
      ).toThrow(/empty/i);
    });

    it('produces a valid single-track MP4 when only video or only audio is provided', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
        width: 64,
        height: 64,
      });
      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0xaa, 0xbb, 0xcc]);
      const videoSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample, duration: 3000, isSync: true }],
      });

      const videoOnly = mergeFmp4TracksToMp4({
        videoInit,
        videoSegments: [videoSeg],
        audioSegments: [],
      });

      const parsedVideo = parseWithMp4Box(videoOnly);
      expect(parsedVideo.moov.traks).toHaveLength(1);
      expect(parsedVideo.getInfo().videoTracks).toHaveLength(1);
      expect(parsedVideo.getInfo().audioTracks).toHaveLength(0);
      expect(Array.from(parsedVideo.getTrackSample(1, 0).data ?? [])).toEqual(
        Array.from(vSample),
      );

      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
        sampleRate: 48000,
        channels: 2,
      });
      const aSample = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      const audioSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: aSample, duration: 1024, isSync: true }],
      });

      const audioOnly = mergeFmp4TracksToMp4({
        videoSegments: [],
        audioInit,
        audioSegments: [audioSeg],
      });

      const parsedAudio = parseWithMp4Box(audioOnly);
      expect(parsedAudio.moov.traks).toHaveLength(1);
      expect(parsedAudio.getInfo().audioTracks).toHaveLength(1);
      expect(parsedAudio.getInfo().videoTracks).toHaveLength(0);
      expect(Array.from(parsedAudio.getTrackSample(1, 0).data ?? [])).toEqual(
        Array.from(aSample),
      );
    });

    it('merges dual-track fMP4 (both originally track_ID 1) into a single MP4 with distinct track IDs 1 and 2 and matching tfhd track_ids', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
        width: 1280,
        height: 720,
      });
      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1, // Deliberately collides with video track_ID = 1
        timescale: 48000,
        sampleRate: 48000,
        channels: 2,
      });

      const vSample0 = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x65, 0x11, 0x22]);
      const vSample1 = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x41, 0x33, 0x44]);
      const aSample0 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
      const aSample1 = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55]);
      const aSample2 = new Uint8Array([0x66, 0x77, 0x88, 0x99, 0x00]);

      const videoSeg0 = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0, // 0.0s @ 90kHz
        samples: [{ data: vSample0, duration: 90000, isSync: true }],
      });
      const videoSeg1 = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 2,
        baseMediaDecodeTime: 90000, // 1.0s @ 90kHz
        samples: [{ data: vSample1, duration: 90000, isSync: false }],
      });
      const audioSeg0 = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0, // 0.0s @ 48kHz
        samples: [{ data: aSample0, duration: 24000, isSync: true }],
      });
      const audioSeg1 = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 2,
        baseMediaDecodeTime: 24000, // 0.5s @ 48kHz
        samples: [{ data: aSample1, duration: 24000, isSync: true }],
      });
      const audioSeg2 = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 3,
        baseMediaDecodeTime: 48000, // 1.0s @ 48kHz
        samples: [{ data: aSample2, duration: 24000, isSync: true }],
      });

      const merged = mergeFmp4TracksToMp4({
        videoInit,
        videoSegments: [videoSeg0, videoSeg1],
        audioInit,
        audioSegments: [audioSeg0, audioSeg1, audioSeg2],
      });

      // Verify top-level box structure via ISO-BMFF box walking
      const topBoxes = parseIsoBoxes(merged);
      expect(topBoxes[0].type).toBe('ftyp');
      expect(topBoxes.filter((b) => b.type === 'moov')).toHaveLength(1);

      const moofTrackIds: number[] = [];
      const seqNumbers: number[] = [];
      for (const box of topBoxes) {
        if (box.type === 'moof') {
          const children = parseIsoBoxes(box.payload);
          const mfhd = children.find((c) => c.type === 'mfhd');
          const traf = children.find((c) => c.type === 'traf');
          expect(mfhd).toBeDefined();
          expect(traf).toBeDefined();
          seqNumbers.push(
            new DataView(mfhd!.payload.buffer, mfhd!.payload.byteOffset, mfhd!.payload.byteLength).getUint32(4, false),
          );
          const tfhd = parseIsoBoxes(traf!.payload).find((c) => c.type === 'tfhd');
          expect(tfhd).toBeDefined();
          moofTrackIds.push(
            new DataView(tfhd!.payload.buffer, tfhd!.payload.byteOffset, tfhd!.payload.byteLength).getUint32(4, false),
          );
        }
      }
      expect(seqNumbers).toEqual([1, 2, 3, 4, 5]);
      // Interleaved chronologically: V(0s), A(0s), A(0.5s), V(1s), A(1s)
      expect(moofTrackIds).toEqual([1, 2, 2, 1, 2]);

      // Verify full parseability & exact sample extraction via mp4box
      const parsed = parseWithMp4Box(merged);
      const info = parsed.getInfo();
      expect(info.hasMoov).toBe(true);
      expect(parsed.moov.mvhd.next_track_id).toBeGreaterThanOrEqual(3);
      expect(parsed.moov.traks).toHaveLength(2);
      expect(parsed.moov.traks.map((t) => t.tkhd.track_id)).toEqual([1, 2]);
      expect(parsed.moov.mvex?.trexs.map((t) => t.track_id)).toEqual([1, 2]);
      expect(info.videoTracks).toHaveLength(1);
      expect(info.audioTracks).toHaveLength(1);
      expect(info.videoTracks[0].id).toBe(1);
      expect(info.audioTracks[0].id).toBe(2);
      expect(info.videoTracks[0].video?.width).toBe(1280);
      expect(info.videoTracks[0].video?.height).toBe(720);
      expect(info.audioTracks[0].audio?.sample_rate).toBe(48000);

      expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample0));
      expect(Array.from(parsed.getTrackSample(1, 1).data ?? [])).toEqual(Array.from(vSample1));
      expect(Array.from(parsed.getTrackSample(2, 0).data ?? [])).toEqual(Array.from(aSample0));
      expect(Array.from(parsed.getTrackSample(2, 1).data ?? [])).toEqual(Array.from(aSample1));
      expect(Array.from(parsed.getTrackSample(2, 2).data ?? [])).toEqual(Array.from(aSample2));
    });

    it('handles segments with styp boxes and tfhd base_data_offset_present flag accurately', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
      });
      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
      });

      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x65, 0x99]);
      const aSample = new Uint8Array([0x77, 0x88, 0x99]);

      const videoSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample, duration: 3000, isSync: true }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 0,
        prependStyp: true,
      });
      const audioSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: aSample, duration: 1024, isSync: true }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 999999, // arbitrary stale offset from original file
        prependStyp: true,
      });

      const merged = mergeFmp4TracksToMp4({
        videoInit,
        videoSegments: [videoSeg],
        audioInit,
        audioSegments: [audioSeg],
      });

      const parsed = parseWithMp4Box(merged);
      expect(parsed.moov.traks.map((t) => t.tkhd.track_id)).toEqual([1, 2]);
      expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample));
      expect(Array.from(parsed.getTrackSample(2, 0).data ?? [])).toEqual(Array.from(aSample));
    });

    it('merges non-fragmented progressive MP4 tracks (e.g., DASH SegmentBase without separate init) into valid dual-track MP4', () => {
      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x65, 0x01, 0x02]);
      const aSample = new Uint8Array([0x55, 0x66, 0x77, 0x88]);

      const videoMp4 = makeProgressiveMp4({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
        width: 640,
        height: 360,
        samples: [{ data: vSample, duration: 3000 }],
      });
      const audioMp4 = makeProgressiveMp4({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
        sampleRate: 48000,
        channels: 2,
        samples: [{ data: aSample, duration: 1024 }],
      });

      const merged = mergeFmp4TracksToMp4({
        videoSegments: [videoMp4],
        audioSegments: [audioMp4],
      });

      const parsed = parseWithMp4Box(merged);
      const info = parsed.getInfo();
      expect(info.hasMoov).toBe(true);
      expect(parsed.moov.traks.map((t) => t.tkhd.track_id)).toEqual([1, 2]);
      expect(info.videoTracks).toHaveLength(1);
      expect(info.audioTracks).toHaveLength(1);
      expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample));
      expect(Array.from(parsed.getTrackSample(2, 0).data ?? [])).toEqual(Array.from(aSample));
    });

    it('normalizes single-track fMP4 (strips duplicate moov/ftyp, fixes base_data_offset, rejects missing moov)', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
        width: 64,
        height: 64,
      });
      const vSample0 = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x65, 0x10, 0x20]);
      const vSample1 = new Uint8Array([0x00, 0x00, 0x00, 0x03, 0x41, 0x30, 0x40]);

      // Self-initializing segments where each segment carries ftyp+moov and base_data_offset=0
      const seg0Media = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample0, duration: 3000, isSync: true }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 0,
      });
      const seg1Media = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1, // duplicate sequence number across standalone segments
        baseMediaDecodeTime: 3000,
        samples: [{ data: vSample1, duration: 3000, isSync: false }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 0,
      });

      const selfInitSeg0 = concatArrays(videoInit, seg0Media);
      const selfInitSeg1 = concatArrays(videoInit, seg1Media);

      const normalized = mergeFmp4TracksToMp4({
        videoSegments: [selfInitSeg0, selfInitSeg1],
        audioSegments: [],
      });

      const topBoxes = parseIsoBoxes(normalized);
      expect(topBoxes.filter((b) => b.type === 'ftyp')).toHaveLength(1);
      expect(topBoxes.filter((b) => b.type === 'moov')).toHaveLength(1);

      const parsed = parseWithMp4Box(normalized);
      expect(parsed.moov.traks).toHaveLength(1);
      expect(parsed.getInfo().videoTracks[0].nb_samples).toBe(2);
      expect(Array.from(parsed.getTrackSample(1, 0).data ?? [])).toEqual(Array.from(vSample0));
      expect(Array.from(parsed.getTrackSample(1, 1).data ?? [])).toEqual(Array.from(vSample1));

      // Missing moov on headless single-track media segments throws a descriptive error
      expect(() =>
        mergeFmp4TracksToMp4({
          videoSegments: [seg0Media],
          audioSegments: [],
        }),
      ).toThrow(/moov/i);

      expect(() =>
        mergeFmp4TracksToMp4({
          videoSegments: [],
          audioSegments: [seg0Media],
        }),
      ).toThrow(/moov/i);
    });

    it('handles mdat-relative tfhd.base_data_offset with trun.data_offset = 8 in single and dual-track merges', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
      });
      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
      });

      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0xca, 0xfe, 0xba]);
      const aSample = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a]);

      // Encoder pointed base_data_offset to mdat box start and trun.data_offset to 8 (mdatHeaderSize)
      const videoSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample, duration: 3000, isSync: true }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 5000,
        trunDataOffsetOverride: 8,
      });
      const audioSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: aSample, duration: 1024, isSync: true }],
        useBaseDataOffset: true,
        baseDataOffsetValue: 8000,
        trunDataOffsetOverride: 8,
      });

      const singleVideo = mergeFmp4TracksToMp4({
        videoInit,
        videoSegments: [videoSeg],
        audioSegments: [],
      });
      const parsedSingle = parseWithMp4Box(singleVideo);
      expect(Array.from(parsedSingle.getTrackSample(1, 0).data ?? [])).toEqual(
        Array.from(vSample),
      );

      const dual = mergeFmp4TracksToMp4({
        videoInit,
        videoSegments: [videoSeg],
        audioInit,
        audioSegments: [audioSeg],
      });
      const parsedDual = parseWithMp4Box(dual);
      expect(parsedDual.moov.traks.map((t) => t.tkhd.track_id)).toEqual([1, 2]);
      expect(Array.from(parsedDual.getTrackSample(1, 0).data ?? [])).toEqual(
        Array.from(vSample),
      );
      expect(Array.from(parsedDual.getTrackSample(2, 0).data ?? [])).toEqual(
        Array.from(aSample),
      );
    });

    it('emits unconcatenated chunk arrays from remuxTsSegmentsToMp4Chunks and mergeFmp4TracksToMp4Chunks matching full MP4 bytes', () => {
      const videoInit = makeFmp4InitSegment({
        kind: 'video',
        trackId: 1,
        timescale: 90000,
      });
      const audioInit = makeFmp4InitSegment({
        kind: 'audio',
        trackId: 1,
        timescale: 48000,
      });
      const vSample = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x65, 0xaa, 0xbb, 0xcc]);
      const aSample = new Uint8Array([0x12, 0x34, 0x56]);
      const videoSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: vSample, duration: 3000, isSync: true }],
      });
      const audioSeg = makeFmp4MediaSegment({
        trackId: 1,
        sequenceNumber: 1,
        baseMediaDecodeTime: 0,
        samples: [{ data: aSample, duration: 1024, isSync: true }],
      });

      const chunks = mergeFmp4TracksToMp4Chunks({
        videoInit,
        videoSegments: [videoSeg],
        audioInit,
        audioSegments: [audioSeg],
      });
      expect(chunks.length).toBeGreaterThanOrEqual(4);
      expect(concatRawSegments(chunks)).toEqual(
        mergeFmp4TracksToMp4({
          videoInit,
          videoSegments: [videoSeg],
          audioInit,
          audioSegments: [audioSeg],
        }),
      );

      const tsSeg = buildValidTsSegment({ startPts: 0, includeAudio: true });
      const tsChunks = remuxTsSegmentsToMp4Chunks([tsSeg]);
      expect(tsChunks.length).toBeGreaterThanOrEqual(2);
      expect(concatRawSegments(tsChunks)).toEqual(remuxTsSegmentsToMp4([tsSeg]));
    });
  });
});
