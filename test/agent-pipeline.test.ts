import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JobOrchestrator } from '../src/agent/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import { StudioStore } from '../src/db/store.ts';
import { MockLLMProvider } from '../src/llm/provider.ts';
import { MockTorrentClient } from '../src/torrent/client.ts';
import { PipelineBus } from '../src/utils/logger.ts';

test('Full 5-agent pipeline completes end-to-end with QA repair loop, locked glossary, and cache reuse', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-e2e-'));
  let store: StudioStore | undefined;
  try {
    const baseConfig = loadConfig();
    const config = {
      ...baseConfig,
      dataDir: path.join(tmpRoot, 'data'),
      outputDir: path.join(tmpRoot, 'output'),
      downloadDir: path.join(tmpRoot, 'downloads'),
      llmProvider: 'mock' as const,
      torrentClient: 'mock' as const,
      batchSize: 2,
      contextWindow: 2,
      maxRepairPasses: 2,
    };

    const subFixture = path.join(tmpRoot, 'sample.ass');
    fs.writeFileSync(
      subFixture,
      `[Script Info]
Title: Test Episode
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,50,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.50,Default,Johnny,0,0,0,,{\\i1}Let's go, Gyro!{\\i0}
Dialogue: 0,0:00:04.00,0:00:07.00,Default,Narrator,0,0,0,,{\\pos(960,120)}Steel Ball Run
Dialogue: 0,0:00:08.00,0:00:10.00,Default,Johnny,0,0,0,,{\\p1}m 0 0 l 20 0 20 20{\\p0}
`,
      'utf8',
    );

    store = new StudioStore(config.dataDir);
    store.upsertGlossaryEntries([
      {
        seriesKey: 'test-series',
        sourceTerm: 'Gyro Zeppeli',
        targetTerm: 'جایرو زپلی (قفل)',
        category: 'character',
        locked: true,
      },
    ]);

    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({
      config,
      store,
      bus,
      llmFactory: () => new MockLLMProvider({ simulateRepairForCueIds: [1] }),
      torrentFactory: () => new MockTorrentClient(),
    });

    const { promise } = orchestrator.createAndStart({
      title: 'Test Series Episode 07',
      seriesKey: 'test-series',
      sourceType: 'magnet',
      sourceUri:
        'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=Test+Series+Ep+07.mkv',
      subtitleFilePath: subFixture,
      skipMux: true,
    });

    const job1 = await promise;
    assert.equal(job1.status, 'completed');
    assert.equal(job1.stats.translatableCues, 2);
    assert.equal(job1.stats.translatedCues, 2);
    assert.equal(job1.stats.repairPasses, 1);
    assert.equal(job1.stats.qaErrors, 0);
    assert.ok(job1.persianAssPath && fs.existsSync(job1.persianAssPath));
    assert.ok(job1.persianSrtPath && fs.existsSync(job1.persianSrtPath));
    assert.ok(job1.muxCommandPreview?.includes('mkvmerge'));

    const assContent = fs.readFileSync(job1.persianAssPath!, 'utf8');
    assert.ok(assContent.includes('{\\i1}'));
    assert.ok(assContent.includes('بزن بریم، جایرو!'));
    assert.ok(assContent.includes('{\\pos(960,120)}'));

    const glossary = store.getGlossary('test-series');
    const lockedGyro = glossary.find((g) => g.sourceTerm === 'Gyro Zeppeli');
    assert.equal(lockedGyro?.targetTerm, 'جایرو زپلی (قفل)');
    assert.equal(lockedGyro?.locked, true);

    const { promise: promise2 } = orchestrator.createAndStart({
      title: 'Test Series Episode 07 Repeat',
      seriesKey: 'test-series',
      sourceType: 'local_subtitle',
      sourceUri: subFixture,
    });
    const job2 = await promise2;
    assert.equal(job2.status, 'completed');
    assert.equal(job2.stats.cachedHits, 2);
  } finally {
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
