import type { AppConfig } from '../types.ts';
import { findBinary, runBinary } from '../utils/exec.ts';

export interface ToolCheck {
  name: string;
  found: boolean;
  path: string | null;
  version?: string;
  requiredFor: string;
  installHint: string;
}

export interface DoctorReport {
  nodeVersion: string;
  platform: string;
  tools: ToolCheck[];
  llmConfigured: boolean;
  llmProvider: string;
  llmModel: string;
  readyForSubtitleTranslation: boolean;
  readyForSoftSubMuxing: boolean;
  readyForTorrentDownload: boolean;
}

async function probeVersion(binPath: string | null, args: string[]): Promise<string | undefined> {
  if (!binPath) return undefined;
  try {
    const { stdout } = await runBinary(binPath, args, { timeoutMs: 5_000 });
    return stdout.split(/\r?\n/)[0]?.trim();
  } catch {
    return undefined;
  }
}

export async function runDoctor(config: AppConfig): Promise<DoctorReport> {
  const mkvmerge = findBinary('mkvmerge', config.mkvmergePath);
  const mkvextract = findBinary('mkvextract', config.mkvextractPath);
  const ffmpeg = findBinary('ffmpeg', config.ffmpegPath);
  const ffprobe = findBinary('ffprobe', config.ffprobePath);
  const aria2c = findBinary('aria2c');

  const tools: ToolCheck[] = [
    {
      name: 'mkvmerge',
      found: Boolean(mkvmerge),
      path: mkvmerge,
      version: await probeVersion(mkvmerge, ['--version']),
      requiredFor: 'SoftSub MKV muxing with clean Persian track flags & font attachments',
      installHint: 'winget install MoritzBunkus.MKVToolNix',
    },
    {
      name: 'mkvextract',
      found: Boolean(mkvextract),
      path: mkvextract,
      version: await probeVersion(mkvextract, ['--version']),
      requiredFor: 'Extracting embedded ASS/SRT subtitle tracks from MKV files',
      installHint: 'Included with MKVToolNix',
    },
    {
      name: 'ffmpeg',
      found: Boolean(ffmpeg),
      path: ffmpeg,
      version: await probeVersion(ffmpeg, ['-version']),
      requiredFor: 'Fallback SoftSub muxing & subtitle stream extraction',
      installHint: 'winget install Gyan.FFmpeg',
    },
    {
      name: 'ffprobe',
      found: Boolean(ffprobe),
      path: ffprobe,
      version: await probeVersion(ffprobe, ['-version']),
      requiredFor: 'MP4/MKV stream inspection',
      installHint: 'Included with Gyan.FFmpeg',
    },
    {
      name: 'aria2c',
      found: Boolean(aria2c),
      path: aria2c,
      version: await probeVersion(aria2c, ['--version']),
      requiredFor: 'Headless BitTorrent / Magnet downloading via JSON-RPC',
      installHint: 'winget install aria2.aria2 (or use qBittorrent WebUI)',
    },
  ];

  const llmConfigured =
    (config.llmProvider === 'gemini' && Boolean(config.geminiApiKey)) ||
    (config.llmProvider === 'openai' && Boolean(config.openaiApiKey)) ||
    (config.llmProvider === 'anthropic' && Boolean(config.anthropicApiKey)) ||
    config.llmProvider === 'ollama' ||
    config.llmProvider === 'mock';

  return {
    nodeVersion: process.version,
    platform: `${process.platform} (${process.arch})`,
    tools,
    llmConfigured,
    llmProvider: config.llmProvider,
    llmModel: config.llmModel,
    readyForSubtitleTranslation: llmConfigured,
    readyForSoftSubMuxing: Boolean(mkvmerge || ffmpeg),
    readyForTorrentDownload: Boolean(aria2c) || config.torrentClient === 'qbittorrent',
  };
}
