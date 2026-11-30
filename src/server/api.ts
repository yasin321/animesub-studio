import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobOrchestrator } from '../agent/orchestrator.ts';
import { saveSettingsOverrides } from '../config.ts';
import type { StudioStore } from '../db/store.ts';
import { runDoctor } from '../media/doctor.ts';
import { probeMediaFile } from '../media/probe.ts';
import { formatPersianAssLine } from '../subtitle/bidi.ts';
import { validateCueTranslation } from '../subtitle/qa.ts';
import { parseMagnetUri, parseTorrentFile } from '../torrent/bencode.ts';
import { fetchTorrentFeed } from '../torrent/feed.ts';
import { parseReleaseName } from '../torrent/release-parser.ts';
import type { AppConfig, GlossaryEntry, JobInput } from '../types.ts';
import type { PipelineBus } from '../utils/logger.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const ALLOWED_UPLOAD_EXTS = new Set([
  '.ass',
  '.ssa',
  '.srt',
  '.vtt',
  '.torrent',
  '.ttf',
  '.otf',
]);

const BROWSE_MEDIA_EXTS = new Set([
  '.mkv',
  '.mp4',
  '.webm',
  '.avi',
  '.mov',
  '.ass',
  '.ssa',
  '.srt',
  '.vtt',
  '.torrent',
  '.ttf',
  '.otf',
]);

function getVideoContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.mov') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  return 'video/x-matroska';
}

function listRoots(): Array<{ name: string; path: string }> {
  const roots: Array<{ name: string; path: string }> = [];
  const home = os.homedir();
  if (home && fs.existsSync(home)) {
    roots.push({ name: 'Home', path: home });
    for (const sub of ['Downloads', 'Videos', 'Desktop']) {
      const p = path.join(home, sub);
      if (fs.existsSync(p)) roots.push({ name: sub, path: p });
    }
  }
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(drive)) roots.push({ name: drive, path: drive });
      } catch {
        // Ignore unavailable drives
      }
    }
  } else {
    roots.push({ name: '/', path: '/' });
  }
  return roots;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 8) return '****';
  return `${val.slice(0, 4)}...${val.slice(-4)}`;
}

function sanitizeConfig(config: AppConfig): Record<string, unknown> {
  return {
    ...config,
    geminiApiKey: maskSecret(config.geminiApiKey),
    openaiApiKey: maskSecret(config.openaiApiKey),
    anthropicApiKey: maskSecret(config.anthropicApiKey),
    aria2RpcSecret: maskSecret(config.aria2RpcSecret),
    qbitPassword: maskSecret(config.qbitPassword),
    hasGeminiKey: Boolean(config.geminiApiKey),
    hasOpenaiKey: Boolean(config.openaiApiKey),
    hasAnthropicKey: Boolean(config.anthropicApiKey),
  };
}

export function createStudioRequestHandler(params: {
  store: StudioStore;
  bus: PipelineBus;
  orchestrator: JobOrchestrator;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { store, bus, orchestrator } = params;

  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // Static Frontend
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        let decodedPath = pathname;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad Request');
          return;
        }
        if (decodedPath.includes('\0')) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad Request');
          return;
        }
        const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, rel);
        const insidePublic =
          resolved === PUBLIC_DIR || resolved.startsWith(PUBLIC_DIR + path.sep);
        if (!insidePublic || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(resolved).pipe(res);
        return;
      }

      // Doctor
      if (method === 'GET' && pathname === '/api/doctor') {
        const report = await runDoctor(orchestrator.getConfig());
        sendJson(res, 200, report);
        return;
      }

      // Settings
      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, sanitizeConfig(orchestrator.getConfig()));
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody<Partial<AppConfig>>(req);
        // Ignore masked secret placeholders and immutable internal paths
        const cleaned: Partial<AppConfig> = { ...body };
        delete cleaned.rootDir;
        delete cleaned.dataDir;
        delete cleaned.outputDir;
        delete cleaned.downloadDir;
        for (const secretField of [
          'geminiApiKey',
          'openaiApiKey',
          'anthropicApiKey',
          'aria2RpcSecret',
          'qbitPassword',
        ] as const) {
          const val = cleaned[secretField];
          if (typeof val === 'string' && (val.includes('...') || val === '****' || val === '')) {
            delete cleaned[secretField];
          }
        }
        const updated = saveSettingsOverrides(orchestrator.getConfig(), cleaned);
        orchestrator.updateConfig(updated);
        sendJson(res, 200, sanitizeConfig(updated));
        return;
      }

      // Jobs list & create
      if (method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: store.listJobs(100) });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs') {
        const input = await readJsonBody<JobInput>(req);
        if (!input.title || !input.sourceType || !input.sourceUri) {
          sendJson(res, 400, { error: 'title, sourceType, and sourceUri are required' });
          return;
        }
        const { job } = orchestrator.createAndStart(input);
        sendJson(res, 201, { job });
        return;
      }

      // SSE Global or Per-Job Stream
      if (method === 'GET' && (pathname === '/api/events' || /^\/api\/jobs\/[^/]+\/stream$/.test(pathname))) {
        const match = /^\/api\/jobs\/([^/]+)\/stream$/.exec(pathname);
        const jobId = match ? decodeURIComponent(match[1]) : null;

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`retry: 2000\n\n`);

        const onEvent = (evt: unknown) => {
          res.write(`event: agent_event\ndata: ${JSON.stringify(evt)}\n\n`);
        };
        const onState = (st: unknown) => {
          res.write(`event: job_state\ndata: ${JSON.stringify(st)}\n\n`);
        };

        const evtChannel = jobId ? `job:${jobId}` : 'event';
        const stateChannel = jobId ? `state:${jobId}` : 'state';
        bus.on(evtChannel, onEvent);
        bus.on(stateChannel, onState);

        const heartbeat = setInterval(() => {
          res.write(`: keepalive\n\n`);
        }, 15_000);

        req.on('close', () => {
          clearInterval(heartbeat);
          bus.off(evtChannel, onEvent);
          bus.off(stateChannel, onState);
        });
        return;
      }

      // Job Details / Delete / Cancel / Remux / Download / Cue Edit
      const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        const subRoute = jobMatch[2] ?? '';

        if (method === 'GET' && subRoute === '') {
          const job = store.getJob(jobId);
          if (!job) {
            sendJson(res, 404, { error: 'Job not found' });
            return;
          }
          const cues = store.getJobCues(jobId);
          const events = store.listEvents(jobId, 400);
          sendJson(res, 200, { job, cues, events });
          return;
        }

        if (method === 'DELETE' && subRoute === '') {
          orchestrator.cancelJob(jobId);
          const deleted = store.deleteJob(jobId);
          sendJson(res, deleted ? 200 : 404, { deleted });
          return;
        }

        if (method === 'POST' && subRoute === 'cancel') {
          const cancelled = orchestrator.cancelJob(jobId);
          sendJson(res, 200, { cancelled });
          return;
        }

        if (method === 'POST' && subRoute === 'remux') {
          const updated = await orchestrator.remuxFromStoredCues(jobId);
          sendJson(res, 200, { job: updated });
          return;
        }

        const cueMatch = /^cues\/(\d+)$/.exec(subRoute);
        if (method === 'PATCH' && cueMatch) {
          const cueId = Number(cueMatch[1]);
          const body = await readJsonBody<{ translatedText: string; applyBidi?: boolean }>(req);
          const cues = store.getJobCues(jobId);
          const target = cues.find((c) => c.id === cueId);
          if (!target) {
            sendJson(res, 404, { error: 'Cue not found' });
            return;
          }
          const formatted =
            body.applyBidi === false
              ? body.translatedText
              : formatPersianAssLine(body.translatedText, orchestrator.getConfig().bidiMode);
          target.translatedText = formatted;
          const issues = validateCueTranslation(target);
          store.updateCueTranslation(jobId, cueId, formatted, issues);
          sendJson(res, 200, { cue: { ...target, qaIssues: issues } });
          return;
        }

        const dlMatch = /^download\/(ass|srt|mkv)$/.exec(subRoute);
        if (method === 'GET' && dlMatch) {
          const kind = dlMatch[1];
          const job = store.getJob(jobId);
          if (!job) {
            sendJson(res, 404, { error: 'Job not found' });
            return;
          }
          const filePath =
            kind === 'ass'
              ? job.persianAssPath
              : kind === 'srt'
                ? job.persianSrtPath
                : job.outputMkvPath;

          if (!filePath || !fs.existsSync(filePath)) {
            sendJson(res, 404, { error: `Output file (${kind}) is not available for this job` });
            return;
          }
          const fileName = path.basename(filePath);
          const stat = fs.statSync(filePath);
          res.writeHead(200, {
            'Content-Type':
              kind === 'mkv' ? 'video/x-matroska' : 'text/plain; charset=utf-8',
            'Content-Length': String(stat.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }

        if (method === 'GET' && subRoute === 'video') {
          const job = store.getJob(jobId);
          if (!job) {
            sendJson(res, 404, { error: 'Job not found' });
            return;
          }
          const videoFile =
            (job.outputMkvPath && fs.existsSync(job.outputMkvPath) && job.outputMkvPath) ||
            (job.videoPath && fs.existsSync(job.videoPath) && job.videoPath) ||
            null;
          if (!videoFile) {
            sendJson(res, 404, { error: 'Video file is not available for preview' });
            return;
          }

          const stat = fs.statSync(videoFile);
          const contentType = getVideoContentType(videoFile);
          const rangeHeader = req.headers.range;

          if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
            if (!match) {
              res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
              res.end();
              return;
            }
            const start = match[1] ? Number.parseInt(match[1], 10) : 0;
            const end = match[2]
              ? Math.min(stat.size - 1, Number.parseInt(match[2], 10))
              : stat.size - 1;
            if (start >= stat.size || start > end || start < 0) {
              res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
              res.end();
              return;
            }
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${stat.size}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(end - start + 1),
              'Content-Type': contentType,
            });
            fs.createReadStream(videoFile, { start, end }).pipe(res);
            return;
          }

          res.writeHead(200, {
            'Accept-Ranges': 'bytes',
            'Content-Length': String(stat.size),
            'Content-Type': contentType,
          });
          fs.createReadStream(videoFile).pipe(res);
          return;
        }
      }

      // Upload small subtitle / torrent / font files via Drag & Drop
      if (method === 'POST' && pathname === '/api/upload') {
        const body = await readJsonBody<{ fileName?: string; contentBase64?: string }>(
          req,
          36 * 1024 * 1024,
        );
        if (!body.fileName || typeof body.contentBase64 !== 'string') {
          sendJson(res, 400, { error: 'fileName and contentBase64 are required' });
          return;
        }
        const safeBase = path.basename(body.fileName).replace(/[^a-zA-Z0-9._\-\u0600-\u06FF ]+/g, '_');
        const ext = path.extname(safeBase).toLowerCase();
        if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
          sendJson(res, 400, {
            error: `Unsupported upload extension "${ext}". Allowed: ${[...ALLOWED_UPLOAD_EXTS].join(', ')}`,
          });
          return;
        }
        const rawBuf = Buffer.from(body.contentBase64, 'base64');
        if (rawBuf.length > 25 * 1024 * 1024) {
          sendJson(res, 413, { error: 'Uploaded file exceeds 25 MB limit' });
          return;
        }
        const uploadDir = path.join(orchestrator.getConfig().dataDir, 'uploads');
        fs.mkdirSync(uploadDir, { recursive: true });
        const uniqueName = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}-${safeBase}`;
        const destPath = path.join(uploadDir, uniqueName);
        fs.writeFileSync(destPath, rawBuf);
        sendJson(res, 201, {
          filePath: destPath,
          fileName: safeBase,
          sizeBytes: rawBuf.length,
        });
        return;
      }

      // Local filesystem browser for picking large MKV/MP4 files without uploading
      if (method === 'GET' && pathname === '/api/fs/browse') {
        const dirParam = (url.searchParams.get('dir') ?? '').trim();
        if (!dirParam) {
          sendJson(res, 200, {
            currentDir: '',
            parentDir: null,
            roots: listRoots(),
            entries: [],
          });
          return;
        }
        const resolvedDir = path.resolve(dirParam);
        if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
          sendJson(res, 404, { error: `Directory not found: ${resolvedDir}` });
          return;
        }
        const parent = path.dirname(resolvedDir);
        const parentDir = parent !== resolvedDir ? parent : '';
        const dirents = fs.readdirSync(resolvedDir, { withFileTypes: true });
        const entries: Array<{ name: string; path: string; isDir: boolean; sizeBytes?: number }> = [];

        for (const d of dirents) {
          if (d.name.startsWith('$') || d.name === 'System Volume Information') continue;
          const full = path.join(resolvedDir, d.name);
          if (d.isDirectory()) {
            entries.push({ name: d.name, path: full, isDir: true });
          } else if (d.isFile() && BROWSE_MEDIA_EXTS.has(path.extname(d.name).toLowerCase())) {
            try {
              entries.push({
                name: d.name,
                path: full,
                isDir: false,
                sizeBytes: fs.statSync(full).size,
              });
            } catch {
              // Skip unreadable entry
            }
          }
        }

        entries.sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

        sendJson(res, 200, {
          currentDir: resolvedDir,
          parentDir,
          roots: listRoots(),
          entries: entries.slice(0, 300),
        });
        return;
      }

      // Glossary
      if (method === 'GET' && pathname === '/api/glossary') {
        const seriesKey = url.searchParams.get('seriesKey') ?? '';
        if (!seriesKey) {
          sendJson(res, 400, { error: 'seriesKey query parameter is required' });
          return;
        }
        sendJson(res, 200, { entries: store.getGlossary(seriesKey) });
        return;
      }

      if (method === 'POST' && pathname === '/api/glossary') {
        const entry = await readJsonBody<GlossaryEntry>(req);
        if (!entry.seriesKey || !entry.sourceTerm || !entry.targetTerm) {
          sendJson(res, 400, { error: 'seriesKey, sourceTerm, and targetTerm are required' });
          return;
        }
        const entries = store.upsertGlossaryEntries([
          {
            seriesKey: entry.seriesKey,
            sourceTerm: entry.sourceTerm,
            targetTerm: entry.targetTerm,
            category: entry.category || 'other',
            notes: entry.notes,
            locked: entry.locked ?? true,
          },
        ]);
        sendJson(res, 200, { entries });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/glossary') {
        const seriesKey = url.searchParams.get('seriesKey') ?? '';
        const sourceTerm = url.searchParams.get('sourceTerm') ?? '';
        const deleted = store.deleteGlossaryEntry(seriesKey, sourceTerm);
        sendJson(res, 200, { deleted });
        return;
      }

      // Inspection helpers
      if (method === 'POST' && pathname === '/api/inspect-media') {
        const body = await readJsonBody<{ filePath: string }>(req);
        const probe = await probeMediaFile(path.resolve(body.filePath), orchestrator.getConfig());
        sendJson(res, 200, probe);
        return;
      }

      if (method === 'POST' && pathname === '/api/inspect-torrent') {
        const body = await readJsonBody<{ kind: 'magnet' | 'torrent_file' | 'rss_feed'; uri: string }>(req);
        if (body.kind === 'magnet') {
          const magnet = parseMagnetUri(body.uri);
          sendJson(res, 200, {
            kind: 'magnet',
            magnet,
            parsed: magnet.displayName ? parseReleaseName(magnet.displayName) : undefined,
          });
          return;
        }
        if (body.kind === 'torrent_file') {
          const meta = parseTorrentFile(path.resolve(body.uri));
          sendJson(res, 200, {
            kind: 'torrent_file',
            metadata: meta,
            parsed: parseReleaseName(meta.name),
          });
          return;
        }
        if (body.kind === 'rss_feed') {
          const items = await fetchTorrentFeed(body.uri);
          sendJson(res, 200, { kind: 'rss_feed', count: items.length, items: items.slice(0, 50) });
          return;
        }
        sendJson(res, 400, { error: 'Unsupported inspection kind' });
        return;
      }

      sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status =
        err instanceof SyntaxError
          ? 400
          : msg.includes('payload too large')
            ? 413
            : 500;
      sendJson(res, status, { error: msg });
    }
  };
}

export function createStudioServer(params: {
  store: StudioStore;
  bus: PipelineBus;
  orchestrator: JobOrchestrator;
}): http.Server {
  return http.createServer(createStudioRequestHandler(params));
}
