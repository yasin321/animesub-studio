import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  decodeBencode,
  encodeBencode,
  parseMagnetUri,
  parseTorrentBuffer,
} from '../src/torrent/bencode.ts';
import { Aria2RpcClient, QBittorrentClient } from '../src/torrent/client.ts';
import { parseTorrentFeedXml } from '../src/torrent/feed.ts';
import { parseReleaseName, pickBestFeedItem } from '../src/torrent/release-parser.ts';

test('bencode round-trip and exact torrent infoHash', () => {
  const infoDict = {
    name: Buffer.from('[SampleGroup] Sample Anime - 07 (1080p).mkv'),
    'piece length': 262144,
    pieces: crypto.randomBytes(40),
    length: 524288,
  };
  const torrentObj = {
    announce: Buffer.from('https://tracker.example.org/announce'),
    'announce-list': [[Buffer.from('https://tracker2.example.org/announce')]],
    info: infoDict,
  };

  const encoded = encodeBencode(torrentObj);
  const decoded = decodeBencode(encoded) as Record<string, unknown>;
  assert.ok(Buffer.isBuffer(decoded.announce));

  const meta = parseTorrentBuffer(encoded);
  const expectedHash = crypto.createHash('sha1').update(encodeBencode(infoDict)).digest('hex');

  assert.equal(meta.infoHash, expectedHash);
  assert.equal(meta.name, '[SampleGroup] Sample Anime - 07 (1080p).mkv');
  assert.equal(meta.totalBytes, 524288);
  assert.equal(meta.files.length, 1);
  assert.equal(meta.trackers.length, 2);
});

test('parseMagnetUri supports both 40-char hex and 32-char Base32 btih', () => {
  const hexHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const magnetHex = parseMagnetUri(
    `magnet:?xt=urn:btih:${hexHash}&dn=Sample+Ep+07&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337`,
  );
  assert.equal(magnetHex.infoHash, hexHash);
  assert.equal(magnetHex.displayName, 'Sample Ep 07');
  assert.equal(magnetHex.trackers.length, 1);

  // RFC 4648 Base32 of "12345678901234567890" = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const magnetB32 = parseMagnetUri(
    'magnet:?xt=urn:btih:GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&dn=TestBase32',
  );
  assert.equal(
    magnetB32.infoHash,
    Buffer.from('12345678901234567890').toString('hex'),
  );
});

test('parseReleaseName and pickBestFeedItem score and filter episodes accurately', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
    <channel>
      <item>
        <title>[GroupA] Adventure Part 7 - 07 (720p) [11223344].mkv</title>
        <link>magnet:?xt=urn:btih:1111111111111111111111111111111111111111</link>
        <torznab:attr name="seeders" value="40" />
      </item>
      <item>
        <title>[SubsPlease] Adventure Part 7 - 07 (1080p HEVC Dual-Audio) [AABBCCDD].mkv</title>
        <link>magnet:?xt=urn:btih:2222222222222222222222222222222222222222</link>
        <torznab:attr name="seeders" value="120" />
      </item>
      <item>
        <title>[SubsPlease] Adventure Part 7 - 08 (1080p) [DEADBEEF].mkv</title>
        <link>magnet:?xt=urn:btih:3333333333333333333333333333333333333333</link>
        <torznab:attr name="seeders" value="200" />
      </item>
    </channel>
  </rss>`;

  const items = parseTorrentFeedXml(xml);
  assert.equal(items.length, 3);
  assert.equal(items[1].parsedRelease.group, 'SubsPlease');
  assert.equal(items[1].parsedRelease.part, 7);
  assert.equal(items[1].parsedRelease.episode, 7);
  assert.equal(items[1].parsedRelease.resolution, '1080p');
  assert.equal(items[1].parsedRelease.crc32, 'AABBCCDD');

  const best = pickBestFeedItem(items, { part: 7, episode: 7, preferredResolution: '1080p' });
  assert.ok(best);
  assert.equal(best.magnetUri, 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222');

  const sxe = parseReleaseName('[Ember] Sample Show S02E07v2 [1080p][AV1].mkv');
  assert.equal(sxe.season, 2);
  assert.equal(sxe.episode, 7);
  assert.equal(sxe.version, 2);
});

test('Aria2RpcClient and QBittorrentClient send correct RPC/WebUI payloads', async () => {
  const saveDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-torrent-'));
  try {
    let aria2Calls = 0;
    const mockAriaFetch: typeof fetch = async (_url, init) => {
      aria2Calls++;
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.params[0], 'token:mysecret');
      if (body.method === 'aria2.addUri') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'gid-101' }));
      }
      if (body.method === 'aria2.tellStatus') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              gid: 'gid-101',
              status: 'complete',
              totalLength: '1000',
              completedLength: '1000',
              downloadSpeed: '5000',
              dir: saveDir,
              infoHash: '1111111111111111111111111111111111111111',
              files: [{ path: path.join(saveDir, 'ep.mkv'), length: '1000', completedLength: '1000' }],
            },
          }),
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'OK' }));
    };

    const aria = new Aria2RpcClient('http://mock.aria2/jsonrpc', 'mysecret', mockAriaFetch);
    const added = await aria.addTorrent({
      magnetUri: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111&dn=Ep',
      saveDir,
    });
    assert.equal(added.id, 'gid-101');
    const done = await aria.waitForCompletion(added.id, { pollIntervalMs: 5 });
    assert.equal(done.status, 'completed');
    assert.equal(done.files[0].path, path.join(saveDir, 'ep.mkv'));
    assert.ok(aria2Calls >= 2);

    const mockQbitFetch: typeof fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/v2/auth/login')) {
        return new Response('Ok.', {
          status: 200,
          headers: { 'Set-Cookie': 'SID=mock-session; Path=/' },
        });
      }
      assert.equal(new Headers(init?.headers).get('Cookie'), 'SID=mock-session');
      if (target.endsWith('/api/v2/torrents/add')) {
        return new Response('Ok.', { status: 200 });
      }
      if (target.includes('/api/v2/torrents/info')) {
        return new Response(
          JSON.stringify([
            {
              hash: '2222222222222222222222222222222222222222',
              name: 'Sample Ep 07.mkv',
              state: 'uploading',
              total_size: 2048,
              completed: 2048,
              dlspeed: 0,
              progress: 1,
              save_path: saveDir,
            },
          ]),
        );
      }
      if (target.includes('/api/v2/torrents/files')) {
        return new Response(JSON.stringify([{ name: 'Sample Ep 07.mkv', size: 2048, progress: 1 }]));
      }
      return new Response('Not found', { status: 404 });
    };

    const qbit = new QBittorrentClient('http://mock.qbit:8080', 'admin', 'pass', mockQbitFetch);
    const addedQ = await qbit.addTorrent({
      magnetUri: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222&dn=Ep',
      saveDir,
    });
    const st = await qbit.getStatus(addedQ.id);
    assert.equal(st.status, 'completed');
    assert.equal(st.files.length, 1);
  } finally {
    fs.rmSync(saveDir, { recursive: true, force: true });
  }
});
