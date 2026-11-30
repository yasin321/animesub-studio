import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, MediaProbeResult, MediaTrack } from '../types.ts';
import { findBinary, runBinary } from '../utils/exec.ts';
import { inferSubtitleExtension, isTextSubtitleTrack } from './probe.ts';

export interface ExtractionResult {
  subtitlePath: string;
  extension: '.ass' | '.ssa' | '.srt' | '.vtt';
  engine: 'mkvextract' | 'ffmpeg';
}

export async function extractSubtitleTrack(
  videoPath: string,
  track: MediaTrack,
  probe: MediaProbeResult,
  outputDir: string,
  config?: AppConfig,
): Promise<ExtractionResult> {
  if (!isTextSubtitleTrack(track)) {
    throw new Error(
      `Subtitle track #${track.index} uses bitmap codec "${track.codec}" (e.g. PGS/VobSub), which requires OCR before text translation.`,
    );
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const ext = inferSubtitleExtension(track.codec);
  const base = path.basename(videoPath, path.extname(videoPath));
  const subtitlePath = path.join(outputDir, `${base}.track${track.index}${ext}`);

  const mkvextract = findBinary('mkvextract', config?.mkvextractPath);
  if (mkvextract && probe.probeEngine === 'mkvmerge') {
    await runBinary(mkvextract, [
      videoPath,
      'tracks',
      `${track.index}:${subtitlePath}`,
    ]);
    return { subtitlePath, extension: ext, engine: 'mkvextract' };
  }

  const ffmpeg = findBinary('ffmpeg', config?.ffmpegPath);
  if (ffmpeg) {
    const streamSpecifier =
      probe.probeEngine === 'ffprobe' ? `0:${track.index}` : `0:s:0`;
    await runBinary(ffmpeg, [
      '-y',
      '-i',
      videoPath,
      '-map',
      streamSpecifier,
      '-c:s',
      'copy',
      subtitlePath,
    ]);
    return { subtitlePath, extension: ext, engine: 'ffmpeg' };
  }

  throw new Error(
    'Cannot extract embedded subtitle: neither mkvextract (MKVToolNix) nor ffmpeg is installed on this system.',
  );
}
