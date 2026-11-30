import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, BidiMode, LLMProviderName, TorrentClientName } from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function readEnvFile(rootDir: string): Record<string, string> {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return {};
  return parseDotEnv(fs.readFileSync(envPath, 'utf8'));
}

function readSettingsJson(dataDir: string): Partial<AppConfig> {
  const settingsPath = path.join(dataDir, 'settings.json');
  if (!fs.existsSync(settingsPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Partial<AppConfig>;
  } catch {
    return {};
  }
}

export function saveSettingsOverrides(
  config: AppConfig,
  overrides: Partial<AppConfig>,
): AppConfig {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const settingsPath = path.join(config.dataDir, 'settings.json');
  const existing = readSettingsJson(config.dataDir);
  const merged = { ...existing, ...overrides };
  fs.writeFileSync(settingsPath, JSON.stringify(merged, null, 2), 'utf8');
  return loadConfig(config.rootDir);
}

function resolveDir(rootDir: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

function asInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(rootDir = PROJECT_ROOT): AppConfig {
  const fileEnv = readEnvFile(rootDir);
  const get = (key: string, fallback = ''): string =>
    process.env[key] ?? fileEnv[key] ?? fallback;

  const dataDir = resolveDir(rootDir, get('DATA_DIR', './data'));
  const outputDir = resolveDir(rootDir, get('OUTPUT_DIR', './output'));
  const downloadDir = resolveDir(rootDir, get('DOWNLOAD_DIR', './downloads'));

  const base: AppConfig = {
    port: asInt(get('PORT'), 4780),
    host: get('HOST', '127.0.0.1'),
    rootDir,
    dataDir,
    outputDir,
    downloadDir,
    llmProvider: (get('LLM_PROVIDER', 'gemini') as LLMProviderName),
    llmModel: get('LLM_MODEL', 'gemini-2.5-flash'),
    geminiApiKey: get('GEMINI_API_KEY', ''),
    openaiApiKey: get('OPENAI_API_KEY', ''),
    openaiBaseUrl: get('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    anthropicApiKey: get('ANTHROPIC_API_KEY', ''),
    ollamaBaseUrl: get('OLLAMA_BASE_URL', 'http://127.0.0.1:11434'),
    batchSize: asInt(get('BATCH_SIZE'), 25),
    contextWindow: asInt(get('CONTEXT_WINDOW'), 5),
    maxRepairPasses: asInt(get('MAX_REPAIR_PASSES'), 2),
    persianFontName: get('PERSIAN_FONT_NAME', 'Vazirmatn'),
    persianFontSize: asInt(get('PERSIAN_FONT_SIZE'), 54),
    persianFontPath: get('PERSIAN_FONT_PATH', ''),
    bidiMode: (get('BIDI_MODE', 'rle') as BidiMode),
    torrentClient: (get('TORRENT_CLIENT', 'aria2') as TorrentClientName),
    aria2RpcUrl: get('ARIA2_RPC_URL', 'http://127.0.0.1:6800/jsonrpc'),
    aria2RpcSecret: get('ARIA2_RPC_SECRET', ''),
    qbitUrl: get('QBIT_URL', 'http://127.0.0.1:8080'),
    qbitUsername: get('QBIT_USERNAME', 'admin'),
    qbitPassword: get('QBIT_PASSWORD', ''),
    customFeedUrl: get('CUSTOM_FEED_URL', ''),
    ffmpegPath: get('FFMPEG_PATH', ''),
    ffprobePath: get('FFPROBE_PATH', ''),
    mkvmergePath: get('MKVMERGE_PATH', ''),
    mkvextractPath: get('MKVEXTRACT_PATH', ''),
  };

  const jsonOverrides = readSettingsJson(dataDir);
  return { ...base, ...jsonOverrides };
}
