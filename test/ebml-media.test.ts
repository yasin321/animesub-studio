import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectMatroskaBuffer } from '../src/media/ebml.ts';
import { buildSoftSubMuxPlan } from '../src/media/muxer.ts';
import { isTextSubtitleTrack, pickBestSubtitleTrack } from '../src/media/probe.ts';

function encodeVintSize(size: number): Buffer {
  if (size < 0x7f) {
    return Buffer.from([0x80 | size]);
  }
  if (size < 0x3fff) {
    return Buffer.from([0x40 | (size >> 8), size & 0xff]);
  }
  throw new Error('Test helper only supports sizes < 16383');
}

function ebmlElem(idBytes: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), encodeVintSize(payload.length), payload]);
}

function uintBuf(val: number): Buffer {
  return Buffer.from([val]);
}

test('pure-TS EBML Matroska parser reads tracks, languages, codecs, and flags accurately', () => {
  const ebmlHeader = ebmlElem(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebmlElem([0x42, 0x82], Buffer.from('matroska')),
  );

  const trackVideo = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0xd7], uintBuf(1)),
      ebmlElem([0x83], uintBuf(1)), // video
      ebmlElem([0x86], Buffer.from('V_MPEGH/ISO/HEVC')),
    ]),
  );

  const trackAudio = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0xd7], uintBuf(2)),
      ebmlElem([0x83], uintBuf(2)), // audio
      ebmlElem([0x86], Buffer.from('A_AAC')),
      ebmlElem([0x22, 0xb5, 0x9c], Buffer.from('jpn')),
    ]),
  );

  const trackSubPgs = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0xd7], uintBuf(3)),
      ebmlElem([0x83], uintBuf(17)), // subtitle
      ebmlElem([0x86], Buffer.from('S_HDMV/PGS')),
      ebmlElem([0x22, 0xb5, 0x9c], Buffer.from('eng')),
      ebmlElem([0x53, 0x6e], Buffer.from('English PGS')),
      ebmlElem([0x88], uintBuf(0)),
    ]),
  );

  const trackSubAss = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0xd7], uintBuf(4)),
      ebmlElem([0x83], uintBuf(17)), // subtitle
      ebmlElem([0x86], Buffer.from('S_TEXT/ASS')),
      ebmlElem([0x22, 0xb5, 0x9c], Buffer.from('eng')),
      ebmlElem([0x53, 0x6e], Buffer.from('English Dialogue')),
      ebmlElem([0x88], uintBuf(1)),
    ]),
  );

  const tracks = ebmlElem(
    [0x16, 0x54, 0xae, 0x6b],
    Buffer.concat([trackVideo, trackAudio, trackSubPgs, trackSubAss]),
  );

  const durationFloat = Buffer.alloc(8);
  durationFloat.writeDoubleBE(1420_000, 0);
  const info = ebmlElem(
    [0x15, 0x49, 0xa9, 0x66],
    Buffer.concat([
      ebmlElem([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), // 1,000,000 ns
      ebmlElem([0x44, 0x89], durationFloat),
    ]),
  );

  const segment = ebmlElem([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tracks]));
  const mkvBuffer = Buffer.concat([ebmlHeader, segment]);

  const probe = inspectMatroskaBuffer(mkvBuffer, 'test-ep07.mkv');
  assert.equal(probe.probeEngine, 'ebml');
  assert.equal(probe.durationMs, 1420_000);
  assert.equal(probe.tracks.length, 4);

  const bestSub = pickBestSubtitleTrack(probe, { preferredLanguage: 'eng' });
  assert.ok(bestSub);
  assert.equal(bestSub.trackNumber, 4);
  assert.equal(bestSub.codec, 'S_TEXT/ASS');
  assert.equal(isTextSubtitleTrack(bestSub), true);
  assert.equal(isTextSubtitleTrack(probe.tracks[2]), false);
});

test('buildSoftSubMuxPlan emits valid SoftSub command preview preserving streams', () => {
  const plan = buildSoftSubMuxPlan({
    videoPath: 'C:\\Anime\\Episode 07.mkv',
    subtitlePath: 'C:\\Anime\\Episode 07.fa.ass',
    outputMkvPath: 'C:\\Anime\\Episode 07.Persian.SoftSub.mkv',
    trackName: 'Persian (SoftSub)',
    language: 'fas',
    makeDefault: true,
    dryRun: true,
  });

  assert.equal(plan.executed, false);
  assert.ok(plan.commandPreview.includes('Persian (SoftSub)'));
  assert.ok(plan.commandPreview.includes('fas'));
  assert.ok(plan.commandPreview.includes('Episode 07.fa.ass'));
});
