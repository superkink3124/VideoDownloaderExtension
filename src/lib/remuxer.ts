import { createFile, MP4BoxBuffer } from 'mp4box';
import muxjs from 'mux.js';

export interface MergeFmp4Input {
  videoInit?: Uint8Array;
  videoSegments: Uint8Array[];
  audioInit?: Uint8Array;
  audioSegments: Uint8Array[];
}

interface IsoBox {
  type: string;
  offset: number;
  headerSize: number;
  size: number;
  payload: Uint8Array;
  raw: Uint8Array;
}

interface ParsedFragment {
  moof: Uint8Array;
  mdat: Uint8Array;
  moofOffsetInSegment: number;
  gapBeforeMdat: number;
  mdatHeaderSize: number;
  baseMediaDecodeTime: number;
}

interface PreparedTrack {
  ftyp?: Uint8Array;
  moov: Uint8Array;
  trackId: number;
  timescale: number;
  fragments: ParsedFragment[];
}

interface OutputFragment {
  trackId: number;
  timeSeconds: number;
  moof: Uint8Array;
  mdat: Uint8Array;
  moofOffsetInSegment: number;
  gapBeforeMdat: number;
  mdatHeaderSize: number;
}

const UINT32_MAX = 0xffffffff;
const TWO_POW_32 = 0x100000000;
const TFHD_FLAG_BASE_DATA_OFFSET = 0x000001;
const TFHD_FLAG_DEFAULT_BASE_IS_MOOF = 0x020000;
const TRUN_FLAG_DATA_OFFSET = 0x000001;
const VIDEO_TRACK_ID = 1;
const AUDIO_TRACK_ID = 2;

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

function readUint64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * TWO_POW_32 + lo;
}

function writeUint64(view: DataView, offset: number, value: number): void {
  const hi = Math.floor(value / TWO_POW_32) >>> 0;
  const lo = value >>> 0;
  view.setUint32(offset, hi, false);
  view.setUint32(offset + 4, lo, false);
}

function parseBoxes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.byteLength,
): IsoBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: IsoBox[] = [];
  let cursor = start;

  while (cursor + 8 <= end) {
    const size32 = view.getUint32(cursor, false);
    const type = readAscii(bytes, cursor + 4, 4);
    let headerSize = 8;
    let size = size32;

    if (size32 === 1) {
      if (cursor + 16 > end) {
        break;
      }
      size = readUint64(view, cursor + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - cursor;
    }

    if (type === 'uuid') {
      headerSize += 16;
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

function makeBox(type: string, payloads: Uint8Array[]): Uint8Array {
  let payloadLength = 0;
  for (const part of payloads) {
    payloadLength += part.byteLength;
  }

  const out = new Uint8Array(8 + payloadLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }

  let offset = 8;
  for (const part of payloads) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function cloneBox(box: IsoBox): Uint8Array {
  return new Uint8Array(box.raw);
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Concatenates raw segment buffers into a single contiguous Uint8Array.
 * Throws if the input list has no non-empty bytes.
 */
export function concatRawSegments(segments: Uint8Array[]): Uint8Array {
  const nonEmpty = segments.filter((seg) => seg.byteLength > 0);
  if (nonEmpty.length === 0) {
    throw new Error('Cannot concatenate raw segments: segments array is empty.');
  }

  let totalLength = 0;
  for (const seg of nonEmpty) {
    totalLength += seg.byteLength;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const seg of nonEmpty) {
    result.set(seg, offset);
    offset += seg.byteLength;
  }
  return result;
}

function getTrakHandlerType(trakPayload: Uint8Array): string | undefined {
  const mdia = parseBoxes(trakPayload).find((b) => b.type === 'mdia');
  if (!mdia) return undefined;
  const hdlr = parseBoxes(mdia.payload).find((b) => b.type === 'hdlr');
  if (!hdlr || hdlr.payload.byteLength < 12) return undefined;
  return readAscii(hdlr.payload, 8, 4);
}

function readMoofTrackId(moofPayload: Uint8Array): number | undefined {
  const traf = parseBoxes(moofPayload).find((b) => b.type === 'traf');
  if (!traf) return undefined;
  const tfhd = parseBoxes(traf.payload).find((b) => b.type === 'tfhd');
  if (!tfhd || tfhd.payload.byteLength < 8) return undefined;
  return new DataView(
    tfhd.payload.buffer,
    tfhd.payload.byteOffset,
    tfhd.payload.byteLength,
  ).getUint32(4, false);
}

function extractSingleTrackInit(
  combinedInit: Uint8Array,
  targetHandler: 'vide' | 'soun',
): { init?: Uint8Array; trackId?: number } {
  const top = parseBoxes(combinedInit);
  const ftyp = top.find((b) => b.type === 'ftyp');
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return {};

  const moovChildren = parseBoxes(moov.payload);
  const mvhd = moovChildren.find((b) => b.type === 'mvhd');
  const matchingTrak = moovChildren.find(
    (b) => b.type === 'trak' && getTrakHandlerType(b.payload) === targetHandler,
  );
  if (!mvhd || !matchingTrak) return {};

  const trackId = readTkhdTrackId(matchingTrak.payload);
  const mvex = moovChildren.find((b) => b.type === 'mvex');
  const mvexChildren = mvex ? parseBoxes(mvex.payload) : [];
  const mehd = mvexChildren.find((b) => b.type === 'mehd');
  const matchingTrex = mvexChildren.find(
    (b) =>
      b.type === 'trex' &&
      b.payload.byteLength >= 8 &&
      new DataView(b.payload.buffer, b.payload.byteOffset, b.payload.byteLength).getUint32(
        4,
        false,
      ) === trackId,
  );

  const singleMvex = makeBox('mvex', [
    ...(mehd ? [cloneBox(mehd)] : []),
    rewriteTrex(matchingTrex, trackId),
  ]);
  const singleMoov = makeBox('moov', [
    cloneBox(mvhd),
    cloneBox(matchingTrak),
    singleMvex,
  ]);

  return {
    trackId,
    init: ftyp ? concatRawSegments([cloneBox(ftyp), singleMoov]) : singleMoov,
  };
}

/**
 * Remuxes MPEG-TS segments (H.264 video and/or ADTS AAC audio) into an array
 * of ISO-BMFF MP4 chunks using mux.js without allocating one giant contiguous buffer.
 */
export function remuxTsSegmentsToMp4Chunks(segments: Uint8Array[]): Uint8Array[] {
  const nonEmpty = segments.filter((seg) => seg.byteLength > 0);
  if (nonEmpty.length === 0) {
    throw new Error('Cannot remux MPEG-TS segments: segments array is empty.');
  }

  const transmuxer = new muxjs.mp4.Transmuxer({
    keepOriginalTimestamps: false,
  });

  let combinedInitSegment: Uint8Array | undefined;
  const combinedChunks: Uint8Array[] = [];
  let videoInitSegment: Uint8Array | undefined;
  const videoChunks: Uint8Array[] = [];
  let audioInitSegment: Uint8Array | undefined;
  const audioChunks: Uint8Array[] = [];

  transmuxer.on('data', (event) => {
    const hasInit = Boolean(event.initSegment && event.initSegment.byteLength > 0);
    const hasData = Boolean(event.data && event.data.byteLength > 0);

    if (event.type === 'video') {
      if (!videoInitSegment && hasInit) {
        videoInitSegment = new Uint8Array(event.initSegment);
      }
      if (hasData) {
        videoChunks.push(new Uint8Array(event.data));
      }
    } else if (event.type === 'audio') {
      if (!audioInitSegment && hasInit) {
        audioInitSegment = new Uint8Array(event.initSegment);
      }
      if (hasData) {
        audioChunks.push(new Uint8Array(event.data));
      }
    } else {
      if (!combinedInitSegment && hasInit) {
        combinedInitSegment = new Uint8Array(event.initSegment);
      }
      if (hasData) {
        combinedChunks.push(new Uint8Array(event.data));
      }
    }
  });

  try {
    for (const seg of nonEmpty) {
      transmuxer.push(seg);
    }
    transmuxer.flush();
  } finally {
    transmuxer.dispose();
  }

  const hasCombined = combinedChunks.length > 0;
  const hasSeparateVideo = videoChunks.length > 0;
  const hasSeparateAudio = audioChunks.length > 0;

  if (hasCombined && !hasSeparateVideo && !hasSeparateAudio) {
    if (!combinedInitSegment) {
      throw new Error(
        'Failed to remux MPEG-TS segments: no valid media tracks or frames produced.',
      );
    }
    return [combinedInitSegment, ...combinedChunks];
  }

  if (hasCombined) {
    if (!combinedInitSegment) {
      throw new Error(
        'Failed to remux MPEG-TS segments: missing combined initialization segment.',
      );
    }
    const vInfo = extractSingleTrackInit(combinedInitSegment, 'vide');
    const aInfo = extractSingleTrackInit(combinedInitSegment, 'soun');
    if (!videoInitSegment && vInfo.init) {
      videoInitSegment = vInfo.init;
    }
    if (!audioInitSegment && aInfo.init) {
      audioInitSegment = aInfo.init;
    }
    for (const chunk of combinedChunks) {
      const boxes = parseBoxes(chunk);
      let pendingMoof: IsoBox | undefined;
      for (const box of boxes) {
        if (box.type === 'moof') {
          pendingMoof = box;
        } else if (box.type === 'mdat' && pendingMoof) {
          const fragBytes = concatRawSegments([cloneBox(pendingMoof), cloneBox(box)]);
          const tid = readMoofTrackId(pendingMoof.payload);
          if (tid !== undefined && tid === vInfo.trackId) {
            videoChunks.push(fragBytes);
          } else if (tid !== undefined && tid === aInfo.trackId) {
            audioChunks.push(fragBytes);
          }
          pendingMoof = undefined;
        }
      }
    }
  }

  const hasVideo = videoChunks.length > 0;
  const hasAudio = audioChunks.length > 0;

  if (hasVideo && hasAudio) {
    if (!videoInitSegment || !audioInitSegment) {
      throw new Error(
        'Failed to remux MPEG-TS segments: missing initialization segment for video or audio track.',
      );
    }
    return mergeFmp4TracksToMp4Chunks({
      videoInit: videoInitSegment,
      videoSegments: videoChunks,
      audioInit: audioInitSegment,
      audioSegments: audioChunks,
    });
  }

  if (hasVideo && videoInitSegment) {
    return [videoInitSegment, ...videoChunks];
  }

  if (hasAudio && audioInitSegment) {
    return [audioInitSegment, ...audioChunks];
  }

  throw new Error(
    'Failed to remux MPEG-TS segments: no valid media tracks or frames produced.',
  );
}

/**
 * Remuxes MPEG-TS segments (H.264 video and/or ADTS AAC audio) into a single
 * ISO-BMFF MP4 container using mux.js without any remote calls or eval.
 */
export function remuxTsSegmentsToMp4(segments: Uint8Array[]): Uint8Array {
  return concatRawSegments(remuxTsSegmentsToMp4Chunks(segments));
}

function readTkhdTrackId(trakPayload: Uint8Array): number {
  const tkhd = parseBoxes(trakPayload).find((b) => b.type === 'tkhd');
  if (!tkhd || tkhd.payload.byteLength < 20) return 1;
  const view = new DataView(
    tkhd.payload.buffer,
    tkhd.payload.byteOffset,
    tkhd.payload.byteLength,
  );
  const version = tkhd.payload[0];
  const idOffset = version === 1 ? 20 : 12;
  if (idOffset + 4 > tkhd.payload.byteLength) return 1;
  const id = view.getUint32(idOffset, false);
  return id > 0 ? id : 1;
}

function readMdhdTimescale(trakPayload: Uint8Array): number {
  const trakChildren = parseBoxes(trakPayload);
  const mdia = trakChildren.find((b) => b.type === 'mdia');
  if (!mdia) return 1;
  const mdhd = parseBoxes(mdia.payload).find((b) => b.type === 'mdhd');
  if (!mdhd || mdhd.payload.byteLength < 20) return 1;

  const view = new DataView(
    mdhd.payload.buffer,
    mdhd.payload.byteOffset,
    mdhd.payload.byteLength,
  );
  const version = mdhd.payload[0];
  const timescaleOffset = version === 1 ? 20 : 12;
  if (timescaleOffset + 4 > mdhd.payload.byteLength) return 1;
  const timescale = view.getUint32(timescaleOffset, false);
  return timescale > 0 ? timescale : 1;
}

function readMvhdInfo(mvhdBox: IsoBox): { timescale: number; duration: number } {
  const p = mvhdBox.payload;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const version = p[0];
  if (version === 1 && p.byteLength >= 32) {
    return {
      timescale: view.getUint32(20, false) || 1,
      duration: readUint64(view, 24),
    };
  }
  if (p.byteLength >= 20) {
    return {
      timescale: view.getUint32(12, false) || 1,
      duration: view.getUint32(16, false),
    };
  }
  return { timescale: 1, duration: 0 };
}

function rewriteMvhd(
  mvhdBox: IsoBox,
  nextTrackId: number,
  overrideDuration?: number,
): Uint8Array {
  const out = cloneBox(mvhdBox);
  const view = new DataView(out.buffer);
  const version = out[mvhdBox.headerSize];

  if (version === 1 && out.byteLength >= mvhdBox.headerSize + 112) {
    if (overrideDuration !== undefined) {
      writeUint64(view, mvhdBox.headerSize + 24, overrideDuration);
    }
    view.setUint32(mvhdBox.headerSize + 108, nextTrackId >>> 0, false);
  } else if (out.byteLength >= mvhdBox.headerSize + 100) {
    if (overrideDuration !== undefined) {
      view.setUint32(
        mvhdBox.headerSize + 16,
        Math.min(overrideDuration, UINT32_MAX) >>> 0,
        false,
      );
    }
    view.setUint32(mvhdBox.headerSize + 96, nextTrackId >>> 0, false);
  }

  return out;
}

function rewriteTkhd(
  tkhdBox: IsoBox,
  newTrackId: number,
  sourceTimescale: number,
  targetTimescale: number,
): Uint8Array {
  const out = cloneBox(tkhdBox);
  const view = new DataView(out.buffer);
  const version = out[tkhdBox.headerSize];

  if (version === 1 && out.byteLength >= tkhdBox.headerSize + 36) {
    view.setUint32(tkhdBox.headerSize + 20, newTrackId >>> 0, false);
    if (sourceTimescale > 0 && targetTimescale > 0 && sourceTimescale !== targetTimescale) {
      const dur = readUint64(view, tkhdBox.headerSize + 28);
      if (dur > 0 && dur !== UINT32_MAX) {
        writeUint64(
          view,
          tkhdBox.headerSize + 28,
          Math.round((dur * targetTimescale) / sourceTimescale),
        );
      }
    }
  } else if (out.byteLength >= tkhdBox.headerSize + 24) {
    view.setUint32(tkhdBox.headerSize + 12, newTrackId >>> 0, false);
    if (sourceTimescale > 0 && targetTimescale > 0 && sourceTimescale !== targetTimescale) {
      const dur = view.getUint32(tkhdBox.headerSize + 20, false);
      if (dur > 0 && dur !== UINT32_MAX) {
        view.setUint32(
          tkhdBox.headerSize + 20,
          Math.round((dur * targetTimescale) / sourceTimescale) >>> 0,
          false,
        );
      }
    }
  }

  return out;
}

function rewriteEdtsIfNeeded(
  edtsBox: IsoBox,
  sourceTimescale: number,
  targetTimescale: number,
): Uint8Array {
  if (sourceTimescale <= 0 || targetTimescale <= 0 || sourceTimescale === targetTimescale) {
    return cloneBox(edtsBox);
  }

  const children = parseBoxes(edtsBox.payload).map((child) => {
    if (child.type !== 'elst' || child.payload.byteLength < 8) {
      return cloneBox(child);
    }
    const out = cloneBox(child);
    const view = new DataView(out.buffer);
    const version = out[child.headerSize];
    const entryCount = view.getUint32(child.headerSize + 4, false);
    const entrySize = version === 1 ? 20 : 12;
    let cursor = child.headerSize + 8;

    for (let i = 0; i < entryCount && cursor + entrySize <= out.byteLength; i++) {
      if (version === 1) {
        const segDur = readUint64(view, cursor);
        if (segDur > 0) {
          writeUint64(
            view,
            cursor,
            Math.round((segDur * targetTimescale) / sourceTimescale),
          );
        }
      } else {
        const segDur = view.getUint32(cursor, false);
        if (segDur > 0) {
          view.setUint32(
            cursor,
            Math.round((segDur * targetTimescale) / sourceTimescale) >>> 0,
            false,
          );
        }
      }
      cursor += entrySize;
    }
    return out;
  });

  return makeBox('edts', children);
}

function rewriteTrak(
  trakBox: IsoBox,
  newTrackId: number,
  sourceMovieTimescale: number,
  targetMovieTimescale: number,
): Uint8Array {
  const children = parseBoxes(trakBox.payload).map((child) => {
    if (child.type === 'tkhd') {
      return rewriteTkhd(child, newTrackId, sourceMovieTimescale, targetMovieTimescale);
    }
    if (child.type === 'edts') {
      return rewriteEdtsIfNeeded(child, sourceMovieTimescale, targetMovieTimescale);
    }
    return cloneBox(child);
  });
  return makeBox('trak', children);
}

function rewriteTrex(trexBox: IsoBox | undefined, newTrackId: number): Uint8Array {
  if (!trexBox || trexBox.payload.byteLength < 24) {
    const payload = new Uint8Array(24);
    new DataView(payload.buffer).setUint32(4, newTrackId >>> 0, false);
    new DataView(payload.buffer).setUint32(8, 1, false);
    return makeBox('trex', [payload]);
  }
  const out = cloneBox(trexBox);
  new DataView(out.buffer).setUint32(trexBox.headerSize + 4, newTrackId >>> 0, false);
  return out;
}

function readMehdDuration(mehdBox: IsoBox): number {
  const p = mehdBox.payload;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const version = p[0];
  if (version === 1 && p.byteLength >= 12) {
    return readUint64(view, 4);
  }
  if (p.byteLength >= 8) {
    return view.getUint32(4, false);
  }
  return 0;
}

function readTfdtTime(moofBytes: Uint8Array): number {
  const moofBoxes = parseBoxes(moofBytes);
  if (moofBoxes.length === 0) return 0;
  const traf = parseBoxes(moofBoxes[0].payload).find((b) => b.type === 'traf');
  if (!traf) return 0;
  const tfdt = parseBoxes(traf.payload).find((b) => b.type === 'tfdt');
  if (!tfdt || tfdt.payload.byteLength < 8) return 0;

  const p = tfdt.payload;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const version = p[0];
  if (version === 1 && p.byteLength >= 12) {
    return readUint64(view, 4);
  }
  return view.getUint32(4, false);
}

function extractFragmentsFromSegments(segments: Uint8Array[]): {
  ftyp?: Uint8Array;
  moov?: Uint8Array;
  fragments: ParsedFragment[];
} {
  let ftyp: Uint8Array | undefined;
  let moov: Uint8Array | undefined;
  const fragments: ParsedFragment[] = [];

  for (const segment of segments) {
    const boxes = parseBoxes(segment);
    let pendingMoof: IsoBox | undefined;

    for (const box of boxes) {
      if (box.type === 'ftyp' && !ftyp) {
        ftyp = cloneBox(box);
      } else if (box.type === 'moov' && !moov) {
        moov = cloneBox(box);
      } else if (box.type === 'moof') {
        pendingMoof = box;
      } else if (box.type === 'mdat' && pendingMoof) {
        fragments.push({
          moof: cloneBox(pendingMoof),
          mdat: cloneBox(box),
          moofOffsetInSegment: pendingMoof.offset,
          gapBeforeMdat: Math.max(
            0,
            box.offset - (pendingMoof.offset + pendingMoof.size),
          ),
          mdatHeaderSize: box.headerSize,
          baseMediaDecodeTime: readTfdtTime(pendingMoof.raw),
        });
        pendingMoof = undefined;
      }
    }
  }

  return { ftyp, moov, fragments };
}

function fragmentProgressiveTrackWithMp4Box(
  trackBytes: Uint8Array,
  trackLabel: 'video' | 'audio',
): { init: Uint8Array; segments: Uint8Array[] } {
  const iso = createFile(true);
  let initSegment: Uint8Array | undefined;
  const fragmentBuffers: Uint8Array[] = [];
  let parseError: string | undefined;

  iso.onError = (_module, msg) => {
    parseError = msg;
  };

  iso.onReady = (info) => {
    const preferred =
      trackLabel === 'video' ? info.videoTracks[0] : info.audioTracks[0];
    const track = preferred ?? info.tracks[0];
    if (!track) {
      parseError = `No media track found in ${trackLabel} MP4.`;
      return;
    }
    iso.setSegmentOptions(track.id, null, {
      nbSamples: 1000,
      rapAlignement: true,
    });
    const segInit = iso.initializeSegmentation('per-track');
    if (segInit.length > 0) {
      initSegment = new Uint8Array(segInit[0].buffer);
    }
    iso.start();
  };

  iso.onSegment = (_id, _user, buffer) => {
    if (buffer.byteLength > 0) {
      fragmentBuffers.push(new Uint8Array(buffer));
    }
  };

  const mp4Buf = MP4BoxBuffer.fromArrayBuffer(toArrayBufferCopy(trackBytes), 0);
  iso.appendBuffer(mp4Buf, true);
  iso.flush();

  if (parseError) {
    throw new Error(`Failed to parse ${trackLabel} MP4: ${parseError}`);
  }
  if (!initSegment || fragmentBuffers.length === 0) {
    throw new Error(
      `Failed to fragment ${trackLabel} MP4: no initialization or media samples found.`,
    );
  }

  return { init: initSegment, segments: fragmentBuffers };
}

function prepareTrack(
  init: Uint8Array | undefined,
  segments: Uint8Array[],
  trackLabel: 'video' | 'audio',
): PreparedTrack {
  const inputBuffers = [
    ...(init && init.byteLength > 0 ? [init] : []),
    ...segments,
  ];
  let extracted = extractFragmentsFromSegments(inputBuffers);

  if (extracted.fragments.length === 0) {
    const combined = concatRawSegments(inputBuffers);
    const fragmented = fragmentProgressiveTrackWithMp4Box(combined, trackLabel);
    extracted = extractFragmentsFromSegments([
      fragmented.init,
      ...fragmented.segments,
    ]);
  }

  if (!extracted.moov) {
    throw new Error(
      `Cannot merge fMP4 tracks: missing moov box in ${trackLabel} track.`,
    );
  }
  if (extracted.fragments.length === 0) {
    throw new Error(
      `Cannot merge fMP4 tracks: no media fragments found in ${trackLabel} track.`,
    );
  }

  const moovBoxes = parseBoxes(extracted.moov);
  const moovChildren = parseBoxes(moovBoxes[0].payload);
  const trak = moovChildren.find((b) => b.type === 'trak');
  if (!trak) {
    throw new Error(
      `Cannot merge fMP4 tracks: missing trak box in ${trackLabel} moov.`,
    );
  }

  return {
    ftyp: extracted.ftyp,
    moov: extracted.moov,
    trackId: readTkhdTrackId(trak.payload),
    timescale: readMdhdTimescale(trak.payload),
    fragments: extracted.fragments,
  };
}

function rewriteMehd(mehdBox: IsoBox, duration: number): Uint8Array {
  const out = cloneBox(mehdBox);
  const view = new DataView(out.buffer);
  if (out[mehdBox.headerSize] === 1 && out.byteLength >= mehdBox.headerSize + 12) {
    writeUint64(view, mehdBox.headerSize + 4, duration);
  } else if (out.byteLength >= mehdBox.headerSize + 8) {
    view.setUint32(
      mehdBox.headerSize + 4,
      Math.min(duration, UINT32_MAX) >>> 0,
      false,
    );
  }
  return out;
}

function buildCombinedMoov(video: PreparedTrack, audio: PreparedTrack): Uint8Array {
  const videoMoovChildren = parseBoxes(parseBoxes(video.moov)[0].payload);
  const audioMoovChildren = parseBoxes(parseBoxes(audio.moov)[0].payload);

  const videoMvhd = videoMoovChildren.find((b) => b.type === 'mvhd');
  const audioMvhd = audioMoovChildren.find((b) => b.type === 'mvhd');
  if (!videoMvhd || !audioMvhd) {
    throw new Error('Cannot merge fMP4 tracks: missing mvhd box in moov.');
  }

  const videoMovieInfo = readMvhdInfo(videoMvhd);
  const audioMovieInfo = readMvhdInfo(audioMvhd);

  let mergedDuration = videoMovieInfo.duration;
  if (
    audioMovieInfo.duration > 0 &&
    audioMovieInfo.duration !== UINT32_MAX &&
    audioMovieInfo.timescale > 0
  ) {
    const scaledAudioDuration = Math.round(
      (audioMovieInfo.duration * videoMovieInfo.timescale) /
        audioMovieInfo.timescale,
    );
    if (mergedDuration === 0 || mergedDuration === UINT32_MAX) {
      mergedDuration = scaledAudioDuration;
    } else {
      mergedDuration = Math.max(mergedDuration, scaledAudioDuration);
    }
  }

  const rebuiltMvhd = rewriteMvhd(videoMvhd, 3, mergedDuration);

  const videoTrak = videoMoovChildren.find((b) => b.type === 'trak');
  const audioTrak = audioMoovChildren.find((b) => b.type === 'trak');
  if (!videoTrak || !audioTrak) {
    throw new Error('Cannot merge fMP4 tracks: missing trak box in moov.');
  }

  const rebuiltVideoTrak = rewriteTrak(
    videoTrak,
    VIDEO_TRACK_ID,
    videoMovieInfo.timescale,
    videoMovieInfo.timescale,
  );
  const rebuiltAudioTrak = rewriteTrak(
    audioTrak,
    AUDIO_TRACK_ID,
    audioMovieInfo.timescale,
    videoMovieInfo.timescale,
  );

  const videoMvex = videoMoovChildren.find((b) => b.type === 'mvex');
  const audioMvex = audioMoovChildren.find((b) => b.type === 'mvex');
  const videoMvexChildren = videoMvex ? parseBoxes(videoMvex.payload) : [];
  const audioMvexChildren = audioMvex ? parseBoxes(audioMvex.payload) : [];

  const videoTrex = videoMvexChildren.find((b) => b.type === 'trex');
  const audioTrex = audioMvexChildren.find((b) => b.type === 'trex');

  const mvexChildren: Uint8Array[] = [];
  const videoMehd = videoMvexChildren.find((b) => b.type === 'mehd');
  const audioMehd = audioMvexChildren.find((b) => b.type === 'mehd');
  if (videoMehd || audioMehd) {
    const vDur = videoMehd ? readMehdDuration(videoMehd) : 0;
    const aDurRaw = audioMehd ? readMehdDuration(audioMehd) : 0;
    const aDur =
      aDurRaw > 0 && audioMovieInfo.timescale > 0
        ? Math.round(
            (aDurRaw * videoMovieInfo.timescale) / audioMovieInfo.timescale,
          )
        : 0;
    const maxFragDur = Math.max(vDur, aDur);
    const sourceMehd = videoMehd ?? audioMehd;
    if (sourceMehd) {
      mvexChildren.push(rewriteMehd(sourceMehd, maxFragDur));
    }
  }

  mvexChildren.push(rewriteTrex(videoTrex, VIDEO_TRACK_ID));
  mvexChildren.push(rewriteTrex(audioTrex, AUDIO_TRACK_ID));
  const rebuiltMvex = makeBox('mvex', mvexChildren);

  const extraBoxes = videoMoovChildren
    .filter((b) => b.type !== 'mvhd' && b.type !== 'trak' && b.type !== 'mvex')
    .map((b) => cloneBox(b));

  return makeBox('moov', [
    rebuiltMvhd,
    rebuiltVideoTrak,
    rebuiltAudioTrak,
    rebuiltMvex,
    ...extraBoxes,
  ]);
}

function rewriteMoofForOutput(
  frag: OutputFragment,
  sequenceNumber: number,
  newMoofOffset: number,
): Uint8Array {
  const moofParsed = parseBoxes(frag.moof)[0];
  const children = parseBoxes(moofParsed.payload);
  const moofSize = frag.moof.byteLength;
  const newMdatPayloadOffset = newMoofOffset + moofSize + frag.mdatHeaderSize;

  const rebuiltChildren = children.map((child) => {
    if (child.type === 'mfhd') {
      const out = cloneBox(child);
      if (out.byteLength >= child.headerSize + 8) {
        new DataView(out.buffer).setUint32(
          child.headerSize + 4,
          sequenceNumber >>> 0,
          false,
        );
      }
      return out;
    }

    if (child.type === 'traf') {
      const trafChildren = parseBoxes(child.payload);
      let hadBaseDataOffset = false;
      let oldBaseDataOffset = 0;

      const tfhd = trafChildren.find((b) => b.type === 'tfhd');
      if (tfhd && tfhd.payload.byteLength >= 8) {
        const tfFlags =
          (tfhd.payload[1] << 16) | (tfhd.payload[2] << 8) | tfhd.payload[3];
        hadBaseDataOffset = (tfFlags & TFHD_FLAG_BASE_DATA_OFFSET) !== 0;
        if (hadBaseDataOffset && tfhd.payload.byteLength >= 16) {
          const tfhdView = new DataView(
            tfhd.payload.buffer,
            tfhd.payload.byteOffset,
            tfhd.payload.byteLength,
          );
          oldBaseDataOffset = readUint64(tfhdView, 8);
        }
      }

      const firstTrun = trafChildren.find((b) => b.type === 'trun');
      let firstTrunDataOffset = 0;
      let firstTrunHasDataOffset = false;
      if (firstTrun && firstTrun.payload.byteLength >= 12) {
        const trunFlags =
          (firstTrun.payload[1] << 16) |
          (firstTrun.payload[2] << 8) |
          firstTrun.payload[3];
        firstTrunHasDataOffset = (trunFlags & TRUN_FLAG_DATA_OFFSET) !== 0;
        if (firstTrunHasDataOffset) {
          firstTrunDataOffset = new DataView(
            firstTrun.payload.buffer,
            firstTrun.payload.byteOffset,
            firstTrun.payload.byteLength,
          ).getInt32(8, false);
        }
      }

      const stripSegPrefixDelta =
        hadBaseDataOffset &&
        oldBaseDataOffset === 0 &&
        frag.moofOffsetInSegment > 0 &&
        firstTrunHasDataOffset &&
        firstTrunDataOffset >=
          frag.moofOffsetInSegment + moofSize + frag.mdatHeaderSize
          ? frag.moofOffsetInSegment
          : 0;
      const afterPrefixOffset = firstTrunDataOffset - stripSegPrefixDelta;
      const gapDelta =
        firstTrunHasDataOffset &&
        afterPrefixOffset >= moofSize + frag.gapBeforeMdat + frag.mdatHeaderSize
          ? frag.gapBeforeMdat
          : 0;
      const trunDataOffsetDelta = stripSegPrefixDelta + gapDelta;
      const effectiveFirstTrunDataOffset = firstTrunHasDataOffset
        ? firstTrunDataOffset - trunDataOffsetDelta
        : 0;

      const rebuiltTrafChildren = trafChildren.map((tChild) => {
        if (tChild.type === 'tfhd' && tChild.payload.byteLength >= 8) {
          const out = cloneBox(tChild);
          const view = new DataView(out.buffer);
          const tfFlags =
            (out[tChild.headerSize + 1] << 16) |
            (out[tChild.headerSize + 2] << 8) |
            out[tChild.headerSize + 3];

          view.setUint32(tChild.headerSize + 4, frag.trackId >>> 0, false);

          if ((tfFlags & TFHD_FLAG_BASE_DATA_OFFSET) !== 0) {
            if (out.byteLength >= tChild.headerSize + 16) {
              const targetBase =
                !firstTrunHasDataOffset ||
                effectiveFirstTrunDataOffset < moofSize + frag.mdatHeaderSize
                  ? newMdatPayloadOffset - effectiveFirstTrunDataOffset
                  : newMoofOffset;
              writeUint64(view, tChild.headerSize + 8, targetBase);
            }
          } else {
            const updatedFlags = tfFlags | TFHD_FLAG_DEFAULT_BASE_IS_MOOF;
            out[tChild.headerSize + 1] = (updatedFlags >>> 16) & 0xff;
            out[tChild.headerSize + 2] = (updatedFlags >>> 8) & 0xff;
            out[tChild.headerSize + 3] = updatedFlags & 0xff;
          }

          return out;
        }

        if (
          tChild.type === 'trun' &&
          trunDataOffsetDelta > 0 &&
          tChild.payload.byteLength >= 12
        ) {
          const out = cloneBox(tChild);
          const view = new DataView(out.buffer);
          const trunFlags =
            (out[tChild.headerSize + 1] << 16) |
            (out[tChild.headerSize + 2] << 8) |
            out[tChild.headerSize + 3];
          if ((trunFlags & TRUN_FLAG_DATA_OFFSET) !== 0) {
            const curOffset = view.getInt32(tChild.headerSize + 8, false);
            view.setInt32(
              tChild.headerSize + 8,
              curOffset - trunDataOffsetDelta,
              false,
            );
          }
          return out;
        }

        return cloneBox(tChild);
      });

      return makeBox('traf', rebuiltTrafChildren);
    }

    return cloneBox(child);
  });

  return makeBox('moof', rebuiltChildren);
}

function buildDefaultFtyp(): Uint8Array {
  const enc = (str: string) =>
    new Uint8Array(Array.from(str, (c) => c.charCodeAt(0)));
  const minor = new Uint8Array([0, 0, 2, 0]);
  return makeBox('ftyp', [enc('isom'), minor, enc('isom'), enc('iso6'), enc('mp41')]);
}

function toOutputFragments(
  track: PreparedTrack,
  trackId: number,
): OutputFragment[] {
  return track.fragments.map((f) => ({
    trackId,
    timeSeconds: f.baseMediaDecodeTime / track.timescale,
    moof: f.moof,
    mdat: f.mdat,
    moofOffsetInSegment: f.moofOffsetInSegment,
    gapBeforeMdat: f.gapBeforeMdat,
    mdatHeaderSize: f.mdatHeaderSize,
  }));
}

function interleaveFragments(
  video: PreparedTrack,
  audio: PreparedTrack,
): OutputFragment[] {
  const vList = toOutputFragments(video, VIDEO_TRACK_ID);
  const aList = toOutputFragments(audio, AUDIO_TRACK_ID);

  const merged: OutputFragment[] = [];
  let vi = 0;
  let ai = 0;

  while (vi < vList.length && ai < aList.length) {
    if (vList[vi].timeSeconds <= aList[ai].timeSeconds) {
      merged.push(vList[vi++]);
    } else {
      merged.push(aList[ai++]);
    }
  }
  while (vi < vList.length) merged.push(vList[vi++]);
  while (ai < aList.length) merged.push(aList[ai++]);

  return merged;
}

function serializeOutputFragmentsChunks(
  ftyp: Uint8Array,
  moov: Uint8Array,
  orderedFragments: OutputFragment[],
): Uint8Array[] {
  const outputParts: Uint8Array[] = [ftyp, moov];
  let cursor = ftyp.byteLength + moov.byteLength;

  for (let i = 0; i < orderedFragments.length; i++) {
    const frag = orderedFragments[i];
    const rewrittenMoof = rewriteMoofForOutput(frag, i + 1, cursor);
    outputParts.push(rewrittenMoof, frag.mdat);
    cursor += rewrittenMoof.byteLength + frag.mdat.byteLength;
    // Allow GC to release intermediate moof bytes once serialized.
    frag.moof = new Uint8Array(0);
  }

  return outputParts;
}

/**
 * Merges single-track or dual-track ISO-BMFF/fMP4 tracks into an array of MP4
 * chunks without copying all fragments into one giant contiguous Uint8Array.
 */
export function mergeFmp4TracksToMp4Chunks(input: MergeFmp4Input): Uint8Array[] {
  const videoSegs = input.videoSegments.filter((seg) => seg.byteLength > 0);
  const audioSegs = input.audioSegments.filter((seg) => seg.byteLength > 0);
  const hasVideo = videoSegs.length > 0;
  const hasAudio = audioSegs.length > 0;

  if (!hasVideo && !hasAudio) {
    throw new Error(
      'Cannot merge fMP4 tracks: both videoSegments and audioSegments are empty.',
    );
  }

  if (hasVideo && !hasAudio) {
    const video = prepareTrack(input.videoInit, videoSegs, 'video');
    const ftyp = video.ftyp ?? buildDefaultFtyp();
    const ordered = toOutputFragments(video, video.trackId);
    video.fragments.length = 0;
    return serializeOutputFragmentsChunks(ftyp, video.moov, ordered);
  }

  if (!hasVideo && hasAudio) {
    const audio = prepareTrack(input.audioInit, audioSegs, 'audio');
    const ftyp = audio.ftyp ?? buildDefaultFtyp();
    const ordered = toOutputFragments(audio, audio.trackId);
    audio.fragments.length = 0;
    return serializeOutputFragmentsChunks(ftyp, audio.moov, ordered);
  }

  const video = prepareTrack(input.videoInit, videoSegs, 'video');
  const audio = prepareTrack(input.audioInit, audioSegs, 'audio');

  const ftyp = video.ftyp ?? audio.ftyp ?? buildDefaultFtyp();
  const moov = buildCombinedMoov(video, audio);
  const orderedFragments = interleaveFragments(video, audio);
  video.fragments.length = 0;
  audio.fragments.length = 0;

  return serializeOutputFragmentsChunks(ftyp, moov, orderedFragments);
}

/**
 * Merges single-track or dual-track ISO-BMFF/fMP4 tracks into a single valid MP4.
 */
export function mergeFmp4TracksToMp4(input: MergeFmp4Input): Uint8Array {
  return concatRawSegments(mergeFmp4TracksToMp4Chunks(input));
}
