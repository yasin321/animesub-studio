import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, TorrentDownloadStatus } from '../types.ts';
import { parseMagnetUri, parseTorrentBuffer } from './bencode.ts';

export interface AddTorrentRequest {
  magnetUri?: string;
  torrentFilePath?: string;
  saveDir: string;
}

export interface TorrentClient {
  readonly kind: 'aria2' | 'qbittorrent' | 'mock';
  addTorrent(req: AddTorrentRequest): Promise<{ id: string; infoHash?: string; name?: string }>;
  getStatus(id: string): Promise<TorrentDownloadStatus>;
  pause(id: string): Promise<void>;
  remove(id: string, deleteFiles?: boolean): Promise<void>;
  waitForCompletion(
    id: string,
    options?: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      onProgress?: (status: TorrentDownloadStatus) => void;
    },
  ): Promise<TorrentDownloadStatus>;
}

async function pollUntilComplete(
  client: TorrentClient,
  id: string,
  options: {
    pollIntervalMs?: number;
    timeoutMs?: number;
    onProgress?: (status: TorrentDownloadStatus) => void;
  } = {},
): Promise<TorrentDownloadStatus> {
  const pollMs = options.pollIntervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 60 * 60 * 1000;
  const startedAt = Date.now();

  while (true) {
    const status = await client.getStatus(id);
    options.onProgress?.(status);
    if (status.status === 'completed' || status.status === 'seeding') {
      return status;
    }
    if (status.status === 'error') {
      throw new Error(status.errorMessage || `Torrent ${id} entered error state`);
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Torrent download timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export class Aria2RpcClient implements TorrentClient {
  public readonly kind = 'aria2' as const;
  private readonly rpcUrl: string;
  private readonly secret: string;
  private readonly fetchFn: typeof fetch;
  private nextId = 1;

  constructor(rpcUrl: string, secret = '', fetchFn: typeof fetch = globalThis.fetch) {
    this.rpcUrl = rpcUrl;
    this.secret = secret;
    this.fetchFn = fetchFn;
  }

  private async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
    const fullParams = this.secret ? [`token:${this.secret}`, ...params] : params;
    const res = await this.fetchFn(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: String(this.nextId++),
        method,
        params: fullParams,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`aria2 RPC HTTP ${res.status}: ${res.statusText}`);
    }
    const payload = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (payload.error) {
      throw new Error(`aria2 RPC error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result as T;
  }

  public async addTorrent(req: AddTorrentRequest): Promise<{ id: string; infoHash?: string; name?: string }> {
    fs.mkdirSync(req.saveDir, { recursive: true });
    const opts = { dir: req.saveDir, 'seed-time': '0' };

    if (req.torrentFilePath) {
      const buf = fs.readFileSync(req.torrentFilePath);
      const meta = parseTorrentBuffer(buf);
      const gid = await this.rpc<string>('aria2.addTorrent', [buf.toString('base64'), [], opts]);
      return { id: gid, infoHash: meta.infoHash, name: meta.name };
    }
    if (req.magnetUri) {
      const magnet = parseMagnetUri(req.magnetUri);
      const gid = await this.rpc<string>('aria2.addUri', [[req.magnetUri], opts]);
      return { id: gid, infoHash: magnet.infoHash, name: magnet.displayName };
    }
    throw new Error('Either magnetUri or torrentFilePath is required');
  }

  public async getStatus(id: string): Promise<TorrentDownloadStatus> {
    interface Aria2StatusRaw {
      gid: string;
      status: string;
      totalLength: string;
      completedLength: string;
      downloadSpeed: string;
      dir: string;
      infoHash?: string;
      errorMessage?: string;
      bittorrent?: { info?: { name?: string } };
      files?: Array<{ path: string; length: string; completedLength: string }>;
    }
    const raw = await this.rpc<Aria2StatusRaw>('aria2.tellStatus', [id]);
    const totalBytes = Number(raw.totalLength || 0);
    const completedBytes = Number(raw.completedLength || 0);
    const progress = totalBytes > 0 ? Math.min(1, completedBytes / totalBytes) : 0;

    let status: TorrentDownloadStatus['status'] = 'downloading';
    if (raw.status === 'complete') status = 'completed';
    else if (raw.status === 'waiting') status = 'queued';
    else if (raw.status === 'paused') status = 'paused';
    else if (raw.status === 'error' || raw.status === 'removed') status = 'error';

    const files = (raw.files ?? []).map((f) => ({
      path: f.path,
      length: Number(f.length || 0),
      completedBytes: Number(f.completedLength || 0),
    }));

    return {
      id: raw.gid,
      name: raw.bittorrent?.info?.name || path.basename(files[0]?.path || raw.gid),
      infoHash: raw.infoHash,
      status,
      totalBytes,
      completedBytes,
      downloadSpeedBps: Number(raw.downloadSpeed || 0),
      progress,
      saveDir: raw.dir,
      files,
      errorMessage: raw.errorMessage,
    };
  }

  public async pause(id: string): Promise<void> {
    await this.rpc('aria2.pause', [id]);
  }

  public async remove(id: string): Promise<void> {
    await this.rpc('aria2.remove', [id]);
  }

  public waitForCompletion(
    id: string,
    options?: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      onProgress?: (status: TorrentDownloadStatus) => void;
    },
  ): Promise<TorrentDownloadStatus> {
    return pollUntilComplete(this, id, options);
  }
}

export class QBittorrentClient implements TorrentClient {
  public readonly kind = 'qbittorrent' as const;
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly fetchFn: typeof fetch;
  private cookieHeader = '';

  constructor(
    baseUrl: string,
    username = 'admin',
    password = '',
    fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.username = username;
    this.password = password;
    this.fetchFn = fetchFn;
  }

  private async ensureLogin(): Promise<void> {
    if (this.cookieHeader) return;
    const body = new URLSearchParams({
      username: this.username,
      password: this.password,
    });
    const res = await this.fetchFn(`${this.baseUrl}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok || text.trim() !== 'Ok.') {
      throw new Error(`qBittorrent login failed: ${res.status} ${text}`);
    }
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.cookieHeader = setCookie.split(';')[0];
    }
  }

  private async apiFetch(endpoint: string, init: RequestInit = {}): Promise<Response> {
    await this.ensureLogin();
    const headers = new Headers(init.headers);
    if (this.cookieHeader) headers.set('Cookie', this.cookieHeader);
    let res = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 403) {
      this.cookieHeader = '';
      await this.ensureLogin();
      if (this.cookieHeader) headers.set('Cookie', this.cookieHeader);
      res = await this.fetchFn(`${this.baseUrl}${endpoint}`, { ...init, headers });
    }
    if (!res.ok) {
      throw new Error(`qBittorrent API ${endpoint} failed with HTTP ${res.status}`);
    }
    return res;
  }

  public async addTorrent(req: AddTorrentRequest): Promise<{ id: string; infoHash?: string; name?: string }> {
    fs.mkdirSync(req.saveDir, { recursive: true });
    const form = new FormData();
    form.set('savepath', req.saveDir);

    let infoHash = '';
    let name: string | undefined;

    if (req.torrentFilePath) {
      const buf = fs.readFileSync(req.torrentFilePath);
      const meta = parseTorrentBuffer(buf);
      infoHash = meta.infoHash;
      name = meta.name;
      form.set('torrents', new Blob([buf]), path.basename(req.torrentFilePath));
    } else if (req.magnetUri) {
      const magnet = parseMagnetUri(req.magnetUri);
      infoHash = magnet.infoHash;
      name = magnet.displayName;
      form.set('urls', req.magnetUri);
    } else {
      throw new Error('Either magnetUri or torrentFilePath is required');
    }

    await this.apiFetch('/api/v2/torrents/add', { method: 'POST', body: form });
    return { id: infoHash, infoHash, name };
  }

  public async getStatus(id: string): Promise<TorrentDownloadStatus> {
    interface QBitInfo {
      hash: string;
      name: string;
      state: string;
      total_size: number;
      completed: number;
      dlspeed: number;
      progress: number;
      save_path: string;
    }
    interface QBitFile {
      name: string;
      size: number;
      progress: number;
    }

    const infoRes = await this.apiFetch(`/api/v2/torrents/info?hashes=${encodeURIComponent(id)}`);
    const items = (await infoRes.json()) as QBitInfo[];
    if (items.length === 0) {
      throw new Error(`Torrent hash not found in qBittorrent: ${id}`);
    }
    const item = items[0];
    const filesRes = await this.apiFetch(`/api/v2/torrents/files?hash=${encodeURIComponent(id)}`);
    const rawFiles = (await filesRes.json()) as QBitFile[];

    let status: TorrentDownloadStatus['status'] = 'downloading';
    if (['uploading', 'stalledUP', 'queuedUP', 'forcedUP', 'pausedUP'].includes(item.state) || item.progress >= 1) {
      status = 'completed';
    } else if (item.state.startsWith('paused')) {
      status = 'paused';
    } else if (item.state === 'error' || item.state === 'missingFiles') {
      status = 'error';
    } else if (item.state.includes('queued') || item.state === 'metaDL') {
      status = 'queued';
    }

    return {
      id: item.hash,
      name: item.name,
      infoHash: item.hash,
      status,
      totalBytes: item.total_size,
      completedBytes: item.completed,
      downloadSpeedBps: item.dlspeed,
      progress: item.progress,
      saveDir: item.save_path,
      files: rawFiles.map((f) => ({
        path: path.join(item.save_path, f.name),
        length: f.size,
        completedBytes: Math.round(f.size * f.progress),
      })),
    };
  }

  public async pause(id: string): Promise<void> {
    const body = new URLSearchParams({ hashes: id });
    await this.apiFetch('/api/v2/torrents/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  public async remove(id: string, deleteFiles = false): Promise<void> {
    const body = new URLSearchParams({
      hashes: id,
      deleteFiles: deleteFiles ? 'true' : 'false',
    });
    await this.apiFetch('/api/v2/torrents/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  }

  public waitForCompletion(
    id: string,
    options?: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      onProgress?: (status: TorrentDownloadStatus) => void;
    },
  ): Promise<TorrentDownloadStatus> {
    return pollUntilComplete(this, id, options);
  }
}

export class MockTorrentClient implements TorrentClient {
  public readonly kind = 'mock' as const;
  private readonly store = new Map<string, TorrentDownloadStatus>();
  private readonly fixtureFile?: string;

  constructor(fixtureFile?: string) {
    this.fixtureFile = fixtureFile;
  }

  public async addTorrent(req: AddTorrentRequest): Promise<{ id: string; infoHash?: string; name?: string }> {
    fs.mkdirSync(req.saveDir, { recursive: true });
    let infoHash = '0000000000000000000000000000000000000000';
    let name = 'mock-release.mkv';
    if (req.torrentFilePath) {
      const meta = parseTorrentBuffer(fs.readFileSync(req.torrentFilePath));
      infoHash = meta.infoHash;
      name = meta.name;
    } else if (req.magnetUri) {
      const magnet = parseMagnetUri(req.magnetUri);
      infoHash = magnet.infoHash;
      if (magnet.displayName) name = magnet.displayName;
    }

    const outPath = path.join(req.saveDir, name.endsWith('.mkv') ? name : `${name}.mkv`);
    if (this.fixtureFile && fs.existsSync(this.fixtureFile)) {
      fs.copyFileSync(this.fixtureFile, outPath);
    } else if (!fs.existsSync(outPath)) {
      fs.writeFileSync(outPath, Buffer.from('MOCK_MKV_CONTENT'), 'utf8');
    }
    const size = fs.statSync(outPath).size;
    const id = `mock-${infoHash.slice(0, 12)}`;
    this.store.set(id, {
      id,
      name: path.basename(outPath),
      infoHash,
      status: 'completed',
      totalBytes: size,
      completedBytes: size,
      downloadSpeedBps: 0,
      progress: 1,
      saveDir: req.saveDir,
      files: [{ path: outPath, length: size, completedBytes: size }],
    });
    return { id, infoHash, name: path.basename(outPath) };
  }

  public async getStatus(id: string): Promise<TorrentDownloadStatus> {
    const item = this.store.get(id);
    if (!item) throw new Error(`Mock torrent not found: ${id}`);
    return item;
  }

  public async pause(id: string): Promise<void> {
    const item = this.store.get(id);
    if (item) item.status = 'paused';
  }

  public async remove(id: string): Promise<void> {
    this.store.delete(id);
  }

  public waitForCompletion(
    id: string,
    options?: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      onProgress?: (status: TorrentDownloadStatus) => void;
    },
  ): Promise<TorrentDownloadStatus> {
    return pollUntilComplete(this, id, { ...options, pollIntervalMs: 10 });
  }
}

export function createTorrentClient(config: AppConfig, mockFixture?: string): TorrentClient {
  if (config.torrentClient === 'qbittorrent') {
    return new QBittorrentClient(config.qbitUrl, config.qbitUsername, config.qbitPassword);
  }
  if (config.torrentClient === 'mock') {
    return new MockTorrentClient(mockFixture);
  }
  return new Aria2RpcClient(config.aria2RpcUrl, config.aria2RpcSecret);
}
