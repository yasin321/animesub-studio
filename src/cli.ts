import { execFile } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { JobOrchestrator } from './agent/orchestrator.ts';
import { loadConfig } from './config.ts';
import { StudioStore } from './db/store.ts';
import { runDoctor } from './media/doctor.ts';
import { probeMediaFile } from './media/probe.ts';
import { createStudioServer } from './server/api.ts';
import { parseMagnetUri, parseTorrentFile } from './torrent/bencode.ts';
import { fetchTorrentFeed } from './torrent/feed.ts';
import { parseReleaseName } from './torrent/release-parser.ts';
import type { JobInput, JobSourceType } from './types.ts';
import { PipelineBus } from './utils/logger.ts';

function printHelp(): void {
  console.log(`
AnimeSub Studio CLI (Node ${process.version})

Usage:
  node src/cli.ts <command> [options]

Commands:
  doctor                          Check ffmpeg, ffprobe, mkvmerge, mkvextract, aria2c, and LLM config
  serve [--port 4780]             Start Full-Stack Web UI & REST/SSE API server
  inspect <target>                Inspect .mkv/.mp4 tracks, .torrent file, magnet URI, or RSS/Torznab URL
  parse-release <filename>        Parse anime release filename (group, part, episode, codec, score)
  translate <subtitle-file>       Translate an .ass/.srt/.vtt file to Persian (.fa.ass & .fa.srt)
  run --source <type> --uri <val> Run full 5-agent pipeline (download/extract/glossary/translate/QA/mux)

Run Options:
  --source <type>     local_video | local_subtitle | magnet | torrent_file | rss_feed
  --uri <value>       File path, magnet URI, or RSS/Torznab feed URL
  --title <name>      Episode title (used for glossary & output filename)
  --series <key>      Series glossary key (optional)
  --sub <path>        Optional external .ass/.srt subtitle file paired with local_video
  --lang <code>       Preferred subtitle language (default: eng)
  --part <num>        Optional part filter for RSS/Torznab feeds
  --episode <num>     Optional episode filter for RSS/Torznab feeds
  --tone <text>       Translation tone guide
  --font <path>       Optional .ttf/.otf font to attach to SoftSub MKV
  --skip-mux          Only emit .fa.ass and .fa.srt without MKV muxing
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const config = loadConfig();

  if (cmd === 'doctor') {
    const report = await runDoctor(config);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === 'parse-release') {
    const target = args.slice(1).join(' ').trim();
    if (!target) throw new Error('Release filename argument is required');
    console.log(JSON.stringify(parseReleaseName(target), null, 2));
    return;
  }

  if (cmd === 'inspect') {
    const target = args[1];
    if (!target) throw new Error('Target path, magnet URI, or feed URL is required');
    if (target.startsWith('magnet:?')) {
      const magnet = parseMagnetUri(target);
      console.log(
        JSON.stringify(
          {
            kind: 'magnet',
            magnet,
            parsed: magnet.displayName ? parseReleaseName(magnet.displayName) : undefined,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (/^https?:\/\//i.test(target)) {
      const items = await fetchTorrentFeed(target);
      console.log(JSON.stringify({ kind: 'feed', count: items.length, items: items.slice(0, 20) }, null, 2));
      return;
    }
    if (target.toLowerCase().endsWith('.torrent')) {
      const meta = parseTorrentFile(path.resolve(target));
      console.log(JSON.stringify({ kind: 'torrent', meta, parsed: parseReleaseName(meta.name) }, null, 2));
      return;
    }
    const probe = await probeMediaFile(path.resolve(target), config);
    console.log(JSON.stringify(probe, null, 2));
    return;
  }

  if (cmd === 'serve') {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        open: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
    const port = values.port ? Number.parseInt(values.port, 10) : config.port;
    const host = values.host ?? config.host;

    const store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    const orchestrator = new JobOrchestrator({ config, store, bus });
    const server = createStudioServer({ store, bus, orchestrator });

    server.listen(port, host, () => {
      const url = `http://${host}:${port}`;
      console.log(`AnimeSub Studio running at ${url}`);
      console.log(`SQLite DB: ${store.dbPath}`);
      if (values.open) {
        if (process.platform === 'win32') {
          execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
        } else if (process.platform === 'darwin') {
          execFile('open', [url], () => {});
        } else {
          execFile('xdg-open', [url], () => {});
        }
      }
    });
    return;
  }

  if (cmd === 'translate' || cmd === 'run') {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      options: {
        source: { type: 'string' },
        uri: { type: 'string' },
        title: { type: 'string' },
        series: { type: 'string' },
        sub: { type: 'string' },
        lang: { type: 'string' },
        part: { type: 'string' },
        episode: { type: 'string' },
        tone: { type: 'string' },
        font: { type: 'string' },
        'skip-mux': { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });

    const sourceType: JobSourceType =
      cmd === 'translate'
        ? 'local_subtitle'
        : ((values.source as JobSourceType | undefined) ?? 'local_video');
    const sourceUri =
      cmd === 'translate' ? (positionals[0] ?? values.uri ?? '') : (values.uri ?? positionals[0] ?? '');

    if (!sourceUri) {
      throw new Error('Missing input path or URI (--uri or positional file)');
    }

    const input: JobInput = {
      title: values.title ?? path.basename(sourceUri, path.extname(sourceUri)),
      seriesKey: values.series,
      sourceType,
      sourceUri,
      subtitleFilePath: values.sub,
      preferredLanguage: values.lang ?? 'eng',
      toneGuide: values.tone,
      fontPath: values.font,
      skipMux: values['skip-mux'],
      episodeFilter:
        values.part || values.episode
          ? {
              part: values.part ? Number(values.part) : undefined,
              episode: values.episode ? Number(values.episode) : undefined,
            }
          : undefined,
    };

    const store = new StudioStore(config.dataDir);
    const bus = new PipelineBus();
    bus.on('event', (evt) => {
      console.log(`[${evt.timestamp.slice(11, 19)}] [${evt.agent}] [${evt.level.toUpperCase()}] ${evt.message}`);
    });

    const orchestrator = new JobOrchestrator({ config, store, bus });
    const { job, promise } = orchestrator.createAndStart(input);
    console.log(`Started job ${job.id} (${job.title})`);
    const finalJob = await promise;
    store.close();

    console.log('\n--- Job Summary ---');
    console.log(JSON.stringify(finalJob, null, 2));
    if (finalJob.status === 'failed') {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
