import { EventEmitter } from 'node:events';
import type { AgentEvent } from '../types.ts';

export class PipelineBus extends EventEmitter {
  public emitJobEvent(event: AgentEvent): void {
    this.emit('event', event);
    this.emit(`job:${event.jobId}`, event);
  }

  public emitJobState(jobId: string, status: string, progress: number): void {
    this.emit('state', { jobId, status, progress, timestamp: new Date().toISOString() });
    this.emit(`state:${jobId}`, { jobId, status, progress, timestamp: new Date().toISOString() });
  }
}
