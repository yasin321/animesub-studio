import fs from 'node:fs';
import type { MediaProbeResult, MediaTrack } from '../types.ts';

interface VintResult {
  value: number;
  rawValue: number;
  length: number;
  unknownSize: boolean;
}

function readVint(buf: Buffer, offset: number): VintResult | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length <= 8) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;

  let rawValue = 0;
  let value = first & (mask - 1);
  rawValue = first;

  let allDataOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    const b = buf[offset + i];
    rawValue = rawValue * 256 + b;
    value = value * 256 + b;
    if (b !== 0xff) allDataOnes = false;
  }

  return {
    value,
    rawValue,
    length,
    unknownSize: allDataOnes,
  };
}

function readUint(buf: Buffer, start: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i++) {
    val = val * 256 + buf[start + i];
  }
  return val;
}

function readFloat(buf: Buffer, start: number, len: number): number | undefined {
  if (len === 4) return buf.readFloatBE(start);
  if (len === 8) return buf.readDoubleBE(start);
  return undefined;
}

// Matroska Element IDs (with VINT marker bit included)
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_LANGUAGE = 0x22b59c;
const ID_LANGUAGE_BCP47 = 0x22b59d;
const ID_NAME = 0x536e;
const ID_FLAG_DEFAULT = 0x88;
const ID_FLAG_FORCED = 0x55aa;
const ID_ATTACHMENTS = 0x1941a469;
const ID_ATTACHED_FILE = 0x61a7;
const ID_FILE_NAME = 0x466e;
const ID_FILE_MIME_TYPE = 0x4660;
const ID_CLUSTER = 0x1f43b675;

function mapTrackType(code: number): MediaTrack['type'] {
  if (code === 1) return 'video';
  if (code === 2) return 'audio';
  if (code === 17) return 'subtitle';
  return 'unknown';
}

function parseTrackEntry(buf: Buffer, start: number, end: number, index: number): MediaTrack {
  let pos = start;
  let trackNumber = index + 1;
  let type: MediaTrack['type'] = 'unknown';
  let codec = 'unknown';
  let language: string | undefined;
  let languageBcp47: string | undefined;
  let title: string | undefined;
  let isDefault = true;
  let isForced = false;

  while (pos < end) {
    const id = readVint(buf, pos);
    if (!id) break;
    pos += id.length;
    const size = readVint(buf, pos);
    if (!size) break;
    pos += size.length;
    const elemEnd = Math.min(end, pos + size.value);

    switch (id.rawValue) {
      case ID_TRACK_NUMBER:
        trackNumber = readUint(buf, pos, elemEnd - pos);
        break;
      case ID_TRACK_TYPE:
        type = mapTrackType(readUint(buf, pos, elemEnd - pos));
        break;
      case ID_CODEC_ID:
        codec = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
        break;
      case ID_LANGUAGE:
        language = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
        break;
      case ID_LANGUAGE_BCP47:
        languageBcp47 = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
        break;
      case ID_NAME:
        title = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
        break;
      case ID_FLAG_DEFAULT:
        isDefault = readUint(buf, pos, elemEnd - pos) !== 0;
        break;
      case ID_FLAG_FORCED:
        isForced = readUint(buf, pos, elemEnd - pos) !== 0;
        break;
      default:
        break;
    }
    pos = elemEnd;
  }

  return {
    index,
    trackNumber,
    type,
    codec,
    language: languageBcp47 || language || 'und',
    title,
    isDefault,
    isForced,
  };
}

function parseAttachedFile(buf: Buffer, start: number, end: number, index: number): MediaTrack {
  let pos = start;
  let filename = `attachment-${index}`;
  let mimetype = 'application/octet-stream';

  while (pos < end) {
    const id = readVint(buf, pos);
    if (!id) break;
    pos += id.length;
    const size = readVint(buf, pos);
    if (!size) break;
    pos += size.length;
    const elemEnd = Math.min(end, pos + size.value);

    if (id.rawValue === ID_FILE_NAME) {
      filename = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
    } else if (id.rawValue === ID_FILE_MIME_TYPE) {
      mimetype = buf.toString('utf8', pos, elemEnd).replace(/\0+$/, '');
    }
    pos = elemEnd;
  }

  return {
    index,
    trackNumber: index,
    type: 'attachment',
    codec: mimetype,
    filename,
    mimetype,
    title: filename,
  };
}

export function inspectMatroskaBuffer(buf: Buffer, filePath = '<memory>'): MediaProbeResult {
  let pos = 0;
  const tracks: MediaTrack[] = [];
  let timecodeScale = 1_000_000;
  let durationUnits: number | undefined;
  let foundTracks = false;

  const parseSegmentChildren = (segStart: number, segEnd: number) => {
    let p = segStart;
    while (p < segEnd) {
      const id = readVint(buf, p);
      if (!id) break;
      p += id.length;
      const size = readVint(buf, p);
      if (!size) break;
      p += size.length;

      const elemEnd = size.unknownSize ? segEnd : Math.min(segEnd, p + size.value);

      if (id.rawValue === ID_CLUSTER && foundTracks) {
        break;
      }

      if (id.rawValue === ID_INFO) {
        let ip = p;
        while (ip < elemEnd) {
          const cid = readVint(buf, ip);
          if (!cid) break;
          ip += cid.length;
          const csize = readVint(buf, ip);
          if (!csize) break;
          ip += csize.length;
          const cend = Math.min(elemEnd, ip + csize.value);
          if (cid.rawValue === ID_TIMECODE_SCALE) {
            timecodeScale = readUint(buf, ip, cend - ip);
          } else if (cid.rawValue === ID_DURATION) {
            durationUnits = readFloat(buf, ip, cend - ip);
          }
          ip = cend;
        }
      } else if (id.rawValue === ID_TRACKS) {
        foundTracks = true;
        let tp = p;
        let trackIndex = 0;
        while (tp < elemEnd) {
          const tid = readVint(buf, tp);
          if (!tid) break;
          tp += tid.length;
          const tsize = readVint(buf, tp);
          if (!tsize) break;
          tp += tsize.length;
          const tend = Math.min(elemEnd, tp + tsize.value);
          if (tid.rawValue === ID_TRACK_ENTRY) {
            tracks.push(parseTrackEntry(buf, tp, tend, trackIndex++));
          }
          tp = tend;
        }
      } else if (id.rawValue === ID_ATTACHMENTS) {
        let ap = p;
        let attachIdx = 0;
        while (ap < elemEnd) {
          const aid = readVint(buf, ap);
          if (!aid) break;
          ap += aid.length;
          const asize = readVint(buf, ap);
          if (!asize) break;
          ap += asize.length;
          const aend = Math.min(elemEnd, ap + asize.value);
          if (aid.rawValue === ID_ATTACHED_FILE) {
            tracks.push(parseAttachedFile(buf, ap, aend, attachIdx++));
          }
          ap = aend;
        }
      }

      p = elemEnd;
    }
  };

  while (pos < buf.length) {
    const id = readVint(buf, pos);
    if (!id) break;
    pos += id.length;
    const size = readVint(buf, pos);
    if (!size) break;
    pos += size.length;
    const elemEnd = size.unknownSize ? buf.length : Math.min(buf.length, pos + size.value);

    if (id.rawValue === ID_EBML) {
      pos = elemEnd;
      continue;
    }
    if (id.rawValue === ID_SEGMENT) {
      parseSegmentChildren(pos, elemEnd);
      break;
    }
    pos = elemEnd;
  }

  const durationMs =
    durationUnits !== undefined
      ? Math.round((durationUnits * timecodeScale) / 1_000_000)
      : undefined;

  return {
    filePath,
    container: 'matroska',
    durationMs,
    probeEngine: 'ebml',
    tracks,
  };
}

export function inspectMatroskaFile(filePath: string, maxHeaderBytes = 8 * 1024 * 1024): MediaProbeResult {
  const stat = fs.statSync(filePath);
  const bytesToRead = Math.min(stat.size, maxHeaderBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, 0);
    return inspectMatroskaBuffer(buf.subarray(0, bytesRead), filePath);
  } finally {
    fs.closeSync(fd);
  }
}
