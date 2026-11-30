import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { JobOrchestrator } from '../src/agent/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { StudioStore } from '../src/db/store.ts';
import { extractJsonFromText, MockLLMProvider } from '../src/llm/provider.ts';
import { inspectMatroskaBuffer } from '../src/media/ebml.ts';
import { createStudioRequestHandler } from '../src/server/api.ts';
import { formatPersianAssLine, wrapPersianSubtitleLines } from '../src/subtitle/bidi.ts';
import { parseSubtitleContent, serializeAssDocument } from '../src/subtitle/parser.ts';
import { validateCueTranslation } from '../src/subtitle/qa.ts';
import { isDrawingOnlyText } from '../src/subtitle/tags.ts';
import {
  decodeBencode,
  encodeBencode,
  parseMagnetUri,
  parseTorrentBuffer,
} from '../src/torrent/bencode.ts';
import { matchesEpisodeFilter, parseReleaseName } from '../src/torrent/release-parser.ts';
import { PipelineBus } from '../src/utils/logger.ts';
import { withRetry } from '../src/utils/retry.ts';

test('bencode & magnet reject malformed inputs and parse multi-file torrents accurately', () => {
  assert.throws(() => decodeBencode(Buffer.from('i03e')), /Invalid bencode integer/);
  assert.throws(() => decodeBencode(Buffer.from('i-0e')), /Invalid bencode integer/);
  assert.throws(() => decodeBencode(Buffer.from('i42')), /Unterminated bencode integer/);
  assert.throws(() => decodeBencode(Buffer.from('10:abc')), /exceeds buffer length/);
  assert.throws(() => parseTorrentBuffer(encodeBencode([1, 2, 3])), /must be a bencode dictionary/);
  assert.throws(() => parseMagnetUri('http://not-a-magnet'), /Invalid magnet URI/);
  assert.throws(() => parseMagnetUri('magnet:?xt=urn:btih:short'), /missing a valid/);

  const multiTorrent = encodeBencode({
    announce: Buffer.from('https://tracker.local/announce'),
    info: {
      name: Buffer.from('SeriesBatch'),
      'piece length': 262144,
      pieces: crypto.randomBytes(20),
      files: [
        { length: 1000, path: [Buffer.from('Ep01.mkv')] },
        { length: 2500, path: [Buffer.from('Extras'), Buffer.from('Ep02.mkv')] },
      ],
    },
  });

  const meta = parseTorrentBuffer(multiTorrent);
  assert.equal(meta.totalBytes, 3500);
  assert.equal(meta.files.length, 2);
  assert.equal(meta.files[0].offset, 0);
  assert.equal(meta.files[1].offset, 1000);
  assert.equal(meta.files[1].path, 'SeriesBatch/Extras/Ep02.mkv');
});

test('release parser handles batch ranges and episode filters accurately', () => {
  const batch = parseReleaseName('[Judas] Sample Show - 01-12 (1080p HEVC x265) [Batch].mkv');
  assert.equal(batch.isBatch, true);
  assert.equal(batch.episode, 1);
  assert.equal(batch.episodeEnd, 12);
  assert.equal(matchesEpisodeFilter(batch, { episode: 7 }), true);
  assert.equal(matchesEpisodeFilter(batch, { episode: 13 }), false);

  const sxeBatch = parseReleaseName('Adventure S07E01-E10 [4K][AV1].mkv');
  assert.equal(sxeBatch.season, 7);
  assert.equal(sxeBatch.isBatch, true);
  assert.equal(matchesEpisodeFilter(sxeBatch, { season: 7, episode: 7 }), true);
  assert.equal(matchesEpisodeFilter(sxeBatch, { season: 6, episode: 7 }), false);
});

test('subtitle parser handles WebVTT, HTML tags in SRT, BOM, and commas in ASS text', () => {
  const vtt = `\uFEFFWEBVTT

NOTE This comment must be ignored

00:01.250 --> 00:04.500 align:start
<i>Wait, Gyro!</i> Look over there!
`;
  const vttDoc = parseSubtitleContent(vtt, 'ep7.vtt');
  assert.equal(vttDoc.format, 'vtt');
  assert.equal(vttDoc.cues.length, 1);
  assert.equal(vttDoc.cues[0].startMs, 1250);
  assert.equal(vttDoc.cues[0].endMs, 4500);
  assert.equal(vttDoc.cues[0].rawText, '{\\i1}Wait, Gyro!{\\i0} Look over there!');

  const assCommas = `[Script Info]
Title: Commas
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,Johnny,0,0,0,,Wait, stop, listen to me!
`;
  const assDoc = parseSubtitleContent(assCommas);
  assert.equal(assDoc.cues[0].rawText, 'Wait, stop, listen to me!');
  const serialized = serializeAssDocument(assDoc, { useTranslated: false });
  assert.ok(serialized.includes('Wait, stop, listen to me!'));
});

test('BiDi formatting, balanced line wrapping, drawing detection, and QA timing checks behave reliably', () => {
  assert.equal(isDrawingOnlyText('{\\p2}m 0 0 l 50 50'), true);
  assert.equal(isDrawingOnlyText('{\\p1}m 0 0{\\p0}Hello'), false);

  const longPersian =
    'این یک جمله بسیار طولانی به زبان فارسی است که باید به‌صورت متعادل در دو سطر شکسته شود';
  const wrapped = wrapPersianSubtitleLines(longPersian, 42);
  assert.ok(wrapped.includes('\\N'));
  assert.equal(wrapped.split('\\N').length, 2);

  // Positioned cues must NOT be wrapped automatically
  const posLine = '{\\pos(100,200)}این متن مکان‌یابی‌شده نباید به‌صورت خودکار دو خطی بشود حتی اگر کمی طولانی باشد';
  assert.equal(wrapPersianSubtitleLines(posLine, 42), posLine);

  // Isolate vs None BiDi modes
  const isolated = formatPersianAssLine('{\\an8}تست فارسی!', 'isolate');
  assert.ok(isolated.startsWith('{\\an8}\u2067') && isolated.endsWith('\u2069'));
  const plain = formatPersianAssLine('{\\an8}تست فارسی!', 'none');
  assert.equal(plain, '{\\an8}تست فارسی!');

  // Broken timing & high CPS QA checks
  const qaIssues = validateCueTranslation({
    id: 1,
    kind: 'Dialogue',
    layer: 0,
    startMs: 5000,
    endMs: 4000,
    style: 'Default',
    actor: '',
    marginL: 0,
    marginR: 0,
    marginV: 0,
    effect: '',
    rawText: 'Short',
    translatedText: 'کوتاه',
  });
  assert.ok(qaIssues.some((i) => i.code === 'BROKEN_TIMING'));
});

test('EBML Matroska parser handles unknown-size Segment, 2-byte VINT, Attachments, and Cluster stop safely', () => {
  const ebmlElem2 = (id: number[], payload: Buffer) => {
    const len = payload.length;
    const sizeBuf =
      len < 0x7f
        ? Buffer.from([0x80 | len])
        : Buffer.from([0x40 | (len >> 8), len & 0xff]);
    return Buffer.concat([Buffer.from(id), sizeBuf, payload]);
  };

  const tracks = ebmlElem2(
    [0x16, 0x54, 0xae, 0x6b],
    ebmlElem2(
      [0xae],
      Buffer.concat([
        ebmlElem2([0xd7], Buffer.from([1])),
        ebmlElem2([0x83], Buffer.from([17])),
        ebmlElem2([0x86], Buffer.from('S_TEXT/UTF8')),
      ]),
    ),
  );

  const attachments = ebmlElem2(
    [0x19, 0x41, 0xa4, 0x69],
    ebmlElem2(
      [0x61, 0xa7],
      Buffer.concat([
        ebmlElem2([0x46, 0x6e], Buffer.from('Vazirmatn.ttf')),
        ebmlElem2([0x46, 0x60], Buffer.from('application/x-truetype-font')),
      ]),
    ),
  );

  // Unknown-size Segment header (0x01FFFFFFFFFFFFFF) followed by Tracks, Attachments, and Cluster
  const unknownSize = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const cluster = ebmlElem2([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(300, 0xaa));
  const segHeader = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67]), unknownSize]);

  const buf = Buffer.concat([segHeader, tracks, attachments, cluster]);
  const res = inspectMatroskaBuffer(buf, 'stream.mkv');
  assert.equal(res.tracks.length, 2);
  assert.equal(res.tracks[0].codec, 'S_TEXT/UTF8');
  assert.equal(res.tracks[1].type, 'attachment');
  assert.equal(res.tracks[1].filename, 'Vazirmatn.ttf');

  // Truncated / non-MKV garbage buffer must not throw
  const garbage = inspectMatroskaBuffer(Buffer.from([0x00, 0x11, 0x22, 0x33]), 'bad.mkv');
  assert.deepEqual(garbage.tracks, []);
});

test('extractJsonFromText and withRetry handle fenced JSON, transient errors, and fatal errors', async () => {
  const parsed = extractJsonFromText<{ ok: boolean }>(
    'Here is the output:\n```json\n{"ok": true}\n```\nDone.',
  );
  assert.equal(parsed.ok, true);
  assert.throws(() => extractJsonFromText('not json at all'), /did not contain valid JSON/);
  assert.throws(() => extractJsonFromText('{"broken": '), /truncated JSON/);

  let transientCalls = 0;
  const recovered = await withRetry(
    async () => {
      transientCalls++;
      if (transientCalls < 3) throw new Error('HTTP 429 rate limit exceeded');
      return 'success';
    },
    { maxAttempts: 4, baseDelayMs: 1 },
  );
  assert.equal(recovered, 'success');
  assert.equal(transientCalls, 3);

  let fatalCalls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          fatalCalls++;
          throw new Error('HTTP 401 Unauthorized');
        },
        { maxAttempts: 4, baseDelayMs: 1 },
      ),
    /401 Unauthorized/,
  );
  assert.equal(fatalCalls, 1);
});

test('HTTP API blocks path traversal, rejects malformed JSON/fields, and preserves masked secrets', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-sec-'));
  let store: StudioStore | undefined;

  const call = async (method: string, urlPath: string, rawBody?: string) => {
    const buf = rawBody !== undefined ? Buffer.from(rawBody, 'utf8') : Buffer.alloc(0);
    const req = Readable.from(buf.length ? [buf] : []) as unknown as IncomingMessage;
    req.method = method;
    req.url = urlPath;
    req.headers = { host: '127.0.0.1:4780' };

    const chunks: Buffer[] = [];
    let status = 200;
    let done!: () => void;
    const p = new Promise<void>((r) => {
      done = r;
    });
    const res = new Writable({
      write(c, _e, cb) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        cb();
      },
      final(cb) {
        cb();
        done();
      },
    }) as unknown as ServerResponse;
    res.writeHead = ((code: number) => {
      status = code;
      return res;
    }) as ServerResponse['writeHead'];
    res.setHeader = (() => res) as ServerResponse['setHeader'];

    await handler(req, res);
    await p;
    return { status, text: Buffer.concat(chunks).toString('utf8') };
  };

  let handler: ReturnType<typeof createStudioRequestHandler>;
  try {
    const config = {
      ...loadConfig(),
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
      geminiApiKey: 'REAL_SECRET_KEY_987654321',
    };
    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => new MockLLMProvider(),
    });
    handler = createStudioRequestHandler({ store, bus, orchestrator });

    // Path traversal checks
    const trav1 = await call('GET', '/../../../package.json');
    assert.equal(trav1.status, 404);
    const trav2 = await call('GET', '/..%2F..%2Fpackage.json');
    assert.equal(trav2.status, 404);
    const nullByte = await call('GET', '/index.html%00.js');
    assert.equal(nullByte.status, 400);

    // Malformed JSON & missing fields
    const badJson = await call('POST', '/api/jobs', '{broken');
    assert.equal(badJson.status, 400);
    const missingFields = await call('POST', '/api/jobs', JSON.stringify({ title: 'OnlyTitle' }));
    assert.equal(missingFields.status, 400);

    // Masked secret preservation on PUT /api/settings
    const putRes = await call(
      'PUT',
      '/api/settings',
      JSON.stringify({ geminiApiKey: 'REAL...4321', batchSize: 15 }),
    );
    assert.equal(putRes.status, 200);
    assert.equal(orchestrator.getConfig().geminiApiKey, 'REAL_SECRET_KEY_987654321');
    assert.equal(orchestrator.getConfig().batchSize, 15);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
