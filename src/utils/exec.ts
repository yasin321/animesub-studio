import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function runBinary(
  binaryPath: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<ExecResult> {
  const timeout = options.timeoutMs ?? 120_000;
  const maxBuffer = options.maxBuffer ?? 32 * 1024 * 1024;
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      cwd: options.cwd,
      timeout,
      maxBuffer,
      windowsHide: true,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const detail = (e.stderr || e.message || 'Command failed').trim();
    throw new Error(`Command "${path.basename(binaryPath)}" failed (exit ${exitCode}): ${detail}`);
  }
}

const COMMON_WINDOWS_LOCATIONS: Record<string, string[]> = {
  ffmpeg: [
    'C:\\Program Files\\FFmpeg\\bin\\ffmpeg.exe',
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
  ],
  ffprobe: [
    'C:\\Program Files\\FFmpeg\\bin\\ffprobe.exe',
    'C:\\ffmpeg\\bin\\ffprobe.exe',
    'C:\\ProgramData\\chocolatey\\bin\\ffprobe.exe',
  ],
  mkvmerge: [
    'C:\\Program Files\\MKVToolNix\\mkvmerge.exe',
    'C:\\Program Files (x86)\\MKVToolNix\\mkvmerge.exe',
  ],
  mkvextract: [
    'C:\\Program Files\\MKVToolNix\\mkvextract.exe',
    'C:\\Program Files (x86)\\MKVToolNix\\mkvextract.exe',
  ],
  aria2c: [
    'C:\\Program Files\\aria2\\aria2c.exe',
    'C:\\ProgramData\\chocolatey\\bin\\aria2c.exe',
  ],
};

export function findBinary(name: string, explicitPath?: string): string | null {
  if (explicitPath && explicitPath.trim()) {
    const resolved = path.resolve(explicitPath.trim());
    if (fs.existsSync(resolved)) return resolved;
  }

  const exeName = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    if (process.platform === 'win32') {
      const bare = path.join(dir, name);
      if (fs.existsSync(bare)) return bare;
    }
  }

  if (process.platform === 'win32') {
    const baseKey = name.replace(/\.exe$/i, '').toLowerCase();
    for (const candidate of COMMON_WINDOWS_LOCATIONS[baseKey] ?? []) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}
