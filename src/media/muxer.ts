import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, MediaProbeResult } from '../types.ts';
import { findBinary, runBinary } from '../utils/exec.ts';

export interface SoftSubMuxOptions {
  videoPath: string;
  subtitlePath: string;
  outputMkvPath: string;
  probe?: MediaProbeResult;
  trackName?: string;
  language?: string;
  makeDefault?: boolean;
  fontPath?: string;
  keepOriginalSubtitles?: boolean;
  dryRun?: boolean;
}

export interface SoftSubMuxPlan {
  engine: 'mkvmerge' | 'ffmpeg';
  binary: string;
  args: string[];
  commandPreview: string;
  outputMkvPath: string;
  executed: boolean;
}

function quoteShellArg(arg: string): string {
  if (/[\s"&|<>^()]/.test(arg)) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return arg;
}

function getFontMimeType(fontPath: string): string {
  const ext = path.extname(fontPath).toLowerCase();
  if (ext === '.otf') return 'application/vnd.ms-opentype';
  if (ext === '.woff2') return 'font/woff2';
  return 'application/x-truetype-font';
}

export function buildSoftSubMuxPlan(
  options: SoftSubMuxOptions,
  config?: AppConfig,
): SoftSubMuxPlan {
  const trackName = options.trackName ?? 'Persian (SoftSub)';
  const language = options.language ?? 'fas';
  const makeDefault = options.makeDefault ?? true;
  const keepOriginalSubtitles = options.keepOriginalSubtitles ?? true;

  const mkvmerge = findBinary('mkvmerge', config?.mkvmergePath);
  if (mkvmerge) {
    const args: string[] = ['-o', options.outputMkvPath];

    if (!keepOriginalSubtitles) {
      args.push('--no-subtitles');
    } else if (makeDefault && options.probe) {
      for (const sub of options.probe.tracks.filter((t) => t.type === 'subtitle')) {
        if (options.probe.probeEngine === 'mkvmerge') {
          args.push('--default-track-flag', `${sub.index}:no`);
        }
      }
    }

    args.push(options.videoPath);
    args.push('--language', `0:${language}`);
    args.push('--track-name', `0:${trackName}`);
    args.push('--default-track-flag', `0:${makeDefault ? 'yes' : 'no'}`);
    args.push('--forced-display-flag', '0:no');
    args.push(options.subtitlePath);

    if (options.fontPath && fs.existsSync(options.fontPath)) {
      args.push('--attachment-mime-type', getFontMimeType(options.fontPath));
      args.push('--attachment-name', path.basename(options.fontPath));
      args.push('--attach-file', options.fontPath);
    }

    return {
      engine: 'mkvmerge',
      binary: mkvmerge,
      args,
      commandPreview: [quoteShellArg(mkvmerge), ...args.map(quoteShellArg)].join(' '),
      outputMkvPath: options.outputMkvPath,
      executed: false,
    };
  }

  const ffmpeg = findBinary('ffmpeg', config?.ffmpegPath) ?? 'mkvmerge';
  const existingSubCount =
    options.probe?.tracks.filter((t) => t.type === 'subtitle').length ?? 0;

  const args: string[] = ['-y', '-i', options.videoPath, '-i', options.subtitlePath];
  args.push('-map', '0:v', '-map', '0:a?');
  if (keepOriginalSubtitles) {
    args.push('-map', '0:s?');
  }
  args.push('-map', '1:0');
  args.push('-c', 'copy');

  const newSubIdx = keepOriginalSubtitles ? existingSubCount : 0;
  if (keepOriginalSubtitles && makeDefault && existingSubCount > 0) {
    for (let i = 0; i < existingSubCount; i++) {
      args.push(`-disposition:s:${i}`, '0');
    }
  }
  args.push(`-metadata:s:s:${newSubIdx}`, `language=${language}`);
  args.push(`-metadata:s:s:${newSubIdx}`, `title=${trackName}`);
  args.push(`-disposition:s:s:${newSubIdx}`, makeDefault ? 'default' : '0');

  if (options.fontPath && fs.existsSync(options.fontPath)) {
    args.push('-attach', options.fontPath);
    args.push('-metadata:s:t', `mimetype=${getFontMimeType(options.fontPath)}`);
  }

  args.push(options.outputMkvPath);

  // If neither mkvmerge nor ffmpeg is installed, prefer showing clean mkvmerge command preview
  const isFfmpegPresent = Boolean(findBinary('ffmpeg', config?.ffmpegPath));
  if (!isFfmpegPresent) {
    const previewArgs = [
      '-o',
      options.outputMkvPath,
      options.videoPath,
      '--language',
      `0:${language}`,
      '--track-name',
      `0:${trackName}`,
      '--default-track-flag',
      `0:${makeDefault ? 'yes' : 'no'}`,
      options.subtitlePath,
    ];
    return {
      engine: 'mkvmerge',
      binary: 'mkvmerge',
      args: previewArgs,
      commandPreview: ['mkvmerge', ...previewArgs.map(quoteShellArg)].join(' '),
      outputMkvPath: options.outputMkvPath,
      executed: false,
    };
  }

  return {
    engine: 'ffmpeg',
    binary: ffmpeg,
    args,
    commandPreview: [quoteShellArg(ffmpeg), ...args.map(quoteShellArg)].join(' '),
    outputMkvPath: options.outputMkvPath,
    executed: false,
  };
}

export async function muxSoftSubMkv(
  options: SoftSubMuxOptions,
  config?: AppConfig,
): Promise<SoftSubMuxPlan> {
  const plan = buildSoftSubMuxPlan(options, config);
  if (options.dryRun) {
    return plan;
  }

  const binaryExists =
    plan.engine === 'mkvmerge'
      ? Boolean(findBinary('mkvmerge', config?.mkvmergePath))
      : Boolean(findBinary('ffmpeg', config?.ffmpegPath));

  if (!binaryExists) {
    throw new Error(
      `SoftSub muxing requires MKVToolNix (mkvmerge) or FFmpeg. Generated preview command: ${plan.commandPreview}`,
    );
  }

  fs.mkdirSync(path.dirname(options.outputMkvPath), { recursive: true });
  await runBinary(plan.binary, plan.args, { timeoutMs: 10 * 60 * 1000 });
  return { ...plan, executed: true };
}
