import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { JobOrchestrator } from '../src/agent/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { StudioStore } from '../src/db/store.ts';
import { createLLMProvider, type LLMProvider } from '../src/llm/provider.ts';
import { createStudioRequestHandler } from '../src/server/api.ts';
import { fetchTorrentFeed } from '../src/torrent/feed.ts';
import { MockTorrentClient } from '../src/torrent/client.ts';
import { PipelineBus } from '../src/utils/logger.ts';

test('All 4 real LLM provider drivers serialize requests, retry 429s, and parse responses accurately', async () => {
  const base = loadConfig();

  // 1. Gemini (with simulated 429 on first attempt)
  let geminiAttempts = 0;
  const gemini = createLLMProvider(
    { ...base, llmProvider: 'gemini', llmModel: 'gemini-2.5-flash', geminiApiKey: 'g-key' },
    async (url, init) => {
      geminiAttempts++;
      assert.ok(String(url).includes('key=g-key'));
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.generationConfig.responseMimeType, 'application/json');
      if (geminiAttempts === 1) return new Response('rate limit', { status: 429 });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"translations":[{"id":1,"text":"سلام"}]}' }] } }],
        }),
      );
    },
  );
  const gRes = await gemini.generateJson<{ translations: Array<{ id: number; text: string }> }>(
    'sys',
    'usr',
  );
  assert.equal(geminiAttempts, 2);
  assert.equal(gRes.translations[0].text, 'سلام');

  // 2. OpenAI-compatible
  const openai = createLLMProvider(
    {
      ...base,
      llmProvider: 'openai',
      llmModel: 'gpt-4o-mini',
      openaiApiKey: 'o-key',
      openaiBaseUrl: 'https://openrouter.example/v1',
    },
    async (url, init) => {
      assert.equal(String(url), 'https://openrouter.example/v1/chat/completions');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer o-key');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"ok":true}\n```' } }],
        }),
      );
    },
  );
  const oRes = await openai.generateJson<{ ok: boolean }>('sys', 'usr');
  assert.equal(oRes.ok, true);

  // 3. Anthropic
  const anthropic = createLLMProvider(
    { ...base, llmProvider: 'anthropic', llmModel: 'claude-sonnet-4', anthropicApiKey: 'a-key' },
    async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('x-api-key'), 'a-key');
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '{"terms":[]}' }] }),
      );
    },
  );
  const aRes = await anthropic.generateJson<{ terms: unknown[] }>('sys', 'usr');
  assert.deepEqual(aRes.terms, []);

  // 4. Ollama
  const ollama = createLLMProvider(
    { ...base, llmProvider: 'ollama', llmModel: 'qwen2.5:14b', ollamaBaseUrl: 'http://ollama.local:11434' },
    async (url) => {
      assert.equal(String(url), 'http://ollama.local:11434/api/chat');
      return new Response(JSON.stringify({ message: { content: '{"status":"ok"}' } }));
    },
  );
  const olRes = await ollama.generateJson<{ status: string }>('sys', 'usr');
  assert.equal(olRes.status, 'ok');
});

test('fetchTorrentFeed enforces http/https and surfaces HTTP failures cleanly', async () => {
  await assert.rejects(() => fetchTorrentFeed('ftp://invalid.example/rss'), /http:\/\/ or https:\/\//);
  await assert.rejects(
    () => fetchTorrentFeed('https://feed.example/rss', async () => new Response('down', { status: 503 })),
    /HTTP 503/,
  );

  const items = await fetchTorrentFeed(
    'https://feed.example/rss',
    async () =>
      new Response(
        '<rss><channel><item><title>[Group] Show - 07 (1080p).mkv</title><link>magnet:?xt=urn:btih:1111111111111111111111111111111111111111</link></item></channel></rss>',
      ),
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].parsedRelease.episode, 7);
});

test('Crash-resume & failure isolation: partial batch failure persists cues and warms SQLite cache for recovery', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-crash-'));
  let store: StudioStore | undefined;
  try {
    const config = {
      ...loadConfig(),
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
      batchSize: 1,
      contextWindow: 1,
      maxRepairPasses: 1,
    };

    const subPath = path.join(tmpRoot, 'two-cues.srt');
    fs.writeFileSync(
      subPath,
      `1
00:00:01,000 --> 00:00:03,000
First line works

2
00:00:04,000 --> 00:00:06,000
Second line triggers crash
`,
      'utf8',
    );

    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();

    // LLM that succeeds on glossary + batch 1, then throws fatal error on batch 2
    let translateCallCount = 0;
    const flakyLlm: LLMProvider = {
      name: 'mock',
      model: 'flaky-test',
      async generateJson<T>(_sys: string, usr: string): Promise<T> {
        const body = JSON.parse(usr) as {
          task?: string;
          items?: Array<{ id: number; text: string }>;
        };
        if (body.task === 'extract_glossary') return { terms: [] } as T;
        translateCallCount++;
        if (translateCallCount === 2) {
          throw new Error('Fatal LLM outage mid-episode');
        }
        return {
          translations: (body.items ?? []).map((it) => ({
            id: it.id,
            text: `ترجمه خط ${it.id}`,
          })),
        } as T;
      },
    };

    const orchestrator1 = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => flakyLlm,
    });

    const { job: failedStart, promise: failedPromise } = orchestrator1.createAndStart({
      title: 'Crash Test Ep 07',
      seriesKey: 'crash-series',
      sourceType: 'local_subtitle',
      sourceUri: subPath,
    });

    const failedJob = await failedPromise;
    assert.equal(failedJob.status, 'failed');
    assert.ok(failedJob.errorMessage?.includes('Fatal LLM outage'));

    // Verify cue 1 was persisted and cue 2 stayed untranslated
    const savedCues = store.getJobCues(failedStart.id);
    assert.equal(savedCues[0].translatedText?.includes('ترجمه خط 1'), true);
    assert.equal(savedCues[1].translatedText, undefined);

    // Recovery run with healthy LLM: cue 1 must hit cache, only cue 2 calls translate!
    let healthyTranslateCalls = 0;
    const healthyLlm: LLMProvider = {
      name: 'mock',
      model: 'flaky-test', // same provider+model key -> reuses SQLite translation_cache
      async generateJson<T>(_sys: string, usr: string): Promise<T> {
        const body = JSON.parse(usr) as {
          task?: string;
          items?: Array<{ id: number; text: string }>;
        };
        if (body.task === 'extract_glossary') return { terms: [] } as T;
        healthyTranslateCalls++;
        return {
          translations: (body.items ?? []).map((it) => ({
            id: it.id,
            text: `ترجمه خط ${it.id}`,
          })),
        } as T;
      },
    };

    const orchestrator2 = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => healthyLlm,
    });

    const { promise: recoveredPromise } = orchestrator2.createAndStart({
      title: 'Crash Test Ep 07 Retry',
      seriesKey: 'crash-series',
      sourceType: 'local_subtitle',
      sourceUri: subPath,
    });

    const recovered = await recoveredPromise;
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.stats.cachedHits, 1);
    assert.equal(healthyTranslateCalls, 1);

    // Cascade delete check
    assert.equal(store.deleteJob(failedStart.id), true);
    assert.equal(store.getJobCues(failedStart.id).length, 0);
    assert.equal(store.listEvents(failedStart.id).length, 0);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Active job cancellation aborts in-flight LLM request cleanly without hanging', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-cancel-'));
  let store: StudioStore | undefined;
  try {
    const config = {
      ...loadConfig(),
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
    };

    const subPath = path.join(tmpRoot, 'slow.srt');
    fs.writeFileSync(subPath, `1\n00:00:01,000 --> 00:00:02,000\nHello world\n`, 'utf8');

    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();

    const slowAbortableLlm: LLMProvider = {
      name: 'mock',
      model: 'slow',
      generateJson<T>(_sys: string, _usr: string, opts?: { signal?: AbortSignal }): Promise<T> {
        return new Promise<T>((_resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted by signal'));
          if (opts?.signal?.aborted) return onAbort();
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    };

    const orchestrator = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => slowAbortableLlm,
    });

    const { job, promise } = orchestrator.createAndStart({
      title: 'Cancel Test',
      sourceType: 'local_subtitle',
      sourceUri: subPath,
    });

    // Wait briefly until GlossaryAgent is awaiting slowAbortableLlm, then cancel
    await new Promise((r) => setTimeout(r, 30));
    const cancelled = orchestrator.cancelJob(job.id);
    assert.equal(cancelled, true);

    const finalJob = await promise;
    assert.equal(finalJob.status, 'cancelled');
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Concurrency & soak test: 10 parallel jobs finish cleanly with zero SQLite lock errors', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-soak-'));
  let store: StudioStore | undefined;
  try {
    const config = {
      ...loadConfig(),
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
      batchSize: 2,
    };

    const subFiles: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const p = path.join(tmpRoot, `ep${i}.srt`);
      fs.writeFileSync(
        p,
        `1\n00:00:01,000 --> 00:00:03,000\nEpisode ${i} line one\n\n2\n00:00:04,000 --> 00:00:06,000\nEpisode ${i} line two\n`,
        'utf8',
      );
      subFiles.push(p);
    }

    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => createLLMProvider(config),
      torrentFactory: () => new MockTorrentClient(),
    });

    const launches = subFiles.map((file, idx) =>
      orchestrator.createAndStart({
        title: `Concurrent Show Ep ${idx + 1}`,
        seriesKey: `series-${idx + 1}`,
        sourceType: 'local_subtitle',
        sourceUri: file,
      }),
    );

    const results = await Promise.all(launches.map((l) => l.promise));
    for (const job of results) {
      assert.equal(job.status, 'completed');
      assert.equal(job.stats.translatedCues, 2);
      assert.equal(job.stats.qaErrors, 0);
      assert.ok(job.persianAssPath && fs.existsSync(job.persianAssPath));
      assert.ok(job.persianSrtPath && fs.existsSync(job.persianSrtPath));
    }
    assert.equal(store.listJobs(50).length, 10);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('SSE stream emits real-time events and cleans up all PipelineBus listeners on disconnect', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-sse-'));
  let store: StudioStore | undefined;
  try {
    const config = {
      ...loadConfig(),
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
    };
    store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({ config, store, bus });
    const handler = createStudioRequestHandler({ store, bus, orchestrator });

    const reqEmitter = new EventEmitter();
    const req = Object.assign(Readable.from([]), {
      method: 'GET',
      url: '/api/jobs/job-sse-test/stream',
      headers: { host: '127.0.0.1:4780' },
      on: reqEmitter.on.bind(reqEmitter),
      once: reqEmitter.once.bind(reqEmitter),
      off: reqEmitter.off.bind(reqEmitter),
      emit: reqEmitter.emit.bind(reqEmitter),
    }) as unknown as IncomingMessage;

    const written: string[] = [];
    const res = new Writable({
      write(chunk, _e, cb) {
        written.push(chunk.toString());
        cb();
      },
    }) as unknown as ServerResponse;
    res.writeHead = (() => res) as ServerResponse['writeHead'];
    res.setHeader = (() => res) as ServerResponse['setHeader'];

    await handler(req, res);
    assert.equal(bus.listenerCount('job:job-sse-test'), 1);
    assert.equal(bus.listenerCount('state:job-sse-test'), 1);

    bus.emitJobEvent({
      jobId: 'job-sse-test',
      agent: 'TranslatorAgent',
      level: 'info',
      stage: 'translating',
      message: 'Batch 1/1',
      timestamp: new Date().toISOString(),
    });
    bus.emitJobState('job-sse-test', 'translating', 60);

    const payload = written.join('');
    assert.ok(payload.includes('event: agent_event'));
    assert.ok(payload.includes('Batch 1/1'));
    assert.ok(payload.includes('event: job_state'));

    // Disconnect client and confirm zero leaked listeners or keepalive timers
    reqEmitter.emit('close');
    assert.equal(bus.listenerCount('job:job-sse-test'), 0);
    assert.equal(bus.listenerCount('state:job-sse-test'), 0);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
