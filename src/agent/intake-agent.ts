import fs from 'node:fs';
import path from 'node:path';
import { extractSubtitleTrack } from '../media/extractor.ts';
import { isTextSubtitleTrack, pickBestSubtitleTrack, probeMediaFile } from '../media/probe.ts';
import { parseSubtitleContent } from '../subtitle/parser.ts';
import { parseTorrentFile } from '../torrent/bencode.ts';
import { fetchTorrentFeed } from '../torrent/feed.ts';
import { parseReleaseName, pickBestFeedItem } from '../torrent/release-parser.ts';
import type { JobInput, SubtitleDocument } from '../types.ts';
import type { AgentContext } from './base.ts';

export interface IntakeResult {
  videoPath?: string;
  extractedSubPath: string;
  subtitleDoc: SubtitleDocument;
  detectedTitle: string;
}

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.webm', '.avi', '.mov']);
const SUB_EXTS = new Set(['.ass', '.ssa', '.srt', '.vtt']);

function pickVideoFromFiles(files: Array<{ path: string; length: number }>): string | null {
  const videos = files.filter((f) => VIDEO_EXTS.has(path.extname(f.path).toLowerCase()));
  if (videos.length === 0) return null;
  videos.sort((a, b) => {
    const scoreA = parseReleaseName(path.basename(a.path)).score;
    const scoreB = parseReleaseName(path.basename(b.path)).score;
    if (b.length !== a.length) return b.length - a.length;
    return scoreB - scoreA;
  });
  return videos[0].path;
}

function pickSidecarSubtitle(
  files: Array<{ path: string; length: number }>,
  videoPath: string,
): string | null {
  const subs = files.filter((f) => SUB_EXTS.has(path.extname(f.path).toLowerCase()));
  if (subs.length === 0) return null;
  const videoBase = path.basename(videoPath, path.extname(videoPath)).toLowerCase();
  const exact = subs.find((s) => path.basename(s.path).toLowerCase().startsWith(videoBase));
  return exact?.path ?? subs[0].path;
}

export async function runIntakeAgent(
  ctx: AgentContext,
  input: JobInput,
): Promise<IntakeResult> {
  ctx.checkCancelled();
  ctx.updateJob({ status: 'intaking', progress: 5 });
  ctx.emit('IntakeAgent', 'info', 'intaking', `Starting intake for source type "${input.sourceType}"`);

  let videoPath: string | undefined;
  let subtitlePath: string | undefined = input.subtitleFilePath;

  if (input.sourceType === 'local_subtitle') {
    const resolved = path.resolve(input.sourceUri);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Subtitle file not found: ${resolved}`);
    }
    subtitlePath = resolved;
  } else if (input.sourceType === 'local_video') {
    const resolved = path.resolve(input.sourceUri);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Video file not found: ${resolved}`);
    }
    videoPath = resolved;
  } else if (
    input.sourceType === 'magnet' ||
    input.sourceType === 'torrent_file' ||
    input.sourceType === 'rss_feed'
  ) {
    ctx.updateJob({ status: 'downloading', progress: 10 });
    let magnetUri: string | undefined;
    let torrentFilePath: string | undefined;

    if (input.sourceType === 'rss_feed') {
      const feedUrl = input.sourceUri || ctx.config.customFeedUrl;
      if (!feedUrl) {
        throw new Error('RSS/Torznab feed URL is required for rss_feed source type');
      }
      ctx.emit('IntakeAgent', 'info', 'downloading', `Fetching user feed: ${feedUrl}`);
      const items = await fetchTorrentFeed(feedUrl);
      const best = pickBestFeedItem(items, input.episodeFilter);
      if (!best) {
        throw new Error('No matching release found in the provided RSS/Torznab feed');
      }
      ctx.emit('IntakeAgent', 'success', 'downloading', `Selected release: ${best.title}`, {
        score: best.parsedRelease.score,
        seeders: best.seeders,
      });
      magnetUri = best.magnetUri;
      if (!magnetUri && best.torrentUrl) {
        const res = await fetch(best.torrentUrl, { signal: ctx.signal });
        if (!res.ok) throw new Error(`Failed to fetch .torrent from feed: HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const tmpTorrent = path.join(ctx.config.downloadDir, `${ctx.jobId}.torrent`);
        fs.mkdirSync(ctx.config.downloadDir, { recursive: true });
        fs.writeFileSync(tmpTorrent, buf);
        torrentFilePath = tmpTorrent;
      }
    } else if (input.sourceType === 'torrent_file') {
      const resolved = path.resolve(input.sourceUri);
      if (!fs.existsSync(resolved)) {
        throw new Error(`Torrent file not found: ${resolved}`);
      }
      const meta = parseTorrentFile(resolved);
      ctx.emit('IntakeAgent', 'info', 'downloading', `Parsed .torrent: ${meta.name}`, {
        infoHash: meta.infoHash,
        files: meta.files.length,
        totalBytes: meta.totalBytes,
      });
      torrentFilePath = resolved;
    } else {
      magnetUri = input.sourceUri;
    }

    const jobDownloadDir = path.join(ctx.config.downloadDir, ctx.jobId);
    const added = await ctx.torrentClient.addTorrent({
      magnetUri,
      torrentFilePath,
      saveDir: jobDownloadDir,
    });
    ctx.emit('IntakeAgent', 'info', 'downloading', `Queued torrent (${added.id}) via ${ctx.torrentClient.kind}`, added);

    let lastLogPct = -10;
    const completed = await ctx.torrentClient.waitForCompletion(added.id, {
      onProgress: (st) => {
        ctx.checkCancelled();
        const pct = Math.round(st.progress * 100);
        const mappedProgress = 10 + st.progress * 25;
        ctx.updateJob({ status: 'downloading', progress: mappedProgress });
        if (pct - lastLogPct >= 15) {
          lastLogPct = pct;
          ctx.emit(
            'IntakeAgent',
            'info',
            'downloading',
            `Torrent progress: ${pct}% (${Math.round(st.downloadSpeedBps / 1024)} KB/s)`,
          );
        }
      },
    });

    const chosenVideo = pickVideoFromFiles(completed.files);
    if (!chosenVideo) {
      throw new Error('Completed torrent did not contain a supported video file (.mkv/.mp4)');
    }
    videoPath = chosenVideo;
    if (!subtitlePath) {
      subtitlePath = pickSidecarSubtitle(completed.files, chosenVideo) ?? undefined;
    }
    ctx.emit('IntakeAgent', 'success', 'downloading', `Download complete: ${path.basename(videoPath)}`);
  }

  ctx.checkCancelled();

  if (videoPath && !subtitlePath) {
    ctx.updateJob({ status: 'probing', progress: 38, videoPath });
    const probe = await probeMediaFile(videoPath, ctx.config);
    ctx.emit('IntakeAgent', 'info', 'probing', `Probed ${probe.tracks.length} track(s) using ${probe.probeEngine}`, {
      tracks: probe.tracks,
    });

    const chosenTrack = pickBestSubtitleTrack(probe, {
      preferredTrackIndex: input.subtitleTrackIndex,
      preferredLanguage: input.preferredLanguage ?? 'eng',
    });
    if (!chosenTrack) {
      throw new Error(`No subtitle tracks found inside "${path.basename(videoPath)}". You may provide an external .ass/.srt file.`);
    }
    if (!isTextSubtitleTrack(chosenTrack)) {
      throw new Error(`Best subtitle track #${chosenTrack.index} is bitmap (${chosenTrack.codec}) and requires OCR.`);
    }

    ctx.updateJob({ status: 'extracting', progress: 42 });
    const workDir = path.join(ctx.config.outputDir, ctx.jobId, 'work');
    const extracted = await extractSubtitleTrack(
      videoPath,
      chosenTrack,
      probe,
      workDir,
      ctx.config,
    );
    subtitlePath = extracted.subtitlePath;
    ctx.emit(
      'IntakeAgent',
      'success',
      'extracting',
      `Extracted subtitle track #${chosenTrack.index} (${chosenTrack.language ?? 'und'}) via ${extracted.engine}`,
      { subtitlePath },
    );
  } else if (videoPath) {
    ctx.updateJob({ videoPath, progress: 42 });
  }

  if (!subtitlePath || !fs.existsSync(subtitlePath)) {
    throw new Error(`Subtitle file missing or unreadable: ${subtitlePath ?? 'none'}`);
  }

  const rawContent = fs.readFileSync(subtitlePath, 'utf8');
  const subtitleDoc = parseSubtitleContent(rawContent, path.basename(subtitlePath));
  const translatableCount = subtitleDoc.cues.filter((c) => !c.nonTranslatable).length;

  ctx.updateJob({
    videoPath,
    extractedSubPath: subtitlePath,
    progress: 45,
    stats: {
      totalCues: subtitleDoc.cues.length,
      translatableCues: translatableCount,
      translatedCues: 0,
      cachedHits: 0,
      qaErrors: 0,
      qaWarnings: 0,
      repairPasses: 0,
    },
  });

  ctx.store.saveJobCues(ctx.jobId, subtitleDoc.cues);
  ctx.emit(
    'IntakeAgent',
    'success',
    'extracting',
    `Parsed ${subtitleDoc.cues.length} cues (${translatableCount} translatable) in ${subtitleDoc.format.toUpperCase()} format`,
  );

  return {
    videoPath,
    extractedSubPath: subtitlePath,
    subtitleDoc,
    detectedTitle: input.title || path.basename(videoPath || subtitlePath),
  };
}
