import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { JobOrchestrator } from '../src/agent/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { StudioStore } from '../src/db/store.ts';
import { MockLLMProvider } from '../src/llm/provider.ts';
import { createStudioRequestHandler } from '../src/server/api.ts';
import { MockTorrentClient } from '../src/torrent/client.ts';
import { PipelineBus } from '../src/utils/logger.ts';

async function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: string,
  urlPath: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | number | string[]>; text: string }> {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
  const req = Readable.from(payload.length ? [payload] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = urlPath;
  req.headers = { host: '127.0.0.1:4780', ...extraHeaders };

  const chunks: Buffer[] = [];
  const resHeaders: Record<string, string | number | string[]> = {};
  let statusCode = 200;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
    final(cb) {
      cb();
      resolveDone();
    },
  }) as unknown as ServerResponse;

  res.statusCode = 200;
  res.writeHead = ((code: number, headers?: Record<string, string | number | string[]>) => {
    statusCode = code;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        resHeaders[k.toLowerCase()] = v;
      }
    }
    return res;
  }) as ServerResponse['writeHead'];
  res.setHeader = ((name: string, val: string | number | string[]) => {
    resHeaders[name.toLowerCase()] = val;
    return res;
  }) as ServerResponse['setHeader'];

  await handler(req, res);
  await donePromise;

  return {
    status: statusCode,
    headers: resHeaders,
    text: Buffer.concat(chunks).toString('utf8'),
  };
}

test('Full-stack HTTP API handles settings masking, jobs, cue editing, remux, glossary, and downloads', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-server-'));
  let store: StudioStore | undefined;

  try {
    const baseConfig = loadConfig();
    const config = {
      ...baseConfig,
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
      geminiApiKey: 'AIzaSySecretTestKey123456',
    };

    const subPath = path.join(tmpRoot, 'ep7.srt');
    fs.writeFileSync(
      subPath,
      `1
00:00:01,000 --> 00:00:03,500
Let's go, Gyro!
`,
      'utf8',
    );

    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => new MockLLMProvider(),
      torrentFactory: () => new MockTorrentClient(),
    });
    const handler = createStudioRequestHandler({ store, bus, orchestrator });

    // 1. HTML Frontend served
    const htmlRes = await invokeHandler(handler, 'GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('AnimeSub Studio'));

    // 2. Settings masks secrets
    const settingsRes = await invokeHandler(handler, 'GET', '/api/settings');
    assert.equal(settingsRes.status, 200);
    const settings = JSON.parse(settingsRes.text) as Record<string, unknown>;
    assert.equal(settings.geminiApiKey, 'AIza...3456');
    assert.equal(settings.hasGeminiKey, true);

    // 3. Doctor endpoint
    const docRes = await invokeHandler(handler, 'GET', '/api/doctor');
    assert.equal(docRes.status, 200);
    const doc = JSON.parse(docRes.text) as { nodeVersion: string };
    assert.ok(doc.nodeVersion.startsWith('v'));

    // 4. Glossary CRUD
    const gPost = await invokeHandler(handler, 'POST', '/api/glossary', {
      seriesKey: 'jojo-sbr',
      sourceTerm: 'Steel Ball',
      targetTerm: 'گوی فولادی',
      category: 'ability',
      locked: true,
    });
    assert.equal(gPost.status, 200);
    const gGet = await invokeHandler(handler, 'GET', '/api/glossary?seriesKey=jojo-sbr');
    assert.ok(gGet.text.includes('گوی فولادی'));

    // 5. Create job & wait for completion
    const createRes = await invokeHandler(handler, 'POST', '/api/jobs', {
      title: 'Server Test Ep 07',
      sourceType: 'local_subtitle',
      sourceUri: subPath,
    });
    assert.equal(createRes.status, 201);
    const { job } = JSON.parse(createRes.text) as { job: { id: string } };

    const finalJob = await orchestrator.waitForJob(job.id);
    assert.equal(finalJob?.status, 'completed');

    // 6. Edit cue manually & remux
    const patchRes = await invokeHandler(handler, 'PATCH', `/api/jobs/${job.id}/cues/1`, {
      translatedText: 'حرکت کنیم، جایرو!',
    });
    assert.equal(patchRes.status, 200);

    const remuxRes = await invokeHandler(handler, 'POST', `/api/jobs/${job.id}/remux`);
    assert.equal(remuxRes.status, 200);

    // 7. Download ASS & SRT
    const dlAss = await invokeHandler(handler, 'GET', `/api/jobs/${job.id}/download/ass`);
    assert.equal(dlAss.status, 200);
    assert.ok(dlAss.text.includes('حرکت کنیم، جایرو!'));

    const dlSrt = await invokeHandler(handler, 'GET', `/api/jobs/${job.id}/download/srt`);
    assert.equal(dlSrt.status, 200);
    assert.ok(dlSrt.text.includes('حرکت کنیم، جایرو!'));

    // 8. Drag & drop upload endpoint (allowed vs rejected extensions)
    const uploadOk = await invokeHandler(handler, 'POST', '/api/upload', {
      fileName: 'dropped.srt',
      contentBase64: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n', 'utf8').toString('base64'),
    });
    assert.equal(uploadOk.status, 201);
    const upBody = JSON.parse(uploadOk.text) as { filePath: string };
    assert.ok(fs.existsSync(upBody.filePath));

    const uploadBad = await invokeHandler(handler, 'POST', '/api/upload', {
      fileName: 'malware.exe',
      contentBase64: Buffer.from('MZ').toString('base64'),
    });
    assert.equal(uploadBad.status, 400);

    // 9. Local filesystem browser endpoint
    const browseRoots = await invokeHandler(handler, 'GET', '/api/fs/browse');
    assert.equal(browseRoots.status, 200);
    const browseTmp = await invokeHandler(
      handler,
      'GET',
      `/api/fs/browse?dir=${encodeURIComponent(tmpRoot)}`,
    );
    assert.equal(browseTmp.status, 200);
    assert.ok(browseTmp.text.includes('ep7.srt'));

    const browseMiss = await invokeHandler(
      handler,
      'GET',
      `/api/fs/browse?dir=${encodeURIComponent(path.join(tmpRoot, 'does-not-exist'))}`,
    );
    assert.equal(browseMiss.status, 404);

    // 10. Video preview HTTP 206 Byte-Range streaming
    const videoFixture = path.join(tmpRoot, 'preview.mp4');
    fs.writeFileSync(videoFixture, Buffer.from('0123456789ABCDEF', 'ascii'));
    store.updateJob(job.id, { videoPath: videoFixture });

    const rangeOk = await invokeHandler(handler, 'GET', `/api/jobs/${job.id}/video`, undefined, {
      range: 'bytes=0-4',
    });
    assert.equal(rangeOk.status, 206);
    assert.equal(rangeOk.text, '01234');
    assert.equal(rangeOk.headers['content-range'], 'bytes 0-4/16');

    const rangeOob = await invokeHandler(handler, 'GET', `/api/jobs/${job.id}/video`, undefined, {
      range: 'bytes=100-200',
    });
    assert.equal(rangeOob.status, 416);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
