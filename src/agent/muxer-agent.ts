import fs from 'node:fs';
import path from 'node:path';
import { buildSoftSubMuxPlan, muxSoftSubMkv } from '../media/muxer.ts';
import { probeMediaFile } from '../media/probe.ts';
import { applyPersianAssStyling } from '../subtitle/ass-styler.ts';
import { serializeAssDocument, serializeSrtDocument } from '../subtitle/parser.ts';
import type { AppConfig, JobInput, SubtitleDocument } from '../types.ts';
import type { AgentContext } from './base.ts';

export interface MuxResult {
  persianAssPath: string;
  persianSrtPath: string;
  outputMkvPath?: string;
  muxCommandPreview?: string;
  muxExecuted: boolean;
  muxError?: string;
  muxEngine?: string;
}

function safeFileBase(name: string): string {
  return name.replace(/[<>:"/\\|?*]+/g, '_').replace(/\s+/g, ' ').trim();
}

export async function writeAndMuxSubtitles(params: {
  jobId: string;
  config: AppConfig;
  doc: SubtitleDocument;
  baseTitle: string;
  videoPath?: string;
  fontPath?: string;
  skipMux?: boolean;
}): Promise<MuxResult> {
  const { jobId, config, doc, baseTitle, videoPath, fontPath, skipMux } = params;
  const jobOutDir = path.join(config.outputDir, jobId);
  fs.mkdirSync(jobOutDir, { recursive: true });

  const baseName = videoPath
    ? path.basename(videoPath, path.extname(videoPath))
    : safeFileBase(baseTitle || jobId);

  const styledDoc = applyPersianAssStyling(doc, {
    fontName: config.persianFontName,
    fontSize: config.persianFontSize,
  });

  const persianAssPath = path.join(jobOutDir, `${baseName}.fa.ass`);
  const persianSrtPath = path.join(jobOutDir, `${baseName}.fa.srt`);

  fs.writeFileSync(persianAssPath, serializeAssDocument(styledDoc, { useTranslated: true }), 'utf8');
  fs.writeFileSync(persianSrtPath, serializeSrtDocument(styledDoc, { useTranslated: true }), 'utf8');

  if (!videoPath || !fs.existsSync(videoPath)) {
    return { persianAssPath, persianSrtPath, muxExecuted: false };
  }

  const outputMkvPath = path.join(jobOutDir, `${baseName}.Persian.SoftSub.mkv`);
  const probe = await probeMediaFile(videoPath, config).catch(() => undefined);
  const resolvedFontPath = fontPath || config.persianFontPath || undefined;

  const plan = buildSoftSubMuxPlan(
    {
      videoPath,
      subtitlePath: persianAssPath,
      outputMkvPath,
      probe,
      trackName: 'Persian (SoftSub)',
      language: 'fas',
      makeDefault: true,
      keepOriginalSubtitles: true,
      fontPath: resolvedFontPath,
      dryRun: skipMux,
    },
    config,
  );

  if (skipMux) {
    return {
      persianAssPath,
      persianSrtPath,
      muxCommandPreview: plan.commandPreview,
      muxExecuted: false,
      muxEngine: plan.engine,
    };
  }

  try {
    const executed = await muxSoftSubMkv(
      {
        videoPath,
        subtitlePath: persianAssPath,
        outputMkvPath,
        probe,
        trackName: 'Persian (SoftSub)',
        language: 'fas',
        makeDefault: true,
        keepOriginalSubtitles: true,
        fontPath: resolvedFontPath,
      },
      config,
    );
    return {
      persianAssPath,
      persianSrtPath,
      outputMkvPath,
      muxCommandPreview: executed.commandPreview,
      muxExecuted: true,
      muxEngine: executed.engine,
    };
  } catch (err) {
    return {
      persianAssPath,
      persianSrtPath,
      muxCommandPreview: plan.commandPreview,
      muxExecuted: false,
      muxError: err instanceof Error ? err.message : String(err),
      muxEngine: plan.engine,
    };
  }
}

export async function runMuxerAgent(
  ctx: AgentContext,
  params: {
    input: JobInput;
    doc: SubtitleDocument;
    videoPath?: string;
  },
): Promise<MuxResult> {
  ctx.checkCancelled();
  ctx.updateJob({ status: 'muxing', progress: 92 });

  const result = await writeAndMuxSubtitles({
    jobId: ctx.jobId,
    config: ctx.config,
    doc: params.doc,
    baseTitle: params.input.title,
    videoPath: params.videoPath,
    fontPath: params.input.fontPath,
    skipMux: params.input.skipMux,
  });

  ctx.emit(
    'MuxerAgent',
    'success',
    'muxing',
    `Generated styled Persian subtitles: ${path.basename(result.persianAssPath)} & ${path.basename(result.persianSrtPath)}`,
    { persianAssPath: result.persianAssPath, persianSrtPath: result.persianSrtPath },
  );

  if (result.muxExecuted && result.outputMkvPath) {
    ctx.emit(
      'MuxerAgent',
      'success',
      'muxing',
      `Muxed SoftSub MKV via ${result.muxEngine}: ${path.basename(result.outputMkvPath)}`,
      { outputMkvPath: result.outputMkvPath },
    );
  } else if (result.muxError) {
    ctx.emit(
      'MuxerAgent',
      'warn',
      'muxing',
      `Subtitle files created, but MKV muxing did not run (${result.muxError}). Use the generated command once MKVToolNix or FFmpeg is installed.`,
      { muxCommandPreview: result.muxCommandPreview },
    );
  } else if (params.input.skipMux && result.muxCommandPreview) {
    ctx.emit(
      'MuxerAgent',
      'info',
      'muxing',
      'SoftSub muxing skipped by request; mux command saved for later execution',
      { muxCommandPreview: result.muxCommandPreview },
    );
  }

  ctx.updateJob({
    persianAssPath: result.persianAssPath,
    persianSrtPath: result.persianSrtPath,
    outputMkvPath: result.outputMkvPath,
    muxCommandPreview: result.muxCommandPreview,
    progress: 100,
    status: 'completed',
  });

  return result;
}
