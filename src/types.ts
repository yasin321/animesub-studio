export type SubtitleFormat = 'ass' | 'ssa' | 'srt' | 'vtt';
export type BidiMode = 'rle' | 'isolate' | 'none';
export type LLMProviderName = 'gemini' | 'openai' | 'anthropic' | 'ollama' | 'mock';
export type TorrentClientName = 'aria2' | 'qbittorrent' | 'mock';
export type JobSourceType = 'local_video' | 'local_subtitle' | 'magnet' | 'torrent_file' | 'rss_feed';

export type JobStatus =
  | 'queued'
  | 'intaking'
  | 'downloading'
  | 'probing'
  | 'extracting'
  | 'glossary'
  | 'translating'
  | 'qa_repair'
  | 'muxing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MediaTrack {
  index: number;
  trackNumber: number;
  type: 'video' | 'audio' | 'subtitle' | 'attachment' | 'unknown';
  codec: string;
  language?: string;
  title?: string;
  isDefault?: boolean;
  isForced?: boolean;
  filename?: string;
  mimetype?: string;
}

export interface MediaProbeResult {
  filePath: string;
  container: string;
  durationMs?: number;
  probeEngine: 'ffprobe' | 'mkvmerge' | 'ebml';
  tracks: MediaTrack[];
}

export type QAIssueCode =
  | 'EMPTY_TRANSLATION'
  | 'TAG_MISMATCH'
  | 'UNTRANSLATED_LATIN'
  | 'HIGH_CPS'
  | 'TOO_MANY_LINES'
  | 'LINE_TOO_LONG'
  | 'BROKEN_TIMING'
  | 'BIDI_PUNCTUATION';

export interface QAIssue {
  cueId: number;
  code: QAIssueCode;
  severity: 'error' | 'warning';
  message: string;
}

export interface SubtitleCue {
  id: number;
  kind: 'Dialogue' | 'Comment';
  layer: number;
  startMs: number;
  endMs: number;
  style: string;
  actor: string;
  marginL: number;
  marginR: number;
  marginV: number;
  effect: string;
  rawText: string;
  translatedText?: string;
  isSign?: boolean;
  nonTranslatable?: boolean;
  qaIssues?: QAIssue[];
  sourceHash?: string;
}

export interface SubtitleDocument {
  format: SubtitleFormat;
  scriptInfo: Record<string, string>;
  stylesHeader: string[];
  styles: Record<string, string[]>;
  eventsHeader: string[];
  cues: SubtitleCue[];
  extraSections: Array<{ name: string; lines: string[] }>;
}

export type GlossaryCategory =
  | 'character'
  | 'ability'
  | 'location'
  | 'terminology'
  | 'honorific'
  | 'other';

export interface GlossaryEntry {
  id?: number;
  seriesKey: string;
  sourceTerm: string;
  targetTerm: string;
  category: GlossaryCategory;
  notes?: string;
  locked: boolean;
}

export interface ParsedRelease {
  raw: string;
  group?: string;
  title: string;
  season?: number;
  part?: number;
  episode?: number;
  episodeEnd?: number;
  version?: number;
  resolution?: string;
  videoCodec?: string;
  audioInfo?: string;
  source?: string;
  crc32?: string;
  isBatch: boolean;
  score: number;
}

export interface TorrentFileEntry {
  path: string;
  length: number;
  offset: number;
}

export interface TorrentMetadata {
  infoHash: string;
  name: string;
  totalBytes: number;
  pieceLength: number;
  files: TorrentFileEntry[];
  trackers: string[];
}

export interface MagnetInfo {
  infoHash: string;
  displayName?: string;
  trackers: string[];
  exactLength?: number;
  rawUri: string;
}

export interface FeedItem {
  title: string;
  link: string;
  magnetUri?: string;
  torrentUrl?: string;
  infoHash?: string;
  sizeBytes?: number;
  seeders?: number;
  leechers?: number;
  pubDate?: string;
  parsedRelease: ParsedRelease;
}

export interface TorrentDownloadStatus {
  id: string;
  name: string;
  infoHash?: string;
  status: 'queued' | 'downloading' | 'seeding' | 'paused' | 'completed' | 'error';
  totalBytes: number;
  completedBytes: number;
  downloadSpeedBps: number;
  progress: number;
  saveDir: string;
  files: Array<{ path: string; length: number; completedBytes: number }>;
  errorMessage?: string;
}

export interface JobInput {
  title: string;
  seriesKey?: string;
  sourceType: JobSourceType;
  sourceUri: string;
  subtitleFilePath?: string;
  subtitleTrackIndex?: number;
  preferredLanguage?: string;
  episodeFilter?: {
    part?: number;
    season?: number;
    episode?: number;
  };
  toneGuide?: string;
  skipMux?: boolean;
  fontPath?: string;
}

export interface JobRecord {
  id: string;
  title: string;
  seriesKey: string;
  sourceType: JobSourceType;
  sourceUri: string;
  status: JobStatus;
  progress: number;
  videoPath?: string;
  extractedSubPath?: string;
  persianAssPath?: string;
  persianSrtPath?: string;
  outputMkvPath?: string;
  muxCommandPreview?: string;
  errorMessage?: string;
  stats: {
    totalCues: number;
    translatableCues: number;
    translatedCues: number;
    cachedHits: number;
    qaErrors: number;
    qaWarnings: number;
    repairPasses: number;
  };
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AgentEvent {
  id?: number;
  jobId: string;
  agent: string;
  level: 'info' | 'warn' | 'error' | 'success';
  stage: JobStatus;
  message: string;
  data?: unknown;
  timestamp: string;
}

export interface AppConfig {
  port: number;
  host: string;
  rootDir: string;
  dataDir: string;
  outputDir: string;
  downloadDir: string;
  llmProvider: LLMProviderName;
  llmModel: string;
  geminiApiKey: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  anthropicApiKey: string;
  ollamaBaseUrl: string;
  batchSize: number;
  contextWindow: number;
  maxRepairPasses: number;
  persianFontName: string;
  persianFontSize: number;
  persianFontPath: string;
  bidiMode: BidiMode;
  torrentClient: TorrentClientName;
  aria2RpcUrl: string;
  aria2RpcSecret: string;
  qbitUrl: string;
  qbitUsername: string;
  qbitPassword: string;
  customFeedUrl: string;
  ffmpegPath: string;
  ffprobePath: string;
  mkvmergePath: string;
  mkvextractPath: string;
}
