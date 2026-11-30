import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StudioStore } from '../db/store.ts';
import { createLLMProvider, type LLMProvider } from '../llm/provider.ts';
import { parseSubtitleContent } from '../subtitle/parser.ts';
import { createTorrentClient, type TorrentClient } from '../torrent/client.ts';
import type { AppConfig, JobInput, JobRecord } from '../types.ts';
import type { PipelineBus } from '../utils/logger.ts';
import { createAgentContext } from './base.ts';
import { runGlossaryAgent } from './glossary-agent.ts';
import { runIntakeAgent } from './intake-agent.ts';
import { runMuxerAgent, writeAndMuxSubtitles } from './muxer-agent.ts';
import { runQARepairAgent } from './qa-repair-agent.ts';
import { runTranslatorAgent } from './translator-agent.ts';

export function deriveSeriesKey(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/\b(s\d+e\d+|ep(?:isode)?\s*\d+|part\s*\d+|1080p|720p|2160p|hevc|x265|web-dl)\b/g, ' ')
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default-series';
}

export class JobOrchestrator {
  private config: AppConfig;
  private readonly store: StudioStore;
  private readonly bus: PipelineBus;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activePromises = new Map<string, Promise<JobRecord>>();
  private readonly llmFactory?: () => LLMProvider;
  private readonly torrentFactory?: () => TorrentClient;

  constructor(params: {
    config: AppConfig;
    store: StudioStore;
    bus: PipelineBus;
    llmFactory?: () => LLMProvider;
    torrentFactory?: () => TorrentClient;
  }) {
    this.config = params.config;
    this.store = params.store;
    this.bus = params.bus;
    this.llmFactory = params.llmFactory;
    this.torrentFactory = params.torrentFactory;
  }

  public updateConfig(nextConfig: AppConfig): void {
    this.config = nextConfig;
  }

  public getConfig(): AppConfig {
    return this.config;
  }

  public createAndStart(input: JobInput): { job: JobRecord; promise: Promise<JobRecord> } {
    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const seriesKey = input.seriesKey?.trim() || deriveSeriesKey(input.title);

    const job = this.store.createJob({
      id,
      title: input.title,
      seriesKey,
      sourceType: input.sourceType,
      sourceUri: input.sourceUri,
      status: 'queued',
      progress: 0,
      stats: {
        totalCues: 0,
        translatableCues: 0,
        translatedCues: 0,
        cachedHits: 0,
        qaErrors: 0,
        qaWarnings: 0,
        repairPasses: 0,
      },
      metadata: {
        episodeFilter: input.episodeFilter,
        toneGuide: input.toneGuide,
        preferredLanguage: input.preferredLanguage ?? 'eng',
      },
      createdAt: now,
      updatedAt: now,
    });

    const promise = this.executeJob(id, input);
    this.activePromises.set(id, promise);
    promise.finally(() => {
      this.activePromises.delete(id);
      this.activeControllers.delete(id);
    });

    return { job, promise };
  }

  public cancelJob(jobId: string): boolean {
    const ctrl = this.activeControllers.get(jobId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  public async waitForJob(jobId: string): Promise<JobRecord | null> {
    const pending = this.activePromises.get(jobId);
    if (pending) return pending;
    return this.store.getJob(jobId);
  }

  public async remuxFromStoredCues(jobId: string): Promise<JobRecord> {
    const job = this.store.getJob(jobId);
    if (!job || !job.extractedSubPath) {
      throw new Error(`Cannot remux job ${jobId}: missing extracted subtitle path`);
    }
    const raw = fs.readFileSync(job.extractedSubPath, 'utf8');
    const doc = parseSubtitleContent(raw, path.basename(job.extractedSubPath));
    const storedCues = new Map(this.store.getJobCues(jobId).map((c) => [c.id, c]));
    for (const cue of doc.cues) {
      const updated = storedCues.get(cue.id);
      if (updated?.translatedText !== undefined) {
        cue.translatedText = updated.translatedText;
      }
    }

    const result = await writeAndMuxSubtitles({
      jobId,
      config: this.config,
      doc,
      baseTitle: job.title,
      videoPath: job.videoPath,
    });

    const updated = this.store.updateJob(jobId, {
      persianAssPath: result.persianAssPath,
      persianSrtPath: result.persianSrtPath,
      outputMkvPath: result.outputMkvPath,
      muxCommandPreview: result.muxCommandPreview,
    });
    return updated!;
  }

  private async executeJob(jobId: string, input: JobInput): Promise<JobRecord> {
    const controller = new AbortController();
    this.activeControllers.set(jobId, controller);

    const ctx = createAgentContext({
      jobId,
      config: this.config,
      store: this.store,
      bus: this.bus,
      llm: this.llmFactory ? this.llmFactory() : createLLMProvider(this.config),
      torrentClient: this.torrentFactory
        ? this.torrentFactory()
        : createTorrentClient(this.config),
      signal: controller.signal,
    });

    try {
      const intake = await runIntakeAgent(ctx, input);
      const job = this.store.getJob(jobId)!;
      const glossary = await runGlossaryAgent(
        ctx,
        job.seriesKey,
        intake.detectedTitle,
        intake.subtitleDoc,
      );
      await runTranslatorAgent(ctx, {
        title: intake.detectedTitle,
        toneGuide: input.toneGuide,
        doc: intake.subtitleDoc,
        glossary: glossary.entries,
        glossaryHash: glossary.glossaryHash,
      });
      await runQARepairAgent(ctx, {
        title: intake.detectedTitle,
        doc: intake.subtitleDoc,
        glossary: glossary.entries,
        glossaryHash: glossary.glossaryHash,
      });
      await runMuxerAgent(ctx, {
        input,
        doc: intake.subtitleDoc,
        videoPath: intake.videoPath,
      });

      return this.store.getJob(jobId)!;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled = controller.signal.aborted;
      const status = isCancelled ? 'cancelled' : 'failed';
      ctx.emit('Orchestrator', isCancelled ? 'warn' : 'error', status, message);
      return ctx.updateJob({
        status,
        errorMessage: message,
      });
    }
  }
}
