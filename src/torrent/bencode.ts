import crypto from 'node:crypto';
import fs from 'node:fs';
import type { MagnetInfo, TorrentFileEntry, TorrentMetadata } from '../types.ts';

export type BencodeValue =
  | number
  | Buffer
  | BencodeValue[]
  | { [key: string]: BencodeValue };

interface DecodeState {
  buf: Buffer;
  pos: number;
  captureInfoSpan?: boolean;
  infoStart?: number;
  infoEnd?: number;
}

function decodeValue(state: DecodeState): BencodeValue {
  if (state.pos >= state.buf.length) {
    throw new Error(`Unexpected end of bencode buffer at offset ${state.pos}`);
  }
  const ch = state.buf[state.pos];

  if (ch === 0x69) {
    // 'i' integer
    state.pos += 1;
    const end = state.buf.indexOf(0x65, state.pos); // 'e'
    if (end === -1) throw new Error('Unterminated bencode integer');
    const raw = state.buf.toString('ascii', state.pos, end);
    if (!/^(0|-?[1-9]\d*)$/.test(raw)) {
      throw new Error(`Invalid bencode integer: ${raw}`);
    }
    state.pos = end + 1;
    return Number(raw);
  }

  if (ch === 0x6c) {
    // 'l' list
    state.pos += 1;
    const list: BencodeValue[] = [];
    while (state.pos < state.buf.length && state.buf[state.pos] !== 0x65) {
      list.push(decodeValue(state));
    }
    if (state.buf[state.pos] !== 0x65) throw new Error('Unterminated bencode list');
    state.pos += 1;
    return list;
  }

  if (ch === 0x64) {
    // 'd' dict
    state.pos += 1;
    const dict: { [key: string]: BencodeValue } = Object.create(null);
    while (state.pos < state.buf.length && state.buf[state.pos] !== 0x65) {
      const keyBuf = decodeByteString(state);
      const key = keyBuf.toString('utf8');
      if (state.captureInfoSpan && key === 'info' && state.infoStart === undefined) {
        state.infoStart = state.pos;
        const val = decodeValue(state);
        state.infoEnd = state.pos;
        dict[key] = val;
      } else {
        dict[key] = decodeValue(state);
      }
    }
    if (state.buf[state.pos] !== 0x65) throw new Error('Unterminated bencode dictionary');
    state.pos += 1;
    return dict;
  }

  if (ch >= 0x30 && ch <= 0x39) {
    return decodeByteString(state);
  }

  throw new Error(`Invalid bencode token 0x${ch.toString(16)} at offset ${state.pos}`);
}

function decodeByteString(state: DecodeState): Buffer {
  const colon = state.buf.indexOf(0x3a, state.pos); // ':'
  if (colon === -1) throw new Error(`Invalid bencode string length at offset ${state.pos}`);
  const lenStr = state.buf.toString('ascii', state.pos, colon);
  if (!/^\d+$/.test(lenStr)) throw new Error(`Invalid bencode length: ${lenStr}`);
  const length = Number(lenStr);
  const start = colon + 1;
  const end = start + length;
  if (end > state.buf.length) {
    throw new Error(`Bencode byte string exceeds buffer length (${end} > ${state.buf.length})`);
  }
  state.pos = end;
  return state.buf.subarray(start, end);
}

export function decodeBencode(buf: Buffer): BencodeValue {
  const state: DecodeState = { buf, pos: 0 };
  return decodeValue(state);
}

export function encodeBencode(value: BencodeValue): Buffer {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error(`Bencode only supports integer numbers, got ${value}`);
    }
    return Buffer.from(`i${value}e`, 'ascii');
  }
  if (Buffer.isBuffer(value)) {
    const prefix = Buffer.from(`${value.length}:`, 'ascii');
    return Buffer.concat([prefix, value]);
  }
  if (Array.isArray(value)) {
    const parts = [Buffer.from('l', 'ascii'), ...value.map(encodeBencode), Buffer.from('e', 'ascii')];
    return Buffer.concat(parts);
  }
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value).sort((a, b) =>
      Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
    );
    const parts: Buffer[] = [Buffer.from('d', 'ascii')];
    for (const k of keys) {
      parts.push(encodeBencode(Buffer.from(k, 'utf8')));
      parts.push(encodeBencode(value[k]));
    }
    parts.push(Buffer.from('e', 'ascii'));
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported bencode value type: ${typeof value}`);
}

export function parseTorrentBuffer(buf: Buffer): TorrentMetadata {
  const state: DecodeState = { buf, pos: 0, captureInfoSpan: true };
  const root = decodeValue(state);
  if (typeof root !== 'object' || root === null || Buffer.isBuffer(root) || Array.isArray(root)) {
    throw new Error('Torrent root must be a bencode dictionary');
  }
  const info = root.info;
  if (
    typeof info !== 'object' ||
    info === null ||
    Buffer.isBuffer(info) ||
    Array.isArray(info) ||
    state.infoStart === undefined ||
    state.infoEnd === undefined
  ) {
    throw new Error('Torrent missing valid "info" dictionary');
  }

  const rawInfoBytes = buf.subarray(state.infoStart, state.infoEnd);
  const infoHash = crypto.createHash('sha1').update(rawInfoBytes).digest('hex');

  const name = Buffer.isBuffer(info.name)
    ? info.name.toString('utf8')
    : 'unnamed-torrent';
  const pieceLength = typeof info['piece length'] === 'number' ? info['piece length'] : 0;

  const files: TorrentFileEntry[] = [];
  let totalBytes = 0;

  if (Array.isArray(info.files)) {
    let offset = 0;
    for (const entry of info.files) {
      if (typeof entry !== 'object' || entry === null || Buffer.isBuffer(entry) || Array.isArray(entry)) {
        continue;
      }
      const length = typeof entry.length === 'number' ? entry.length : 0;
      const pathParts = Array.isArray(entry.path)
        ? entry.path.map((p) => (Buffer.isBuffer(p) ? p.toString('utf8') : String(p)))
        : [name];
      files.push({
        path: [name, ...pathParts].join('/'),
        length,
        offset,
      });
      offset += length;
      totalBytes += length;
    }
  } else {
    const length = typeof info.length === 'number' ? info.length : 0;
    totalBytes = length;
    files.push({ path: name, length, offset: 0 });
  }

  const trackerSet = new Set<string>();
  if (Buffer.isBuffer(root.announce)) {
    trackerSet.add(root.announce.toString('utf8'));
  }
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) {
        for (const item of tier) {
          if (Buffer.isBuffer(item)) trackerSet.add(item.toString('utf8'));
        }
      }
    }
  }

  return {
    infoHash,
    name,
    totalBytes,
    pieceLength,
    files,
    trackers: [...trackerSet],
  };
}

export function parseTorrentFile(filePath: string): TorrentMetadata {
  const buf = fs.readFileSync(filePath);
  return parseTorrentBuffer(buf);
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToHex(input: string): string {
  const clean = input.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid Base32 character in magnet btih: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes).toString('hex');
}

export function parseMagnetUri(uri: string): MagnetInfo {
  if (!uri.startsWith('magnet:?')) {
    throw new Error('Invalid magnet URI: must start with "magnet:?"');
  }
  const params = new URLSearchParams(uri.slice('magnet:?'.length));
  const xts = params.getAll('xt');
  let infoHash = '';

  for (const xt of xts) {
    const match = /^urn:btih:([A-Za-z0-9]+)$/i.exec(xt.trim());
    if (!match) continue;
    const token = match[1];
    if (/^[0-9a-fA-F]{40}$/.test(token)) {
      infoHash = token.toLowerCase();
      break;
    }
    if (/^[A-Za-z2-7]{32}$/.test(token)) {
      infoHash = base32ToHex(token);
      break;
    }
  }

  if (!infoHash) {
    throw new Error('Magnet URI missing a valid 40-char hex or 32-char Base32 btih infoHash');
  }

  const dn = params.get('dn') ?? undefined;
  const trackers = params.getAll('tr').filter(Boolean);
  const xlRaw = params.get('xl');
  const exactLength = xlRaw && /^\d+$/.test(xlRaw) ? Number(xlRaw) : undefined;

  return {
    infoHash,
    displayName: dn,
    trackers,
    exactLength,
    rawUri: uri,
  };
}
