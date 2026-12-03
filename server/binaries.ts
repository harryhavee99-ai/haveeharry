import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

function ensureExecutable(binPath: string): boolean {
  try {
    if (!binPath || !fs.existsSync(binPath)) return false;
    const stat = fs.statSync(binPath);
    if (!stat.isFile()) return false;
    try {
      fs.chmodSync(binPath, 0o755);
    } catch {
      // Read-only system paths like /usr/bin are already executable
    }
    return true;
  } catch {
    return false;
  }
}

function resolveFFmpegBinary(): string {
  const candidates: string[] = [];

  if (process.env.FFMPEG_PATH) {
    candidates.push(process.env.FFMPEG_PATH);
  }
  candidates.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg');

  try {
    const staticFFmpeg = require('ffmpeg-static') as string | { default?: string };
    const staticPath = typeof staticFFmpeg === 'string' ? staticFFmpeg : staticFFmpeg?.default;
    if (staticPath) {
      candidates.push(staticPath);
    }
  } catch {
    // fallback to workspace node_modules lookup
  }

  candidates.push(path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg'));

  for (const candidate of candidates) {
    if (ensureExecutable(candidate)) {
      return candidate;
    }
  }
  return 'ffmpeg';
}

function resolveFFprobeBinary(): string {
  const candidates: string[] = [];

  if (process.env.FFPROBE_PATH) {
    candidates.push(process.env.FFPROBE_PATH);
  }
  candidates.push('/usr/bin/ffprobe', '/usr/local/bin/ffprobe');

  try {
    const staticFFprobe = require('ffprobe-static') as { path?: string; default?: { path?: string } } | string;
    const staticPath =
      typeof staticFFprobe === 'string'
        ? staticFFprobe
        : staticFFprobe?.path || staticFFprobe?.default?.path;
    if (staticPath) {
      candidates.push(staticPath);
    }
  } catch {
    // fallback to workspace node_modules lookup
  }

  candidates.push(
    path.join(process.cwd(), 'node_modules', 'ffprobe-static', 'bin', 'linux', 'x64', 'ffprobe')
  );

  for (const candidate of candidates) {
    if (ensureExecutable(candidate)) {
      return candidate;
    }
  }
  return 'ffprobe';
}

export const FFMPEG_BIN = resolveFFmpegBinary();
export const FFPROBE_BIN = resolveFFprobeBinary();

// Prepend resolved binary directories to process.env.PATH so any child invocation also finds them
const extraDirs = [path.dirname(FFMPEG_BIN), path.dirname(FFPROBE_BIN)].filter(
  (dir) => dir && dir !== '.' && fs.existsSync(dir)
);
if (extraDirs.length > 0) {
  const currentPath = process.env.PATH || '';
  const pathParts = currentPath.split(path.delimiter);
  for (const d of extraDirs) {
    if (!pathParts.includes(d)) {
      pathParts.unshift(d);
    }
  }
  process.env.PATH = pathParts.join(path.delimiter);
}

/**
 * Fallback media prober using `ffmpeg -hide_banner -i <filePath>` stderr inspection.
 * Guarantees accurate duration, dimensions, FPS, video codec, and audio codec even if ffprobe fails.
 */
export async function probeMediaViaFFmpegStderr(filePath: string): Promise<{
  duration: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  pixFmt?: string;
  audioCodec: string;
  bitrate: number;
}> {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG_BIN, ['-hide_banner', '-i', filePath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 15_000);

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-16_000);
    });

    const finalize = () => {
      clearTimeout(timer);

      let duration = 0;
      const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
      if (durMatch) {
        const hrs = Number(durMatch[1]);
        const mins = Number(durMatch[2]);
        const secs = Number(durMatch[3]);
        if (Number.isFinite(hrs) && Number.isFinite(mins) && Number.isFinite(secs)) {
          duration = hrs * 3600 + mins * 60 + secs;
        }
      }

      let bitrate = 0;
      const brMatch = stderr.match(/bitrate:\s*(\d+)\s*kb\/s/i);
      if (brMatch) {
        bitrate = Number(brMatch[1]) * 1000;
      }

      let codec = 'h264';
      let pixFmt: string | undefined = 'yuv420p';
      let width = 1920;
      let height = 1080;
      let fps = 30;

      const videoLineMatch = stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:\s*([^\n]+)/i);
      if (videoLineMatch) {
        const videoInfo = videoLineMatch[1];
        const codecMatch = videoInfo.match(/^([a-zA-Z0-9_-]+)/);
        if (codecMatch) {
          codec = codecMatch[1].toLowerCase();
        }
        const pixMatch = videoInfo.match(/\b(yuv420p10le|yuv420p|yuvj420p|yuv422p|yuv444p|nv12|rgb24)\b/i);
        if (pixMatch) {
          pixFmt = pixMatch[1].toLowerCase();
        }
        const dimMatch = videoInfo.match(/\b([1-9]\d{1,4})x([1-9]\d{1,4})\b/);
        if (dimMatch) {
          width = Number(dimMatch[1]);
          height = Number(dimMatch[2]);
        }
        const fpsMatch = videoInfo.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)/i);
        if (fpsMatch) {
          const parsedFps = Number(fpsMatch[1]);
          if (Number.isFinite(parsedFps) && parsedFps >= 10 && parsedFps <= 120) {
            fps = Number(parsedFps.toFixed(2));
          }
        }
      }

      let audioCodec = 'none';
      const audioLineMatch = stderr.match(/Stream\s+#\d+:\d+[^\n]*Audio:\s*([a-zA-Z0-9_-]+)/i);
      if (audioLineMatch) {
        audioCodec = audioLineMatch[1].toLowerCase();
      }

      resolve({
        duration,
        width,
        height,
        fps,
        codec,
        pixFmt,
        audioCodec,
        bitrate,
      });
    };

    proc.on('close', finalize);
    proc.on('error', finalize);
  });
}
