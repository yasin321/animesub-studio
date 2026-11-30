import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentEvent,
  GlossaryEntry,
  JobRecord,
  JobStatus,
  QAIssue,
  SubtitleCue,
} from '../types.ts';

export class StudioStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dataDir: string, dbFileName = 'animesub.sqlite') {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, dbFileName);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        series_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_uri TEXT NOT NULL,
        status TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        video_path TEXT,
        extracted_sub_path TEXT,
        persian_ass_path TEXT,
        persian_srt_path TEXT,
        output_mkv_path TEXT,
        mux_command_preview TEXT,
        error_message TEXT,
        stats_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_cues (
        job_id TEXT NOT NULL,
        cue_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        layer INTEGER NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        style TEXT NOT NULL,
        actor TEXT NOT NULL,
        margin_l INTEGER NOT NULL,
        margin_r INTEGER NOT NULL,
        margin_v INTEGER NOT NULL,
        effect TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        translated_text TEXT,
        is_sign INTEGER NOT NULL DEFAULT 0,
        non_translatable INTEGER NOT NULL DEFAULT 0,
        qa_issues_json TEXT,
        source_hash TEXT,
        PRIMARY KEY (job_id, cue_id),
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS glossary (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        series_key TEXT NOT NULL,
        source_term TEXT NOT NULL,
        target_term TEXT NOT NULL,
        category TEXT NOT NULL,
        notes TEXT,
        locked INTEGER NOT NULL DEFAULT 0,
        UNIQUE(series_key, source_term)
      );

      CREATE TABLE IF NOT EXISTS translation_cache (
        cache_key TEXT PRIMARY KEY,
        source_text TEXT NOT NULL,
        translated_text TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT,
        timestamp TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_job ON agent_events(job_id, id);
      CREATE INDEX IF NOT EXISTS idx_glossary_series ON glossary(series_key);
    `);
  }

  public close(): void {
    this.db.close();
  }

  public createJob(job: JobRecord): JobRecord {
    const stmt = this.db.prepare(`
      INSERT INTO jobs (
        id, title, series_key, source_type, source_uri, status, progress,
        video_path, extracted_sub_path, persian_ass_path, persian_srt_path,
        output_mkv_path, mux_command_preview, error_message,
        stats_json, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      job.id,
      job.title,
      job.seriesKey,
      job.sourceType,
      job.sourceUri,
      job.status,
      job.progress,
      job.videoPath ?? null,
      job.extractedSubPath ?? null,
      job.persianAssPath ?? null,
      job.persianSrtPath ?? null,
      job.outputMkvPath ?? null,
      job.muxCommandPreview ?? null,
      job.errorMessage ?? null,
      JSON.stringify(job.stats),
      JSON.stringify(job.metadata),
      job.createdAt,
      job.updatedAt,
    );
    return job;
  }

  public updateJob(
    id: string,
    patch: Partial<Omit<JobRecord, 'id' | 'createdAt'>>,
  ): JobRecord | null {
    const existing = this.getJob(id);
    if (!existing) return null;
    const updated: JobRecord = {
      ...existing,
      ...patch,
      stats: patch.stats ? { ...existing.stats, ...patch.stats } : existing.stats,
      metadata: patch.metadata
        ? { ...existing.metadata, ...patch.metadata }
        : existing.metadata,
      updatedAt: new Date().toISOString(),
    };

    this.db
      .prepare(`
        UPDATE jobs SET
          title = ?, series_key = ?, source_type = ?, source_uri = ?,
          status = ?, progress = ?, video_path = ?, extracted_sub_path = ?,
          persian_ass_path = ?, persian_srt_path = ?, output_mkv_path = ?,
          mux_command_preview = ?, error_message = ?, stats_json = ?,
          metadata_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        updated.title,
        updated.seriesKey,
        updated.sourceType,
        updated.sourceUri,
        updated.status,
        updated.progress,
        updated.videoPath ?? null,
        updated.extractedSubPath ?? null,
        updated.persianAssPath ?? null,
        updated.persianSrtPath ?? null,
        updated.outputMkvPath ?? null,
        updated.muxCommandPreview ?? null,
        updated.errorMessage ?? null,
        JSON.stringify(updated.stats),
        JSON.stringify(updated.metadata),
        updated.updatedAt,
        id,
      );
    return updated;
  }

  public getJob(id: string): JobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  public listJobs(limit = 50): JobRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJobRow(r));
  }

  public deleteJob(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM jobs WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  private mapJobRow(row: Record<string, unknown>): JobRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      seriesKey: String(row.series_key),
      sourceType: String(row.source_type) as JobRecord['sourceType'],
      sourceUri: String(row.source_uri),
      status: String(row.status) as JobStatus,
      progress: Number(row.progress),
      videoPath: row.video_path ? String(row.video_path) : undefined,
      extractedSubPath: row.extracted_sub_path ? String(row.extracted_sub_path) : undefined,
      persianAssPath: row.persian_ass_path ? String(row.persian_ass_path) : undefined,
      persianSrtPath: row.persian_srt_path ? String(row.persian_srt_path) : undefined,
      outputMkvPath: row.output_mkv_path ? String(row.output_mkv_path) : undefined,
      muxCommandPreview: row.mux_command_preview ? String(row.mux_command_preview) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      stats: JSON.parse(String(row.stats_json)),
      metadata: JSON.parse(String(row.metadata_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public saveJobCues(jobId: string, cues: SubtitleCue[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`DELETE FROM job_cues WHERE job_id = ?`).run(jobId);
      const insert = this.db.prepare(`
        INSERT INTO job_cues (
          job_id, cue_id, kind, layer, start_ms, end_ms, style, actor,
          margin_l, margin_r, margin_v, effect, raw_text, translated_text,
          is_sign, non_translatable, qa_issues_json, source_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const cue of cues) {
        insert.run(
          jobId,
          cue.id,
          cue.kind,
          cue.layer,
          cue.startMs,
          cue.endMs,
          cue.style,
          cue.actor,
          cue.marginL,
          cue.marginR,
          cue.marginV,
          cue.effect,
          cue.rawText,
          cue.translatedText ?? null,
          cue.isSign ? 1 : 0,
          cue.nonTranslatable ? 1 : 0,
          cue.qaIssues ? JSON.stringify(cue.qaIssues) : null,
          cue.sourceHash ?? null,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getJobCues(jobId: string): SubtitleCue[] {
    const rows = this.db
      .prepare(`SELECT * FROM job_cues WHERE job_id = ? ORDER BY cue_id ASC`)
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.cue_id),
      kind: String(r.kind) as SubtitleCue['kind'],
      layer: Number(r.layer),
      startMs: Number(r.start_ms),
      endMs: Number(r.end_ms),
      style: String(r.style),
      actor: String(r.actor),
      marginL: Number(r.margin_l),
      marginR: Number(r.margin_r),
      marginV: Number(r.margin_v),
      effect: String(r.effect),
      rawText: String(r.raw_text),
      translatedText: r.translated_text ? String(r.translated_text) : undefined,
      isSign: Number(r.is_sign) === 1,
      nonTranslatable: Number(r.non_translatable) === 1,
      qaIssues: r.qa_issues_json ? (JSON.parse(String(r.qa_issues_json)) as QAIssue[]) : undefined,
      sourceHash: r.source_hash ? String(r.source_hash) : undefined,
    }));
  }

  public updateCueTranslation(
    jobId: string,
    cueId: number,
    translatedText: string,
    qaIssues: QAIssue[] = [],
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE job_cues SET translated_text = ?, qa_issues_json = ? WHERE job_id = ? AND cue_id = ?`,
      )
      .run(translatedText, JSON.stringify(qaIssues), jobId, cueId);
    return Number(res.changes) > 0;
  }

  public getGlossary(seriesKey: string): GlossaryEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM glossary WHERE series_key = ? ORDER BY locked DESC, source_term ASC`)
      .all(seriesKey) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      seriesKey: String(r.series_key),
      sourceTerm: String(r.source_term),
      targetTerm: String(r.target_term),
      category: String(r.category) as GlossaryEntry['category'],
      notes: r.notes ? String(r.notes) : undefined,
      locked: Number(r.locked) === 1,
    }));
  }

  public upsertGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
    const stmt = this.db.prepare(`
      INSERT INTO glossary (series_key, source_term, target_term, category, notes, locked)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(series_key, source_term) DO UPDATE SET
        target_term = CASE WHEN glossary.locked = 1 AND excluded.locked = 0 THEN glossary.target_term ELSE excluded.target_term END,
        category = CASE WHEN glossary.locked = 1 AND excluded.locked = 0 THEN glossary.category ELSE excluded.category END,
        notes = COALESCE(excluded.notes, glossary.notes),
        locked = MAX(glossary.locked, excluded.locked)
    `);
    this.db.exec('BEGIN');
    try {
      for (const entry of entries) {
        if (!entry.sourceTerm.trim() || !entry.targetTerm.trim()) continue;
        stmt.run(
          entry.seriesKey,
          entry.sourceTerm.trim(),
          entry.targetTerm.trim(),
          entry.category,
          entry.notes ?? null,
          entry.locked ? 1 : 0,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const keys = [...new Set(entries.map((e) => e.seriesKey))];
    return keys.length === 1 ? this.getGlossary(keys[0]) : [];
  }

  public deleteGlossaryEntry(seriesKey: string, sourceTerm: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM glossary WHERE series_key = ? AND source_term = ?`)
      .run(seriesKey, sourceTerm);
    return Number(res.changes) > 0;
  }

  public static buildCacheKey(params: {
    sourceText: string;
    actor: string;
    isSign: boolean;
    glossaryHash: string;
    provider: string;
    model: string;
  }): string {
    return crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          params.sourceText,
          params.actor,
          params.isSign,
          params.glossaryHash,
          params.provider,
          params.model,
        ]),
      )
      .digest('hex');
  }

  public getCachedTranslation(cacheKey: string): string | null {
    const row = this.db
      .prepare(`SELECT translated_text FROM translation_cache WHERE cache_key = ?`)
      .get(cacheKey) as { translated_text?: string } | undefined;
    return row?.translated_text ?? null;
  }

  public setCachedTranslation(
    cacheKey: string,
    sourceText: string,
    translatedText: string,
    provider: string,
    model: string,
  ): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO translation_cache (cache_key, source_text, translated_text, provider, model, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(cacheKey, sourceText, translatedText, provider, model, new Date().toISOString());
  }

  public addEvent(event: Omit<AgentEvent, 'id'>): AgentEvent {
    const res = this.db
      .prepare(`
        INSERT INTO agent_events (job_id, agent, level, stage, message, data_json, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.jobId,
        event.agent,
        event.level,
        event.stage,
        event.message,
        event.data !== undefined ? JSON.stringify(event.data) : null,
        event.timestamp,
      );
    return {
      ...event,
      id: Number(res.lastInsertRowid),
    };
  }

  public listEvents(jobId: string, limit = 200): AgentEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM agent_events WHERE job_id = ? ORDER BY id ASC LIMIT ?`)
      .all(jobId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      agent: String(r.agent),
      level: String(r.level) as AgentEvent['level'],
      stage: String(r.stage) as JobStatus,
      message: String(r.message),
      data: r.data_json ? JSON.parse(String(r.data_json)) : undefined,
      timestamp: String(r.timestamp),
    }));
  }
}
