import path from 'node:path';
import type { AppConfig, MediaProbeResult, MediaTrack } from '../types.ts';
import { findBinary, runBinary } from '../utils/exec.ts';
import { inspectMatroskaFile } from './ebml.ts';

interface MkvMergeIdentifyJson {
  container?: {
    type?: string;
    properties?: {
      duration?: number;
    };
  };
  tracks?: Array<{
    id: number;
    type: string;
    codec: string;
    properties?: {
      number?: number;
      language?: string;
      language_ietf?: string;
      track_name?: string;
      default_track?: boolean;
      forced_track?: boolean;
    };
  }>;
  attachments?: Array<{
    id: number;
    file_name: string;
    content_type: string;
  }>;
}

interface FfprobeJson {
  format?: {
    format_name?: string;
    duration?: string;
  };
  streams?: Array<{
    index: number;
    codec_type?: string;
    codec_name?: string;
    disposition?: {
      default?: number;
      forced?: number;
    };
    tags?: {
      language?: string;
      title?: string;
      filename?: string;
      mimetype?: string;
    };
  }>;
}

export async function probeMediaFile(
  filePath: string,
  config?: AppConfig,
): Promise<MediaProbeResult> {
  const mkvmerge = findBinary('mkvmerge', config?.mkvmergePath);
  const ext = path.extname(filePath).toLowerCase();

  if (mkvmerge && (ext === '.mkv' || ext === '.webm' || ext === '.mka')) {
    try {
      const { stdout } = await runBinary(mkvmerge, ['-J', filePath]);
      const data = JSON.parse(stdout) as MkvMergeIdentifyJson;
      const tracks: MediaTrack[] = (data.tracks ?? []).map((t, idx) => ({
        index: t.id,
        trackNumber: t.properties?.number ?? t.id + 1,
        type:
          t.type === 'video' || t.type === 'audio' || t.type === 'subtitles'
            ? (t.type === 'subtitles' ? 'subtitle' : t.type)
            : 'unknown',
        codec: t.codec,
        language: t.properties?.language_ietf || t.properties?.language || 'und',
        title: t.properties?.track_name,
        isDefault: Boolean(t.properties?.default_track),
        isForced: Boolean(t.properties?.forced_track),
      }));

      for (const att of data.attachments ?? []) {
        tracks.push({
          index: att.id,
          trackNumber: att.id,
          type: 'attachment',
          codec: att.content_type,
          filename: att.file_name,
          mimetype: att.content_type,
          title: att.file_name,
        });
      }

      const durNs = data.container?.properties?.duration;
      return {
        filePath,
        container: data.container?.type || 'Matroska',
        durationMs: typeof durNs === 'number' ? Math.round(durNs / 1_000_000) : undefined,
        probeEngine: 'mkvmerge',
        tracks,
      };
    } catch {
      // Fall through to ffprobe / EBML
    }
  }

  const ffprobe = findBinary('ffprobe', config?.ffprobePath);
  if (ffprobe) {
    const { stdout } = await runBinary(ffprobe, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);
    const data = JSON.parse(stdout) as FfprobeJson;
    const tracks: MediaTrack[] = (data.streams ?? []).map((s) => {
      let type: MediaTrack['type'] = 'unknown';
      if (s.codec_type === 'video' || s.codec_type === 'audio' || s.codec_type === 'subtitle') {
        type = s.codec_type;
      } else if (s.codec_type === 'attachment') {
        type = 'attachment';
      }
      return {
        index: s.index,
        trackNumber: s.index + 1,
        type,
        codec: s.codec_name || 'unknown',
        language: s.tags?.language || 'und',
        title: s.tags?.title || s.tags?.filename,
        isDefault: Boolean(s.disposition?.default),
        isForced: Boolean(s.disposition?.forced),
        filename: s.tags?.filename,
        mimetype: s.tags?.mimetype,
      };
    });

    const durSec = data.format?.duration ? Number.parseFloat(data.format.duration) : undefined;
    return {
      filePath,
      container: data.format?.format_name || ext.replace(/^\./, ''),
      durationMs: durSec && Number.isFinite(durSec) ? Math.round(durSec * 1000) : undefined,
      probeEngine: 'ffprobe',
      tracks,
    };
  }

  if (ext === '.mkv' || ext === '.webm' || ext === '.mka') {
    return inspectMatroskaFile(filePath);
  }

  throw new Error(
    `Cannot probe "${path.basename(filePath)}": neither ffprobe nor mkvmerge is installed, and pure-TS EBML fallback only supports MKV/WebM.`,
  );
}

const TEXT_SUBTITLE_CODECS = [
  's_text/ass',
  's_text/ssa',
  's_text/utf8',
  's_text/webvtt',
  'ass',
  'ssa',
  'subrip',
  'srt',
  'webvtt',
  'mov_text',
];

const BITMAP_SUBTITLE_CODECS = ['hdmv_pgs_subtitle', 's_hdmv/pgs', 'dvd_subtitle', 's_vobsub'];

export function isTextSubtitleTrack(track: MediaTrack): boolean {
  const codec = track.codec.toLowerCase();
  if (BITMAP_SUBTITLE_CODECS.some((c) => codec.includes(c))) return false;
  return (
    TEXT_SUBTITLE_CODECS.some((c) => codec.includes(c)) ||
    codec.includes('substation') ||
    codec.includes('s_text')
  );
}

export function pickBestSubtitleTrack(
  probe: MediaProbeResult,
  options: { preferredTrackIndex?: number; preferredLanguage?: string } = {},
): MediaTrack | null {
  const subs = probe.tracks.filter((t) => t.type === 'subtitle');
  if (subs.length === 0) return null;

  if (options.preferredTrackIndex !== undefined) {
    const exact = subs.find(
      (t) => t.index === options.preferredTrackIndex || t.trackNumber === options.preferredTrackIndex,
    );
    if (exact) return exact;
  }

  const prefLang = (options.preferredLanguage ?? 'eng').toLowerCase();
  const langAliases =
    prefLang === 'eng' || prefLang === 'en'
      ? ['eng', 'en', 'en-us', 'en-gb']
      : [prefLang];

  const scored = subs
    .map((track) => {
      let score = 0;
      const lang = (track.language ?? '').toLowerCase();
      const title = (track.title ?? '').toLowerCase();
      const codec = track.codec.toLowerCase();

      if (isTextSubtitleTrack(track)) score += 100;
      else score -= 200;

      if (codec.includes('ass') || codec.includes('substation')) score += 20;
      if (langAliases.some((a) => lang.startsWith(a))) score += 50;
      if (track.isDefault) score += 10;
      if (track.isForced || title.includes('signs') || title.includes('songs')) score -= 15;
      if (title.includes('dialogue') || title.includes('full')) score += 12;

      return { track, score };
    })
    .sort((a, b) => b.score - a.score);

  return scored[0]?.track ?? null;
}

export function inferSubtitleExtension(codec: string): '.ass' | '.ssa' | '.srt' | '.vtt' {
  const lower = codec.toLowerCase();
  if (lower.includes('ssa') && !lower.includes('ass')) return '.ssa';
  if (lower.includes('ass') || lower.includes('substation')) return '.ass';
  if (lower.includes('vtt')) return '.vtt';
  return '.srt';
}
