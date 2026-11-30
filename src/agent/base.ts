import type { StudioStore } from '../db/store.ts';
import type { LLMProvider } from '../llm/provider.ts';
import type { TorrentClient } from '../torrent/client.ts';
import type { AgentEvent, AppConfig, JobRecord, JobStatus } from '../types.ts';
import type { PipelineBus } from '../utils/logger.ts';

export interface AgentContext {
  jobId: string;
  config: AppConfig;
  store: StudioStore;
  bus: PipelineBus;
  llm: LLMProvider;
  torrentClient: TorrentClient;
  signal: AbortSignal;
  emit: (
    agent: string,
    level: AgentEvent['level'],
    stage: JobStatus,
    message: string,
    data?: unknown,
  ) => void;
  updateJob: (patch: Partial<Omit<JobRecord, 'id' | 'createdAt'>>) => JobRecord;
  checkCancelled: () => void;
}

export function createAgentContext(params: {
  jobId: string;
  config: AppConfig;
  store: StudioStore;
  bus: PipelineBus;
  llm: LLMProvider;
  torrentClient: TorrentClient;
  signal: AbortSignal;
}): AgentContext {
  const { jobId, config, store, bus, llm, torrentClient, signal } = params;

  const emit: AgentContext['emit'] = (agent, level, stage, message, data) => {
    const event = store.addEvent({
      jobId,
      agent,
      level,
      stage,
      message,
      data,
      timestamp: new Date().toISOString(),
    });
    bus.emitJobEvent(event);
  };

  const updateJob: AgentContext['updateJob'] = (patch) => {
    const updated = store.updateJob(jobId, patch);
    if (!updated) throw new Error(`Job not found during update: ${jobId}`);
    bus.emitJobState(jobId, updated.status, updated.progress);
    return updated;
  };

  const checkCancelled = () => {
    if (signal.aborted) {
      throw new Error('Job was cancelled by user');
    }
  };

  return {
    jobId,
    config,
    store,
    bus,
    llm,
    torrentClient,
    signal,
    emit,
    updateJob,
    checkCancelled,
  };
}
