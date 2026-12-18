import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import type {
  AnalysisConfig,
  ClipRecord,
  ExportJob,
  ExportOptions,
  HookCandidate,
  ProjectRecord,
  SystemCapabilities,
} from './shared/types.ts';
import { store, MUSIC_DIR, PROJECTS_DIR } from './server/store.ts';
import { logBackendError, sanitizeErrorMessage } from './server/logger.ts';
import { ensureMusicFileByName, getMusicTracks } from './server/music.ts';
import { isGeminiConfigured } from './server/gemini.ts';
import { FFMPEG_BIN, FFPROBE_BIN } from './server/binaries.ts';
import {
  analyzeClipAudioAndGenerateCaptions,
  buildClipFromHookCandidate,
  buildFullVideoCaptionClip,
  createInitialPipelineStages,
  createRealSampleVideoProject,
  createStandaloneTranscriptCaptionProject,
  extractClipAudioWaveform,
  extractThumbnail,
  getOrExtractProjectSpeechAudioPath,
  importTranscriptIntoProjectClip,
  isPipelineRunning,
  probeVideoFile,
  refreshHookCandidateTranscriptFields,
  regenerateSingleClip,
  resyncProjectCaptionsWithAudio,
  runAnalysisPipeline,
  syncBrowserTranscriptIntoProject,
} from './server/pipeline.ts';
import {
  buildClipDownloadFilename,
  buildRawClipDownloadFilename,
  ensureCaptionFontCached,
  generateAssSubtitles,
  generateJsonTranscript,
  generateSrtSubtitles,
  generateTxtTranscript,
  generateVttSubtitles,
  getClipSegments,
  renderChromaCaptionsMp4,
  renderClipWithFFmpeg,
  renderRawTrimmedClipMp4,
  renderSoftSubtitledMp4,
  resolveClipMp4Path,
  resolveClipRawMp4Path,
  streamProjectClipsZip,
} from './server/renderer.ts';
import { isAudioFilenameOrMime, isAudioProject, resolveMediaMimeType } from './shared/presets.ts';

const execFileAsync = promisify(execFile);

const DOWNLOAD_SIGNING_SECRET =
  process.env.DOWNLOAD_SIGNING_SECRET || crypto.createHash('sha256').update(process.cwd() + ':clipgenius-mp4-sign').digest('hex');

function signDownloadToken(projectId: string, clipId: string, filename: string, expUnixSec: number): string {
  return crypto
    .createHmac('sha256', DOWNLOAD_SIGNING_SECRET)
    .update(`${projectId}:${clipId}:${filename}:${expUnixSec}`)
    .digest('hex');
}

function verifyDownloadToken(
  projectId: string,
  clipId: string,
  filename: string,
  token: string,
  expUnixSec: number
): boolean {
  if (!Number.isFinite(expUnixSec) || expUnixSec < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = signDownloadToken(projectId, clipId, filename, expUnixSec);
  if (token.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

const BLOCKED_NON_MEDIA_EXTENSIONS = new Set([
  '.txt',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.json',
  '.xml',
  '.html',
  '.htm',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.exe',
  '.dmg',
  '.apk',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.svg',
  '.webp',
]);
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB high-speed proxy-safe chunks (supports parallel worker streaming & unlimited file sizes)

const activePreviewTranscodes = new Map<string, Promise<string | undefined>>();

/**
 * Ensures any uploaded video format (MP4, MOV, MKV, WebM, AVI, FLV, WMV, 3GP, TS, MTS, M2TS, MPEG, VOB,
 * OGV, MXF, HEVC/H.265, ProRes, 10-bit H.264, AC3/EAC3/PCM audio, etc.) has a universal browser-playable
 * H.264 (yuv420p) + AAC MP4 preview (`preview_browser.mp4`).
 */
async function ensureBrowserH264Preview(
  project: ProjectRecord,
  options: { forceTranscode?: boolean; waitIfFast?: boolean } = {}
): Promise<{ sourceUrl?: string; status: 'ready' | 'transcoding' | 'failed' }> {
  const { forceTranscode = false, waitIfFast = true } = options;
  if (!project.sourcePath || !fs.existsSync(project.sourcePath)) {
    return { sourceUrl: project.sourceUrl, status: 'failed' };
  }
  if (isAudioProject(project)) {
    const directAudioUrl =
      project.audioUrl ||
      project.sourceUrl ||
      `/media/projects/${project.id}/${path.basename(project.sourcePath)}`;
    project.audioUrl = directAudioUrl;
    project.sourceUrl = directAudioUrl;
    project.browserProxyStatus = 'ready';
    store.upsertProject(project);
    return { sourceUrl: directAudioUrl, status: 'ready' };
  }

  const projectDir = store.getProjectDir(project.id);
  const previewPath = path.join(projectDir, 'preview_browser.mp4');
  const previewTmpPath = path.join(projectDir, 'preview_browser.tmp.mp4');
  const previewUrl = `/media/projects/${project.id}/preview_browser.mp4`;

  if (!forceTranscode && fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) {
    project.sourceUrl = `${previewUrl}?t=${fs.statSync(previewPath).mtimeMs}`;
    project.browserProxyStatus = 'ready';
    store.upsertProject(project);
    return { sourceUrl: project.sourceUrl, status: 'ready' };
  }

  const meta = project.metadata ?? (await probeVideoFile(project.sourcePath));
  const ext = path.extname(project.sourcePath).toLowerCase() || '.mp4';
  const targetFilename = path.basename(project.sourcePath);

  const isH264 = meta.codec === 'h264' || meta.codec === 'avc1';
  const is8BitYuv420 =
    !meta.pixFmt || meta.pixFmt === 'yuv420p' || meta.pixFmt === 'yuvj420p' || meta.pixFmt === 'nv12';
  const isBrowserAudio =
    meta.audioCodec === 'aac' ||
    meta.audioCodec === 'mp3' ||
    meta.audioCodec === 'opus' ||
    meta.audioCodec === 'none';

  // Only treat native .mp4 with 8-bit yuv420p H.264 + AAC/MP3 as directly playable without a proxy
  // (unless forceTranscode was explicitly requested after a browser <video> error or user clicked "Render H.264 Preview").
  const isDirectlyBrowserPlayable =
    !forceTranscode && ext === '.mp4' && isH264 && is8BitYuv420 && isBrowserAudio;

  if (isDirectlyBrowserPlayable) {
    const directUrl = `/media/projects/${project.id}/${targetFilename}`;
    project.sourceUrl = directUrl;
    project.browserProxyStatus = 'ready';
    store.upsertProject(project);
    return { sourceUrl: directUrl, status: 'ready' };
  }

  // If a background transcode is already running for this project, attach to it
  if (activePreviewTranscodes.has(project.id)) {
    if (waitIfFast) {
      const doneUrl = await Promise.race([
        activePreviewTranscodes.get(project.id)!,
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 12000)),
      ]);
      if (doneUrl) {
        return { sourceUrl: doneUrl, status: 'ready' };
      }
    }
    return { sourceUrl: project.sourceUrl, status: 'transcoding' };
  }

  // Can we fast-remux video stream without re-encoding video? (Only when video is already 8-bit H.264 yuv420p and forceTranscode is false)
  const canRemuxVideo = !forceTranscode && isH264 && is8BitYuv420;

  if (canRemuxVideo && waitIfFast && meta.fileSize <= 500 * 1024 * 1024) {
    try {
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-loglevel',
          'error',
          '-y',
          '-i',
          project.sourcePath,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c:v',
          'copy',
          ...(meta.audioCodec !== 'none' ? ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'] : ['-an']),
          '-f',
          'mp4',
          '-movflags',
          '+faststart',
          previewTmpPath,
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: 18000 }
      );
      if (fs.existsSync(previewTmpPath) && fs.statSync(previewTmpPath).size > 0) {
        fs.renameSync(previewTmpPath, previewPath);
        const finalUrl = `${previewUrl}?t=${Date.now()}`;
        project.sourceUrl = finalUrl;
        project.browserProxyStatus = 'ready';
        store.upsertProject(project);
        return { sourceUrl: finalUrl, status: 'ready' };
      }
    } catch {
      try {
        if (fs.existsSync(previewTmpPath)) fs.unlinkSync(previewTmpPath);
      } catch {
        // ignore
      }
    }
  }

  // Transcode to universal H.264 (libx264, yuv420p, avc1 High@4.1) + AAC stereo MP4 with +faststart
  project.browserProxyStatus = 'transcoding';
  store.upsertProject(project);

  const transcodeArgs = [
    '-loglevel',
    'error',
    '-y',
    '-i',
    project.sourcePath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-vf',
    'scale=trunc(min(1280\\,iw)/2)*2:trunc(ow/a/2)*2',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '22',
    '-profile:v',
    'high',
    '-level:v',
    '4.1',
    '-tag:v',
    'avc1',
    '-pix_fmt',
    'yuv420p',
    ...(meta.audioCodec !== 'none' ? ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'] : ['-an']),
    '-f',
    'mp4',
    '-movflags',
    '+faststart',
    previewTmpPath,
  ];

  const transcodePromise = new Promise<string | undefined>((resolve) => {
    const bgProc = spawn(FFMPEG_BIN, transcodeArgs, { stdio: 'ignore' });
    bgProc.on('close', (code) => {
      activePreviewTranscodes.delete(project.id);
      const latest = store.getProject(project.id);
      if (code === 0 && fs.existsSync(previewTmpPath) && fs.statSync(previewTmpPath).size > 0) {
        try {
          fs.renameSync(previewTmpPath, previewPath);
          const readyUrl = `${previewUrl}?t=${Date.now()}`;
          if (latest) {
            latest.sourceUrl = readyUrl;
            latest.browserProxyStatus = 'ready';
            store.upsertProject(latest);
          }
          resolve(readyUrl);
          return;
        } catch {
          // fall through
        }
      }
      try {
        if (fs.existsSync(previewTmpPath)) fs.unlinkSync(previewTmpPath);
      } catch {
        // ignore
      }
      if (latest) {
        latest.browserProxyStatus = 'failed';
        store.upsertProject(latest);
      }
      resolve(undefined);
    });
    bgProc.on('error', () => {
      activePreviewTranscodes.delete(project.id);
      const latest = store.getProject(project.id);
      if (latest) {
        latest.browserProxyStatus = 'failed';
        store.upsertProject(latest);
      }
      resolve(undefined);
    });
  });

  activePreviewTranscodes.set(project.id, transcodePromise);

  // Wait up to 3.5 seconds synchronously for short clips so the upload completes rapidly while background H.264 proxy finishes
  const fallbackDirectUrl = project.sourceUrl || `/media/projects/${project.id}/${targetFilename}`;
  if (waitIfFast) {
    const fastResult = await Promise.race([
      transcodePromise,
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 3500)),
    ]);
    if (fastResult) {
      return { sourceUrl: fastResult, status: 'ready' };
    }
  }

  return { sourceUrl: fallbackDirectUrl, status: 'transcoding' };
}

let cachedCaps: Omit<SystemCapabilities, 'geminiConfigured'> | null = null;

async function detectCapabilities(): Promise<SystemCapabilities> {
  if (!cachedCaps) {
    let ffmpegAvailable = false;
    let ffprobeAvailable = false;
    let h265Supported = false;
    try {
      const { stdout } = await execFileAsync(FFMPEG_BIN, ['-encoders']);
      ffmpegAvailable = true;
      h265Supported = stdout.includes('libx265');
    } catch {
      ffmpegAvailable = false;
    }
    try {
      await execFileAsync(FFPROBE_BIN, ['-version']);
      ffprobeAvailable = true;
    } catch {
      ffprobeAvailable = ffmpegAvailable;
    }
    cachedCaps = {
      ffmpegAvailable,
      ffprobeAvailable,
      h265Supported,
      maxUploadDurationHours: 5,
    };
  }
  return {
    ...cachedCaps,
    geminiConfigured: isGeminiConfigured(),
  };
}

// Sequential export worker queue so FFmpeg doesn't thrash CPU during batch renders
const renderQueue: Array<{ projectId: string; clipId: string; jobId: string; options: ExportOptions }> = [];
let renderWorkerActive = false;

async function processRenderQueue(): Promise<void> {
  if (renderWorkerActive) return;
  renderWorkerActive = true;
  while (renderQueue.length > 0) {
    const item = renderQueue.shift()!;
    const project = store.getProject(item.projectId);
    const clip = project?.clips.find((c) => c.id === item.clipId);
    const job = store.getExportJob(item.jobId);
    if (!project || !clip || !job) continue;

    try {
      await renderClipWithFFmpeg({
        project,
        clip,
        options: item.options,
        existingJob: job,
      });
    } catch (err) {
      const safeErr = logBackendError({
        projectId: item.projectId,
        jobId: item.jobId,
        stage: 'ffmpeg_render',
        httpStatus: 500,
        route: 'worker:processRenderQueue',
        error: err,
      });
      job.status = 'failed';
      job.error = safeErr;
      store.upsertExportJob(job);
    }
  }
  renderWorkerActive = false;
}

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // Prevent stale cached API payloads on browser reloads and polling
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  // Serve project videos, thumbnails, and rendered H.264 MP4s with explicit HTTP 206 Partial Content Byte-Range streaming
  // so HTML5 <video> elements scrub, seek, and play smoothly across Chrome, Safari, Edge, and Firefox.
  app.use('/media/projects', (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const relPath = decodeURIComponent(req.path || '').replace(/^\/+/, '');
    if (!relPath || relPath.includes('..')) return next();

    const resolvedBase = path.resolve(PROJECTS_DIR);
    const fullPath = path.resolve(resolvedBase, relPath);
    if (!fullPath.startsWith(resolvedBase + path.sep)) return next();
    if (!fs.existsSync(fullPath)) return next();

    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      return next();
    }
    if (!stat.isFile() || stat.size <= 0) return next();

    const ext = path.extname(fullPath).toLowerCase();
    const isVideo =
      ext === '.mp4' ||
      ext === '.webm' ||
      ext === '.mov' ||
      ext === '.m4v' ||
      ext === '.mkv' ||
      ext === '.avi' ||
      ext === '.ts' ||
      ext === '.3gp' ||
      ext === '.flv' ||
      ext === '.wmv' ||
      ext === '.mpeg' ||
      ext === '.mpg' ||
      ext === '.ogv' ||
      ext === '.mp3' ||
      ext === '.wav' ||
      ext === '.m4a' ||
      ext === '.aac' ||
      ext === '.ogg' ||
      ext === '.oga' ||
      ext === '.flac' ||
      ext === '.opus' ||
      ext === '.wma' ||
      ext === '.aiff' ||
      ext === '.aif';

    if (!isVideo) return next();

    const mimeMap: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.ogv': 'video/ogg',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.ts': 'video/mp2t',
      '.3gp': 'video/3gpp',
      '.flv': 'video/x-flv',
      '.wmv': 'video/x-ms-wmv',
      '.mpeg': 'video/mpeg',
      '.mpg': 'video/mpeg',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.ogg': 'audio/ogg',
      '.oga': 'audio/ogg',
      '.flac': 'audio/flac',
      '.opus': 'audio/ogg',
      '.wma': 'audio/x-ms-wma',
      '.aiff': 'audio/aiff',
      '.aif': 'audio/aiff',
    };

    const contentType = mimeMap[ext] || 'video/mp4';
    const fileSize = stat.size;
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      if (Number.isNaN(start) || start < 0 || start >= fileSize) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.end();
      }
      const end = Math.min(fileSize - 1, Number.isNaN(requestedEnd) ? fileSize - 1 : requestedEnd);
      const chunkLength = end - start + 1;

      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(chunkLength));

      if (req.method === 'HEAD') return res.end();

      const stream = fs.createReadStream(fullPath, { start, end });
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      return stream.pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(fullPath);
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  });

  app.use('/media/projects', express.static(PROJECTS_DIR));
  app.get('/media/music/:filename', async (req, res, next) => {
    const filePath = await ensureMusicFileByName(req.params.filename);
    if (!filePath) return next();
    res.sendFile(filePath);
  });
  app.use('/media/music', express.static(MUSIC_DIR));

  // Automatically prepare any projects that stalled on server-side 401/403 transcription auth so the browser Gemini bridge can sync them immediately
  setImmediate(() => {
    try {
      for (const existingProj of store.getProjects()) {
        if (
          existingProj.status === 'failed' &&
          existingProj.failedStage === 'transcription' &&
          existingProj.sourcePath &&
          fs.existsSync(existingProj.sourcePath)
        ) {
          const existingFull = existingProj.clips.find((c) => c.isFullVideoCaption);
          const fullClip = buildFullVideoCaptionClip(
            existingProj,
            existingProj.analysisConfig?.captionPresetId,
            existingFull?.id
          );
          if (existingFull) {
            existingProj.clips = existingProj.clips.map((c) => (c.id === existingFull.id ? fullClip : c));
          } else {
            existingProj.clips = [fullClip, ...existingProj.clips];
          }
          for (const st of existingProj.pipelineStages) {
            st.status = 'completed';
            st.progress = 100;
          }
          existingProj.status = 'ready';
          existingProj.errorMessage = undefined;
          existingProj.failedStage = undefined;
          store.upsertProject(existingProj);
        }
      }
    } catch {
      // Ignore startup project recovery errors
    }
  });

  // Lightweight JSON health endpoint used by uploader to confirm server readiness
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  // System capabilities & storage info
  app.get('/api/system/capabilities', async (_req, res) => {
    try {
      const capabilities = await detectCapabilities();
      const storage = store.getStorageUsageBytes();
      res.json({ capabilities, storage });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect system capabilities' });
    }
  });

  // Settings
  app.get('/api/settings', (_req, res) => {
    res.json(store.getSettings());
  });

  app.patch('/api/settings', (req, res) => {
    const updated = store.updateSettings(req.body ?? {});
    res.json(updated);
  });

  // Royalty-free music library (instant metadata response; audio files synthesize lazily on play/render)
  app.get('/api/music', (_req, res) => {
    res.json(getMusicTracks());
  });

  // Projects list & detail
  app.get('/api/projects', (_req, res) => {
    res.json(store.getProjects());
  });

  app.get('/api/projects/:id', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // Automatic stall recovery: if a project is marked 'analyzing' but no worker is running on the server, resume automatically
    if (
      project.status === 'analyzing' &&
      !isPipelineRunning(project.id) &&
      project.sourcePath &&
      fs.existsSync(project.sourcePath)
    ) {
      void runAnalysisPipeline(project.id);
    }
    res.json({ ...project, isRunning: isPipelineRunning(project.id) });
  });

  // Real-time Server-Sent Events stream for project processing & export status
  app.get('/api/projects/:id/events', (req, res) => {
    const projectId = req.params.id;
    const initial = store.getProject(projectId);
    if (!initial) return res.status(404).json({ error: 'Project not found' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let lastPayload = '';
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      clearInterval(heartbeat);
    };

    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    const sendSnapshot = () => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      const current = store.getProject(projectId);
      if (!current) {
        safeWrite(`event: deleted\ndata: ${JSON.stringify({ projectId })}\n\n`);
        cleanup();
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // ignore close errors
        }
        return;
      }
      const snapshot = JSON.stringify({
        project: { ...current, isRunning: isPipelineRunning(projectId) },
        exports: store.getExportJobs(projectId),
      });
      if (snapshot !== lastPayload) {
        lastPayload = snapshot;
        safeWrite(`event: update\ndata: ${snapshot}\n\n`);
      }
    };

    const interval = setInterval(sendSnapshot, 1200);
    const heartbeat = setInterval(() => {
      safeWrite(': heartbeat\n\n');
    }, 15000);

    sendSnapshot();

    req.on('close', cleanup);
    res.on('error', cleanup);
  });

  app.delete('/api/projects/:id', (req, res) => {
    const ok = store.deleteProject(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Project not found' });
    res.json({ deleted: true });
  });

  // Resumable Upload — Step 1: Initialize
  app.post('/api/uploads/init', (req, res) => {
    const { filename, fileSize, mimeType, totalChunks, analysisConfig } = req.body as {
      filename?: string;
      fileSize?: number;
      mimeType?: string;
      totalChunks?: number;
      analysisConfig?: Partial<AnalysisConfig>;
    };

    if (!filename || typeof fileSize !== 'number' || fileSize <= 0) {
      return res.status(400).json({ error: 'Invalid upload metadata: filename and positive fileSize are required.' });
    }

    const rawExt = path.extname(filename).toLowerCase();
    const isBlockedNonMedia =
      rawExt &&
      BLOCKED_NON_MEDIA_EXTENSIONS.has(rawExt) &&
      !(mimeType && (mimeType.toLowerCase().startsWith('video/') || mimeType.toLowerCase().startsWith('audio/')));
    if (isBlockedNonMedia) {
      return res.status(400).json({
        error: `Unsupported file format "${rawExt}". Please upload a valid video or audio file (.mp4, .mov, .mkv, .webm, .mp3, .wav, .m4a, .aac, .ogg).`,
      });
    }
    const isAudio = isAudioFilenameOrMime(filename, mimeType);
    const ext = rawExt || (isAudio ? '.mp3' : '.mp4');

    const settings = store.getSettings();
    const projectId = uuidv4();
    const uploadId = uuidv4();
    const projectDir = store.getProjectDir(projectId);
    fs.mkdirSync(path.join(projectDir, 'chunks'), { recursive: true });

    const computedChunks = totalChunks && totalChunks > 0 ? totalChunks : Math.ceil(fileSize / CHUNK_SIZE_BYTES);
    const now = new Date().toISOString();
    const effectiveMode =
      analysisConfig?.mode === 'captions_only' || (isAudio && !analysisConfig?.mode)
        ? 'captions_only'
        : 'auto_clips';

    const project: ProjectRecord = {
      id: projectId,
      uploadId,
      name: path.basename(filename, ext),
      originalFilename: filename,
      mimeType: resolveMediaMimeType(filename, mimeType),
      mediaType: isAudio ? 'audio' : 'video',
      status: 'uploading',
      uploadProgress: 0,
      uploadedChunks: [],
      totalChunks: computedChunks,
      fileSize,
      analysisConfig: {
        mode: effectiveMode,
        targetClipDuration: analysisConfig?.targetClipDuration ?? settings.defaultClipDuration,
        clipCount: analysisConfig?.clipCount ?? settings.defaultClipCount,
        language: analysisConfig?.language ?? settings.defaultLanguage,
        aspectRatio:
          effectiveMode === 'captions_only'
            ? 'original'
            : (analysisConfig?.aspectRatio ?? settings.defaultAspectRatio),
        framingMode: analysisConfig?.framingMode ?? settings.defaultFramingMode,
        captionPresetId: analysisConfig?.captionPresetId ?? settings.defaultCaptionPresetId,
        stylePresetId: analysisConfig?.stylePresetId ?? settings.defaultStylePresetId,
        motionIntensity: analysisConfig?.motionIntensity ?? settings.defaultMotionIntensity,
        aiModel: (analysisConfig?.aiModel || settings.defaultAiModel || 'gemini-3.5-flash-lite')
          .trim()
          .replace(/^(?:models\/)+/i, '')
          .trim(),
      },
      pipelineStages: createInitialPipelineStages(),
      completedAudioChunks: 0,
      totalAudioChunks: 0,
      completedTranscriptChunks: 0,
      transcript: [],
      silences: [],
      scenes: [],
      clips: [],
      createdAt: now,
      updatedAt: now,
    };

    store.upsertProject(project);
    res.json({ uploadId, projectId, chunkSize: CHUNK_SIZE_BYTES, project });
  });

  // Resumable Upload — Status & Disk Chunk Verification (enables exact resumption after interruption)
  app.get('/api/uploads/:projectId/status', (req, res) => {
    const project = store.getProject(req.params.projectId);
    if (!project) return res.status(404).json({ error: 'Upload session not found.' });

    const chunkDir = path.join(store.getProjectDir(project.id), 'chunks');
    const verifiedOnDisk: number[] = [];
    const missingChunks: number[] = [];

    if (project.status === 'uploaded' || project.status === 'analyzing' || project.status === 'ready') {
      for (let i = 0; i < project.totalChunks; i++) verifiedOnDisk.push(i);
    } else {
      for (let i = 0; i < project.totalChunks; i++) {
        const partPath = path.join(chunkDir, `part_${String(i).padStart(6, '0')}`);
        try {
          if (fs.existsSync(partPath) && fs.statSync(partPath).size > 0) {
            verifiedOnDisk.push(i);
          } else {
            missingChunks.push(i);
          }
        } catch {
          missingChunks.push(i);
        }
      }
      project.uploadedChunks = verifiedOnDisk;
      project.uploadProgress = Math.min(
        99,
        Math.round((verifiedOnDisk.length / Math.max(1, project.totalChunks)) * 100)
      );
      store.upsertProject(project);
    }

    res.json({
      uploadId: project.uploadId ?? project.id,
      projectId: project.id,
      status: project.status,
      fileSize: project.fileSize,
      totalChunks: project.totalChunks,
      uploadedChunks: verifiedOnDisk,
      missingChunks,
      uploadProgress: project.uploadProgress,
    });
  });

  // Resumable Upload — Step 2: Receive binary chunk (supports both POST and PUT for universal proxy compatibility)
  const rawChunkParser = express.raw({ type: '*/*', limit: '20mb' });
  const handleUploadChunk: express.RequestHandler = async (req, res) => {
    const projectId = req.params.projectId;
    let uploadId: string | undefined;
    try {
      const project = store.getProject(projectId);
      if (!project) return res.status(404).json({ error: 'Upload session not found.' });
      uploadId = project.uploadId;

      const chunkIndex = Number(req.params.index);
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= project.totalChunks) {
        return res.status(400).json({ error: 'Invalid chunk index.' });
      }

      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return res.status(400).json({ error: 'Empty chunk payload received.' });
      }

      const chunkDir = path.join(store.getProjectDir(project.id), 'chunks');
      await fs.promises.mkdir(chunkDir, { recursive: true });
      const chunkPath = path.join(chunkDir, `part_${String(chunkIndex).padStart(6, '0')}`);
      const tempChunkPath = `${chunkPath}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tempChunkPath, body);
      await fs.promises.rename(tempChunkPath, chunkPath);

      if (!project.uploadedChunks.includes(chunkIndex)) {
        project.uploadedChunks.push(chunkIndex);
        project.uploadedChunks.sort((a, b) => a - b);
      }
      project.uploadProgress = Math.min(
        99,
        Math.round((project.uploadedChunks.length / project.totalChunks) * 100)
      );
      // Persist DB checkpoint on first chunk, every 8 chunks, and last chunk to avoid disk thrashing
      if (
        chunkIndex === 0 ||
        project.uploadedChunks.length % 8 === 0 ||
        project.uploadedChunks.length === project.totalChunks
      ) {
        store.upsertProject(project);
      }

      res.json({
        uploadId: project.uploadId ?? project.id,
        received: chunkIndex,
        bytesReceived: body.length,
        uploadedCount: project.uploadedChunks.length,
        totalChunks: project.totalChunks,
        uploadProgress: project.uploadProgress,
      });
    } catch (err) {
      const safeErr = logBackendError({
        projectId,
        uploadId,
        stage: `upload_chunk_${req.params.index}`,
        httpStatus: 500,
        route: `${req.method} /api/uploads/:projectId/chunk/:index`,
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  };
  app.post('/api/uploads/:projectId/chunk/:index', rawChunkParser, handleUploadChunk);
  app.put('/api/uploads/:projectId/chunk/:index', rawChunkParser, handleUploadChunk);

  // Resumable Upload — Step 3: Verify all chunks, stream-assemble, validate byte size & FFprobe, optional auto-analyze handoff
  app.post('/api/uploads/:projectId/complete', async (req, res) => {
    const project = store.getProject(req.params.projectId);
    if (!project) return res.status(404).json({ error: 'Upload session not found.' });
    const reqBody = (req.body as {
      autoAnalyze?: boolean;
      clientMeta?: { duration?: number; width?: number; height?: number };
    } | undefined) ?? {};
    const autoAnalyze = Boolean(reqBody.autoAnalyze);
    const clientMeta = reqBody.clientMeta;

    // Idempotency guard: if a previous /complete succeeded and client retried after a network blip, return cleanly
    if (
      (project.status === 'uploaded' || project.status === 'analyzing' || project.status === 'ready') &&
      project.sourcePath &&
      fs.existsSync(project.sourcePath)
    ) {
      if (autoAnalyze && project.status === 'uploaded' && isGeminiConfigured() && !isPipelineRunning(project.id)) {
        void runAnalysisPipeline(project.id);
      }
      return res.json(store.getProject(project.id) ?? project);
    }

    try {
      const projectDir = store.getProjectDir(project.id);
      const chunkDir = path.join(projectDir, 'chunks');
      const ext = path.extname(project.originalFilename).toLowerCase() || '.mp4';
      const targetFilename = `source${ext}`;
      const targetPath = path.join(projectDir, targetFilename);

      const alreadyAssembled = fs.existsSync(targetPath) && fs.statSync(targetPath).size === project.fileSize;

      if (!alreadyAssembled) {
        // Verify ALL chunks exist and are non-empty on persistent disk before assembling
        const missingChunks: number[] = [];
        for (let i = 0; i < project.totalChunks; i++) {
          const partPath = path.join(chunkDir, `part_${String(i).padStart(6, '0')}`);
          if (!fs.existsSync(partPath) || fs.statSync(partPath).size === 0) {
            missingChunks.push(i);
          }
        }
        if (missingChunks.length > 0) {
          return res.status(400).json({
            error: `Missing ${missingChunks.length} upload chunk${missingChunks.length === 1 ? '' : 's'} (first missing: chunk ${missingChunks[0] + 1} of ${project.totalChunks}). Please resume upload.`,
            missingChunk: missingChunks[0],
            missingChunks,
          });
        }

        // Stream-concatenate sequentially with explicit backpressure (zero multi-GB memory buffering)
        const writeStream = fs.createWriteStream(targetPath);
        const streamErr = new Promise<never>((_resolve, reject) => {
          writeStream.once('error', reject);
        });

        try {
          for (let i = 0; i < project.totalChunks; i++) {
            const partPath = path.join(chunkDir, `part_${String(i).padStart(6, '0')}`);
            const rs = fs.createReadStream(partPath);
            for await (const buf of rs) {
              if (!writeStream.write(buf)) {
                await Promise.race([
                  new Promise<void>((resolve) => writeStream.once('drain', resolve)),
                  streamErr,
                ]);
              }
            }
          }
          await Promise.race([
            new Promise<void>((resolve) => {
              writeStream.end(() => resolve());
            }),
            streamErr,
          ]);
        } catch (assembleErr) {
          writeStream.destroy();
          fs.rmSync(targetPath, { force: true });
          throw assembleErr;
        }
      }

      // Verify assembled file size matches expected upload size before media probing
      const assembledSize = fs.statSync(targetPath).size;
      if (project.fileSize > 0 && assembledSize !== project.fileSize) {
        fs.rmSync(targetPath, { force: true });
        logBackendError({
          projectId: project.id,
          uploadId: project.uploadId,
          stage: 'upload_assembly_verify',
          httpStatus: 400,
          route: 'POST /api/uploads/:projectId/complete',
          error: new Error(`Assembled size mismatch: expected ${project.fileSize} bytes, got ${assembledSize} bytes`),
        });
        return res.status(400).json({
          error: 'Assembled video file size did not match the uploaded file. Please resume or retry the upload.',
        });
      }

      // Probe with FFprobe / FFmpeg fallback (handles MP4, MKV, MOV, WebM, HEVC, VFR, and missing header duration)
      const meta = await probeVideoFile(targetPath);
      if (clientMeta?.duration && Number.isFinite(clientMeta.duration) && clientMeta.duration > 0) {
        if (!Number.isFinite(meta.duration) || meta.duration <= 0 || meta.duration === 30) {
          meta.duration = Number(clientMeta.duration.toFixed(2));
        }
      }
      if (clientMeta?.width && clientMeta.width >= 64 && (!meta.width || meta.width === 1920)) {
        meta.width = clientMeta.width;
      }
      if (clientMeta?.height && clientMeta.height >= 64 && (!meta.height || meta.height === 1080)) {
        meta.height = clientMeta.height;
      }
      if (!Number.isFinite(meta.duration) || meta.duration <= 0) {
        meta.duration = 30;
      }

      const isAudio =
        isAudioProject(project) ||
        meta.codec === 'audio_only' ||
        isAudioFilenameOrMime(project.originalFilename, project.mimeType);

      if (isAudio) {
        project.mediaType = 'audio';
        project.mimeType = resolveMediaMimeType(project.originalFilename, project.mimeType);
        meta.codec = 'audio_only';
        meta.width = 1080;
        meta.height = 1920;
      } else {
        project.mimeType = resolveMediaMimeType(project.originalFilename, project.mimeType);
      }

      // Remove temporary chunk files only after assembly, size check & FFprobe succeed
      if (fs.existsSync(chunkDir)) {
        fs.rmSync(chunkDir, { recursive: true, force: true });
      }

      // Extract thumbnail for video files (non-fatal if a weird video stream fails thumbnail seek)
      const thumbPath = path.join(projectDir, 'thumb.jpg');
      let hasThumbnail = false;
      if (!isAudio) {
        try {
          await extractThumbnail(targetPath, thumbPath, Math.min(2, meta.duration * 0.15));
          hasThumbnail = fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0;
        } catch {
          console.log('Thumbnail extraction skipped.');
        }
      }

      const directMediaUrl = `/media/projects/${project.id}/${targetFilename}`;
      project.sourcePath = targetPath;
      project.storageRef = `local://projects/${project.id}/${targetFilename}`;
      project.originalContainer = ext.replace('.', '').toUpperCase();
      project.thumbnailUrl = hasThumbnail ? `/media/projects/${project.id}/thumb.jpg` : undefined;
      project.fileSize = meta.fileSize;
      project.metadata = meta;
      project.uploadProgress = 100;
      project.status = 'uploaded';
      project.errorMessage = undefined;
      project.failedStage = undefined;

      if (isAudio) {
        project.audioUrl = directMediaUrl;
        project.sourceUrl = directMediaUrl;
        project.browserProxyStatus = 'ready';
        store.upsertProject(project);
      } else {
        store.upsertProject(project);
        // Ensure ANY uploaded video format (MP4, MOV, MKV, WebM, AVI, FLV, WMV, 3GP, TS, MTS, MPEG, VOB, HEVC, ProRes, 10-bit, etc.)
        // gets a universal browser-playable H.264 (yuv420p) + AAC MP4 preview (`preview_browser.mp4`).
        try {
          const previewResult = await ensureBrowserH264Preview(project, {
            forceTranscode: false,
            waitIfFast: true,
          });
          project.sourceUrl = previewResult.sourceUrl || directMediaUrl;
          project.browserProxyStatus = previewResult.status;
        } catch {
          project.sourceUrl = directMediaUrl;
          project.browserProxyStatus = 'ready';
        }
        store.upsertProject(project);
      }

      // Seamless Upload-to-Processing Handoff when autoAnalyze is enabled
      if (autoAnalyze && !isPipelineRunning(project.id)) {
        void runAnalysisPipeline(project.id);
      }

      res.json(store.getProject(project.id) ?? project);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        uploadId: project.uploadId,
        stage: 'upload_complete',
        httpStatus: 500,
        route: 'POST /api/uploads/:projectId/complete',
        error: err,
      });
      project.status = 'failed';
      project.failedStage = 'upload_complete';
      project.errorMessage = safeErr;
      store.upsertProject(project);
      res.status(500).json({ error: safeErr });
    }
  });

  // Ensure or force-render a universal H.264/AAC browser preview MP4 for any uploaded video format
  app.post('/api/projects/:id/ensure-preview', async (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (!project.sourcePath || !fs.existsSync(project.sourcePath)) {
      return res.status(400).json({ error: 'Source video file is not available on disk.' });
    }
    try {
      const force = Boolean((req.body as { force?: boolean } | undefined)?.force);
      const result = await ensureBrowserH264Preview(project, {
        forceTranscode: force,
        waitIfFast: true,
      });
      const updated = store.getProject(project.id) ?? project;
      res.json({
        sourceUrl: result.sourceUrl ?? updated.sourceUrl,
        browserProxyStatus: result.status,
        project: updated,
      });
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'ensure_h264_preview',
        httpStatus: 500,
        route: 'POST /api/projects/:id/ensure-preview',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Cancel in-progress upload
  app.delete('/api/uploads/:projectId/cancel', (req, res) => {
    store.deleteProject(req.params.projectId);
    res.json({ cancelled: true });
  });

  // Create real spoken sample video (Gemini TTS + FFmpeg) for immediate testing
  app.post('/api/projects/sample', async (req, res) => {
    const projectId = uuidv4();
    let createdStub = false;
    try {
      const settings = store.getSettings();
      const bodyConfig = (req.body?.analysisConfig ?? {}) as Partial<AnalysisConfig>;
      const now = new Date().toISOString();
      const project: ProjectRecord = {
        id: projectId,
        uploadId: uuidv4(),
        name: 'Creator Craft Podcast — Ep 42 (Spoken Test)',
        originalFilename: 'creator_craft_ep42.mp4',
        mimeType: 'video/mp4',
        status: 'uploading',
        uploadProgress: 50,
        uploadedChunks: [0],
        totalChunks: 1,
        fileSize: 0,
        analysisConfig: {
          mode: bodyConfig.mode === 'captions_only' ? 'captions_only' : 'auto_clips',
          targetClipDuration: bodyConfig.targetClipDuration ?? 18,
          clipCount: bodyConfig.clipCount ?? 3,
          language: bodyConfig.language ?? 'en',
          aspectRatio:
            bodyConfig.mode === 'captions_only'
              ? 'original'
              : (bodyConfig.aspectRatio ?? settings.defaultAspectRatio),
          framingMode: bodyConfig.framingMode ?? settings.defaultFramingMode,
          captionPresetId: bodyConfig.captionPresetId ?? settings.defaultCaptionPresetId,
          stylePresetId: bodyConfig.stylePresetId ?? settings.defaultStylePresetId,
          motionIntensity: bodyConfig.motionIntensity ?? settings.defaultMotionIntensity,
        },
        pipelineStages: createInitialPipelineStages(),
        completedAudioChunks: 0,
        totalAudioChunks: 0,
        completedTranscriptChunks: 0,
        transcript: [],
        silences: [],
        scenes: [],
        clips: [],
        createdAt: now,
        updatedAt: now,
      };
      store.upsertProject(project);
      createdStub = true;
      const completed = await createRealSampleVideoProject(project);
      res.json(completed);
    } catch (err) {
      if (createdStub) {
        store.deleteProject(projectId);
      }
      const safeErr = logBackendError({
        projectId,
        stage: 'sample_generation',
        httpStatus: 500,
        route: 'POST /api/projects/sample',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Start or Resume AI Video Intelligence Pipeline
  app.post('/api/projects/:id/analyze', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (!project.sourcePath || !fs.existsSync(project.sourcePath)) {
      return res.status(400).json({ error: 'Source video is not available on disk.' });
    }

    const body = req.body as { analysisConfig?: Partial<AnalysisConfig>; restartHighlightsOnly?: boolean };
    if (body?.analysisConfig) {
      const normalizedConfig = { ...body.analysisConfig };
      if (normalizedConfig.aiModel) {
        normalizedConfig.aiModel = normalizedConfig.aiModel.trim().replace(/^(?:models\/)+/i, '').trim();
      }
      project.analysisConfig = { ...project.analysisConfig, ...normalizedConfig };
    }
    if (project.status === 'failed' || project.transcript.length === 0) {
      project.errorMessage = undefined;
      project.failedStage = undefined;
      for (const s of project.pipelineStages) {
        if (s.status === 'failed' || (project.transcript.length === 0 && s.key === 'transcription')) {
          s.status = 'pending';
          s.progress = 0;
        }
      }
    }
    if (body?.restartHighlightsOnly) {
      const resetKeys = new Set([
        'hook_discovery',
        'hook_scoring',
        'hook_verification',
        'clip_generation',
        'clip_rendering',
        'highlight_selection',
        'clip_thumbnails',
      ]);
      for (const s of project.pipelineStages) {
        if (resetKeys.has(s.key)) {
          s.status = 'pending';
          s.progress = 0;
        }
      }
      project.hookCandidates = [];
      project.hookSelectionNote = undefined;
    }
    store.upsertProject(project);

    if (!isPipelineRunning(project.id)) {
      void runAnalysisPipeline(project.id);
    }
    res.json({ started: true, project: store.getProject(project.id) });
  });

  // Hook Intelligence — Approve, Reject, or Edit Start/End Timestamps of a Hook Candidate
  app.patch('/api/projects/:id/hooks/:candidateId', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const list = project.hookCandidates ?? [];
    const idx = list.findIndex((c) => c.id === req.params.candidateId);
    if (idx < 0) return res.status(404).json({ error: 'Hook candidate not found.' });

    const existing = list[idx];
    const patch = (req.body ?? {}) as Partial<HookCandidate>;
    const maxDur = project.metadata?.duration ?? 99999;

    const nextStart =
      typeof patch.startTime === 'number' && Number.isFinite(patch.startTime)
        ? Math.max(0, Math.min(maxDur - 1.5, patch.startTime))
        : existing.startTime;
    const nextEnd =
      typeof patch.endTime === 'number' && Number.isFinite(patch.endTime)
        ? Math.max(nextStart + 1.5, Math.min(maxDur, patch.endTime))
        : existing.endTime;

    const merged: HookCandidate = {
      ...existing,
      title: typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : existing.title,
      status: patch.status ?? existing.status,
      startTime: nextStart,
      endTime: nextEnd,
    };

    const refreshed = refreshHookCandidateTranscriptFields(project, merged);
    list[idx] = refreshed;
    project.hookCandidates = list;
    store.upsertProject(project);

    res.json({ candidate: refreshed, project });
  });

  // Hook Intelligence — Generate a Real Clip & Render Verified MP4 from a Hook Candidate
  app.post('/api/projects/:id/hooks/:candidateId/generate-clip', async (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project || !project.sourcePath || !fs.existsSync(project.sourcePath)) {
      return res.status(404).json({ error: 'Project or source video not found.' });
    }
    const list = project.hookCandidates ?? [];
    const idx = list.findIndex((c) => c.id === req.params.candidateId);
    if (idx < 0) return res.status(404).json({ error: 'Hook candidate not found.' });

    try {
      const candidate = refreshHookCandidateTranscriptFields(project, list[idx]);
      const existingClipIdx = candidate.clipId
        ? project.clips.findIndex((c) => c.id === candidate.clipId)
        : -1;

      const clip = buildClipFromHookCandidate(
        project,
        candidate,
        existingClipIdx >= 0 ? project.clips[existingClipIdx].id : undefined
      );
      clip.renderStatus = 'queued';
      clip.renderStageDetail = 'Queued for FFmpeg MP4 render...';

      const thumbPath = path.join(store.getProjectDir(project.id), 'clips', clip.id, 'thumb.jpg');
      try {
        await extractThumbnail(project.sourcePath, thumbPath, clip.startTime + Math.min(2, clip.duration * 0.25));
        clip.thumbnailUrl = `/media/projects/${project.id}/clips/${clip.id}/thumb.jpg?t=${Date.now()}`;
      } catch {
        if (project.thumbnailUrl) clip.thumbnailUrl = project.thumbnailUrl;
      }

      if (existingClipIdx >= 0) {
        project.clips[existingClipIdx] = clip;
      } else {
        project.clips.unshift(clip);
      }

      candidate.clipId = clip.id;
      candidate.status = 'generated';
      list[idx] = candidate;
      project.hookCandidates = list;
      store.upsertProject(project);

      const settings = store.getSettings();
      const options: ExportOptions = {
        resolution: settings.defaultExportResolution === '4k' ? '1080p' : settings.defaultExportResolution,
        codec: 'h264',
        fps: settings.defaultExportFps || 30,
        quality: 'excellent',
        embedCaptions: true,
        includeMusic: true,
      };
      const exportJob: ExportJob = {
        id: uuidv4(),
        projectId: project.id,
        clipId: clip.id,
        clipTitle: clip.title,
        status: 'queued',
        stage: 'queued',
        stageDetail: 'Queued for MP4 rendering & FFprobe validation...',
        progress: 0,
        options,
        createdAt: new Date().toISOString(),
      };
      store.upsertExportJob(exportJob);
      renderQueue.push({ projectId: project.id, clipId: clip.id, jobId: exportJob.id, options });
      void processRenderQueue();

      res.json({ clip, candidate, exportJob, project: store.getProject(project.id) ?? project });
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'hook_generate_clip',
        httpStatus: 500,
        route: 'POST /api/projects/:id/hooks/:candidateId/generate-clip',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Update a single clip (trim, title, captions, style, motion, framing, audio, overlays)
  app.patch('/api/projects/:id/clips/:clipId', async (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const idx = project.clips.findIndex((c) => c.id === req.params.clipId);
    if (idx < 0) return res.status(404).json({ error: 'Clip not found.' });

    const existing = project.clips[idx];
    const patch = req.body as Partial<ClipRecord>;

    const nextStart =
      typeof patch.startTime === 'number'
        ? Math.max(0, Math.min((project.metadata?.duration ?? 99999) - 2, patch.startTime))
        : existing.startTime;
    const nextEnd =
      typeof patch.endTime === 'number'
        ? Math.max(nextStart + 2, Math.min(project.metadata?.duration ?? 99999, patch.endTime))
        : existing.endTime;

    const boundsChanged =
      Math.abs(nextStart - existing.startTime) > 0.05 ||
      Math.abs(nextEnd - existing.endTime) > 0.05;

    let nextCustomSegments = patch.customSegments ?? existing.customSegments;
    if (boundsChanged && !Array.isArray(patch.customSegments) && Array.isArray(existing.customSegments)) {
      nextCustomSegments = existing.customSegments
        .filter((s) => s.end > nextStart + 0.02 && s.start < nextEnd - 0.02)
        .map((s) => ({
          ...s,
          start: Number(Math.max(nextStart, s.start).toFixed(3)),
          end: Number(Math.min(nextEnd, Math.max(nextStart + 0.12, s.end)).toFixed(3)),
        }));
    }

    const updated: ClipRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      projectId: existing.projectId,
      startTime: Number(nextStart.toFixed(2)),
      endTime: Number(nextEnd.toFixed(2)),
      duration: Number((nextEnd - nextStart).toFixed(2)),
      customSegments: nextCustomSegments,
      openingDialogue:
        nextCustomSegments && nextCustomSegments.length > 0
          ? nextCustomSegments[0].text
          : existing.openingDialogue,
      endingDialogue:
        nextCustomSegments && nextCustomSegments.length > 0
          ? nextCustomSegments[nextCustomSegments.length - 1].text
          : existing.endingDialogue,
      editingStatus: 'edited',
      updatedAt: new Date().toISOString(),
    };

    if (boundsChanged) {
      try {
        const rawPath = resolveClipRawMp4Path(project, updated);
        if (fs.existsSync(rawPath)) fs.rmSync(rawPath, { force: true });
      } catch {
        // non-fatal cache cleanup
      }
    }

    // Refresh thumbnail if trim start shifted significantly
    if (Math.abs(updated.startTime - existing.startTime) > 1.5 && project.sourcePath) {
      try {
        const thumbPath = path.join(store.getProjectDir(project.id), 'clips', updated.id, 'thumb.jpg');
        await extractThumbnail(project.sourcePath, thumbPath, updated.startTime + Math.min(1.5, updated.duration * 0.2));
        updated.thumbnailUrl = `/media/projects/${project.id}/clips/${updated.id}/thumb.jpg?t=${Date.now()}`;
      } catch {
        // non-fatal
      }
    }

    project.clips[idx] = updated;
    if (Array.isArray(nextCustomSegments) && nextCustomSegments.length > 0) {
      if (updated.isFullVideoCaption || project.clips.length <= 1) {
        project.transcript = nextCustomSegments;
      } else {
        const before = (project.transcript || []).filter((seg) => seg.end <= updated.startTime + 0.05);
        const after = (project.transcript || []).filter((seg) => seg.start >= updated.endTime - 0.05);
        project.transcript = [...before, ...nextCustomSegments, ...after].sort((a, b) => a.start - b.start);
      }
    }
    store.upsertProject(project);
    res.json(updated);
  });

  // Apply caption style to all clips in project
  app.post('/api/projects/:id/clips/:clipId/apply-captions-all', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const sourceClip = project.clips.find((c) => c.id === req.params.clipId);
    if (!sourceClip) return res.status(404).json({ error: 'Clip not found.' });

    const styleToApply = req.body?.captionStyle ?? sourceClip.captionStyle;
    const now = new Date().toISOString();
    project.clips = project.clips.map((c) => ({
      ...c,
      captionStyle: { ...styleToApply },
      editingStatus: 'edited',
      updatedAt: now,
    }));
    store.upsertProject(project);
    res.json({ updatedCount: project.clips.length, project });
  });

  // Apply visual grading & motion graphics to all clips in project
  app.post('/api/projects/:id/clips/:clipId/apply-style-all', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const sourceClip = project.clips.find((c) => c.id === req.params.clipId);
    if (!sourceClip) return res.status(404).json({ error: 'Clip not found.' });

    const grading = req.body?.colorGrading ?? sourceClip.colorGrading;
    const motion = req.body?.motionGraphics ?? sourceClip.motionGraphics;
    const framing = req.body?.framing;
    const now = new Date().toISOString();

    project.clips = project.clips.map((c) => ({
      ...c,
      colorGrading: { ...grading },
      motionGraphics: {
        ...motion,
        hookTitleText: c.motionGraphics.hookTitleText,
        speakerLabel: c.motionGraphics.speakerLabel,
        emphasizedKeywords: c.motionGraphics.emphasizedKeywords,
      },
      framing: framing
        ? { ...c.framing, aspectRatio: framing.aspectRatio, mode: framing.mode }
        : c.framing,
      editingStatus: 'edited',
      updatedAt: now,
    }));
    store.upsertProject(project);
    res.json({ updatedCount: project.clips.length, project });
  });

  // Regenerate a single clip with Gemini
  app.post('/api/projects/:id/clips/:clipId/regenerate', async (req, res) => {
    try {
      const { targetDuration, focusPrompt } = (req.body ?? {}) as {
        targetDuration?: number;
        focusPrompt?: string;
      };
      const updated = await regenerateSingleClip({
        projectId: req.params.id,
        clipId: req.params.clipId,
        targetDuration,
        focusPrompt,
      });
      res.json(updated);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'clip_regenerate',
        httpStatus: 500,
        route: 'POST /api/projects/:id/clips/:clipId/regenerate',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Delete a single clip
  app.delete('/api/projects/:id/clips/:clipId', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    project.clips = project.clips.filter((c) => c.id !== req.params.clipId);
    store.upsertProject(project);
    const clipDir = path.join(store.getProjectDir(project.id), 'clips', req.params.clipId);
    if (fs.existsSync(clipDir)) {
      fs.rmSync(clipDir, { recursive: true, force: true });
    }
    res.json({ deleted: true });
  });

  // Create or activate a Full-Original-Video Captions-Only track on any uploaded project (zero video changes)
  app.post('/api/projects/:id/captions-full-video', async (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (!project.sourcePath || !fs.existsSync(project.sourcePath)) {
      return res.status(400).json({ error: 'Source video file is not available on disk.' });
    }

    const body = (req.body ?? {}) as {
      captionPresetId?: string;
      autoRender?: boolean;
      language?: string;
      aiModel?: string;
    };

    const chosenPresetId =
      typeof body.captionPresetId === 'string' && body.captionPresetId.trim()
        ? body.captionPresetId.trim()
        : project.analysisConfig.captionPresetId || 'loki-emerald-gold';

    if (typeof body.language === 'string' && body.language.trim()) {
      project.analysisConfig.language = body.language.trim();
    }
    if (typeof body.aiModel === 'string' && body.aiModel.trim()) {
      project.analysisConfig.aiModel = body.aiModel.trim().replace(/^(?:models\/)+/i, '').trim();
    }
    project.analysisConfig.captionPresetId = chosenPresetId;

    // If the project has not been transcribed yet, kick off the fast Captions-Only pipeline
    if (project.transcript.length === 0 && project.metadata?.audioCodec !== 'none') {
      project.analysisConfig.mode = 'captions_only';
      project.analysisConfig.aspectRatio = 'original';
      store.upsertProject(project);
      if (!isPipelineRunning(project.id)) {
        void runAnalysisPipeline(project.id);
      }
      return res.json({
        startedPipeline: true,
        project: store.getProject(project.id) ?? project,
      });
    }

    // Transcript already exists — create or update the Full-Original-Video caption track immediately
    const existing = project.clips.find((c) => c.isFullVideoCaption);
    const fullClip = buildFullVideoCaptionClip(project, chosenPresetId, existing?.id);
    if (existing) {
      fullClip.captionStyle = existing.captionStyle;
      fullClip.customSegments = existing.customSegments;
      fullClip.renderStatus = existing.renderStatus;
      fullClip.renderedVideoUrl = existing.renderedVideoUrl;
      fullClip.storageObjectPath = existing.storageObjectPath;
      fullClip.mp4Filename = existing.mp4Filename;
      fullClip.renderedFileSize = existing.renderedFileSize;
      fullClip.renderedDuration = existing.renderedDuration;
      fullClip.renderedResolution = existing.renderedResolution;
      fullClip.renderedAt = existing.renderedAt;
      project.clips = project.clips.map((c) => (c.id === existing.id ? fullClip : c));
    } else {
      project.clips.unshift(fullClip);
    }
    store.upsertProject(project);

    let exportJob: ExportJob | undefined;
    if (body.autoRender) {
      const options: ExportOptions = {
        resolution: 'original',
        codec: 'h264',
        fps: 'original',
        quality: 'master',
        embedCaptions: true,
        includeMusic: false,
      };
      exportJob = {
        id: uuidv4(),
        projectId: project.id,
        clipId: fullClip.id,
        clipTitle: fullClip.title,
        status: 'queued',
        stage: 'queued',
        stageDetail: 'Queued for original-quality captioned MP4 render...',
        progress: 0,
        options,
        createdAt: new Date().toISOString(),
      };
      fullClip.renderStatus = 'queued';
      fullClip.renderStageDetail = 'Queued for original-quality captioned MP4 render...';
      fullClip.renderError = undefined;
      store.upsertProject(project);
      store.upsertExportJob(exportJob);
      renderQueue.push({ projectId: project.id, clipId: fullClip.id, jobId: exportJob.id, options });
      void processRenderQueue();
    }

    res.json({
      startedPipeline: false,
      clip: fullClip,
      exportJob,
      project: store.getProject(project.id) ?? project,
    });
  });

  // Acoustic Voiceover-to-Caption Re-Sync endpoint (snaps segment & word timestamps to exact speech waveform onsets & fixes stretch/drift)
  app.post('/api/projects/:id/resync-audio', async (req, res) => {
    try {
      const clipId = typeof req.body?.clipId === 'string' ? req.body.clipId : undefined;
      const forceElasticCalibration =
        typeof req.body?.forceElasticCalibration === 'boolean'
          ? req.body.forceElasticCalibration
          : true;
      const result = await resyncProjectCaptionsWithAudio(req.params.id, clipId, {
        forceElasticCalibration,
      });
      res.json(result);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'caption_audio_resync',
        httpStatus: 500,
        route: 'POST /api/projects/:id/resync-audio',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // High-Resolution Clip Audio Waveform Peaks & Speech Islands endpoint for Live Audio-Caption Sync Bar
  app.get('/api/projects/:id/clips/:clipId/waveform', async (req, res) => {
    try {
      const barsRaw = typeof req.query.bars === 'string' ? Number(req.query.bars) : 160;
      const bars = Number.isFinite(barsRaw) ? Math.max(48, Math.min(320, Math.round(barsRaw))) : 160;
      const payload = await extractClipAudioWaveform(req.params.id, req.params.clipId, bars);
      res.json(payload);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'clip_audio_waveform',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/waveform',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // High-End Clip Audio Analysis & Dedicated Caption Generation for a specific clip or full video
  app.post('/api/projects/:id/clips/:clipId/analyze-audio-captions', async (req, res) => {
    try {
      const language = typeof req.body?.language === 'string' ? req.body.language : undefined;
      const aiModel = typeof req.body?.aiModel === 'string' ? req.body.aiModel : undefined;
      const result = await analyzeClipAudioAndGenerateCaptions(
        req.params.id,
        req.params.clipId,
        { language, aiModel }
      );
      res.json(result);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'clip_audio_caption_analysis',
        httpStatus: 500,
        route: 'POST /api/projects/:id/clips/:clipId/analyze-audio-captions',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Compact 16kHz speech MP3 stream (< 15MB) for browser Gemini bridge transcription
  app.get('/api/projects/:id/speech-audio', async (req, res) => {
    try {
      const { filePath, mimeType, duration } = await getOrExtractProjectSpeechAudioPath(req.params.id);
      const stat = fs.statSync(filePath);
      res.status(200);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('X-Media-Duration', String(duration));
      res.setHeader('Cache-Control', 'no-store');
      const stream = fs.createReadStream(filePath);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.pipe(res);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'speech_audio_stream',
        httpStatus: 404,
        route: 'GET /api/projects/:id/speech-audio',
        error: err,
      });
      res.status(404).json({ error: safeErr });
    }
  });

  // Sync structured timestamped captions [{ startTime, endTime, text }] from browser Gemini bridge into server FFmpeg acoustic aligner
  app.post('/api/projects/:id/sync-browser-transcript', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        clipId?: string;
        segments?: Array<{
          startTime?: number;
          start?: number;
          endTime?: number;
          end?: number;
          text?: string;
          speaker?: string;
        }>;
        detectedLanguage?: string;
        aiModel?: string;
        errorMessage?: string;
      };
      if (body.errorMessage && typeof body.errorMessage === 'string' && body.errorMessage.trim()) {
        const project = store.getProject(req.params.id);
        if (!project) return res.status(404).json({ error: 'Project not found.' });
        if (body.aiModel) {
          project.analysisConfig.aiModel = body.aiModel.trim().replace(/^(?:models\/)+/i, '').trim();
        }
        project.status = 'failed';
        project.failedStage = 'transcription';
        project.errorMessage = body.errorMessage.trim();
        for (const s of project.pipelineStages) {
          if (s.key === 'transcription') {
            s.status = 'failed';
            s.detail = project.errorMessage;
          }
        }
        project.updatedAt = new Date().toISOString();
        store.upsertProject(project);
        return res.json({
          project,
          clip: project.clips[0],
          alignedSegments: 0,
          wordCount: 0,
          mode: 'ai_transcribed_and_waveform_synced',
        });
      }
      if (body.aiModel) {
        const project = store.getProject(req.params.id);
        if (project) {
          project.analysisConfig.aiModel = body.aiModel.trim().replace(/^(?:models\/)+/i, '').trim();
          store.upsertProject(project);
        }
      }
      const result = await syncBrowserTranscriptIntoProject({
        projectId: req.params.id,
        clipId: body.clipId,
        segments: Array.isArray(body.segments) ? body.segments : [],
        detectedLanguage: body.detectedLanguage,
      });
      res.json(result);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'sync_browser_transcript',
        httpStatus: 500,
        route: 'POST /api/projects/:id/sync-browser-transcript',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Standalone Transcript-to-Animated-Captions Studio Project Creator (.SRT, .VTT, .TXT, .ASS, .JSON -> Animated Captions MP4)
  app.post('/api/projects/from-transcript', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        name?: string;
        content?: string;
        filename?: string;
        language?: string;
        aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
        captionPresetId?: string;
        animation?: ClipRecord['captionStyle']['animation'];
        targetDurationSeconds?: number;
      };
      if (!body.content || typeof body.content !== 'string' || !body.content.trim()) {
        return res.status(400).json({
          error: 'Please upload a transcript file (.SRT, .VTT, .TXT, .ASS, .JSON) or paste transcript text.',
        });
      }
      const result = await createStandaloneTranscriptCaptionProject({
        name: body.name,
        content: body.content,
        filename: body.filename,
        language: body.language,
        aspectRatio: body.aspectRatio,
        captionPresetId: body.captionPresetId,
        animation: body.animation,
        targetDurationSeconds: body.targetDurationSeconds,
      });
      res.json(result);
    } catch (err) {
      const safeErr = logBackendError({
        stage: 'create_transcript_caption_project',
        httpStatus: 400,
        route: 'POST /api/projects/from-transcript',
        error: err,
      });
      res.status(400).json({ error: safeErr });
    }
  });

  // Import Transcript File (.SRT, .VTT, .TXT, .ASS, .JSON) or Pasted Transcript into an existing Clip
  app.post('/api/projects/:id/clips/:clipId/import-transcript', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        content?: string;
        filename?: string;
        syncWithAudio?: boolean;
      };
      if (!body.content || typeof body.content !== 'string' || !body.content.trim()) {
        return res.status(400).json({
          error: 'Transcript content is empty. Upload a valid .SRT, .VTT, .TXT, .ASS, or .JSON file.',
        });
      }
      const result = await importTranscriptIntoProjectClip({
        projectId: req.params.id,
        clipId: req.params.clipId,
        content: body.content,
        filename: body.filename,
        syncWithAudio: body.syncWithAudio,
      });
      res.json(result);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: req.params.id,
        stage: 'import_clip_transcript',
        httpStatus: 400,
        route: 'POST /api/projects/:id/clips/:clipId/import-transcript',
        error: err,
      });
      res.status(400).json({ error: safeErr });
    }
  });

  // Download Animated Captions-Only Chroma Green Screen MP4 (for Premiere Pro, CapCut, After Effects, DaVinci Resolve, Filmora)
  app.get('/api/projects/:id/clips/:clipId/download-chroma-captions', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      // Auto-analyze clip audio & generate voiceover-synced captions if no caption segments exist yet
      if (getClipSegments(project, clip).length === 0 && project.sourcePath && fs.existsSync(project.sourcePath)) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[ChromaCaptions] Auto audio analysis fallback skipped.');
        }
      }

      const rawColor = typeof req.query.color === 'string' ? req.query.color : '#00FF00';
      const includeAudio = req.query.includeAudio !== 'false';
      const rawRes = typeof req.query.resolution === 'string' ? req.query.resolution : undefined;
      const resolution =
        rawRes === '720p' || rawRes === '1080p' || rawRes === '4k' || rawRes === 'original'
          ? rawRes
          : undefined;

      const { filePath, fileSize, chromaHex } = await renderChromaCaptionsMp4({
        project,
        clip,
        chromaColor: rawColor,
        includeAudio,
        resolution,
      });

      const baseName =
        clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 50) || 'captions';
      const colorTag =
        chromaHex === '#00FF00' || chromaHex === '#00B140'
          ? 'chroma_green'
          : chromaHex === '#0047AB'
            ? 'chroma_blue'
            : 'chroma_matte';
      const downloadFilename = `${baseName}_${colorTag}_captions.mp4`;

      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
      res.setHeader('Content-Length', String(fileSize));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');

      const stream = fs.createReadStream(filePath);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on('error', (err) => {
        logBackendError({
          projectId: project!.id,
          stage: 'chroma_captions_download',
          httpStatus: 500,
          route: 'GET /api/projects/:id/clips/:clipId/download-chroma-captions',
          error: err,
        });
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream Chroma Green Screen captions MP4.' });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'chroma_captions_render',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/download-chroma-captions',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download SRT subtitles for a clip
  app.get('/api/projects/:id/clips/:clipId/subtitles.srt', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      if (getClipSegments(project, clip).length === 0 && project.sourcePath && fs.existsSync(project.sourcePath)) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[SRTDownload] Auto audio analysis fallback skipped.');
        }
      }
      const srt = generateSrtSubtitles(project, clip);
      if (!srt.trim()) {
        return res.status(400).json({
          error: 'No captions generated for this clip yet. Click "Analyze Clip Audio & Generate Captions" first.',
        });
      }
      const safeName = clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'captions';
      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.srt"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(srt);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'srt_download',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/subtitles.srt',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download WebVTT subtitles for a clip
  app.get('/api/projects/:id/clips/:clipId/subtitles.vtt', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      if (getClipSegments(project, clip).length === 0 && project.sourcePath && fs.existsSync(project.sourcePath)) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[VTTDownload] Auto audio analysis fallback skipped.');
        }
      }
      const vtt = generateVttSubtitles(project, clip);
      if (vtt.trim() === 'WEBVTT') {
        return res.status(400).json({
          error: 'No captions generated for this clip yet. Click "Analyze Clip Audio & Generate Captions" first.',
        });
      }
      const safeName = clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'captions';
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.vtt"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(vtt);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'vtt_download',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/subtitles.vtt',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download Styled High-End ASS subtitles for a clip
  app.get('/api/projects/:id/clips/:clipId/subtitles.ass', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      if (getClipSegments(project, clip).length === 0 && project.sourcePath && fs.existsSync(project.sourcePath)) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[ASSDownload] Auto audio analysis fallback skipped.');
        }
      }
      if (getClipSegments(project, clip).length === 0) {
        return res.status(400).json({
          error: 'No captions generated for this clip yet. Click "Analyze Clip Audio & Generate Captions" first.',
        });
      }
      const outW = project.metadata?.width || 1920;
      const outH = project.metadata?.height || 1080;
      await ensureCaptionFontCached(clip.captionStyle.fontFamily);
      const ass = generateAssSubtitles(project, clip, outW, outH);
      const safeName = clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'captions';
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.ass"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(ass);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'ass_download',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/subtitles.ass',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download plain or timestamped transcript (.txt)
  app.get('/api/projects/:id/clips/:clipId/subtitles.txt', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      if (getClipSegments(project, clip).length === 0) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[TXTDownload] Auto audio analysis fallback skipped.');
        }
      }
      if (getClipSegments(project, clip).length === 0) {
        return res.status(400).json({
          error: 'No captions generated for this clip yet. Click "Analyze Clip Audio & Generate Captions" first.',
        });
      }
      const includeTimestamps = req.query.timestamps !== 'false' && req.query.timestamps !== '0';
      const txt = generateTxtTranscript(project, clip, includeTimestamps);
      const safeName = clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'transcript';
      const suffix = includeTimestamps ? '_timestamps' : '_plain';
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}${suffix}.txt"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(txt);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'txt_download',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/subtitles.txt',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download structured timestamp caption data (.json)
  app.get('/api/projects/:id/clips/:clipId/subtitles.json', async (req, res) => {
    let project = store.getProject(req.params.id);
    let clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      if (getClipSegments(project, clip).length === 0) {
        try {
          const analyzed = await analyzeClipAudioAndGenerateCaptions(project.id, clip.id);
          project = analyzed.project;
          clip = analyzed.clip;
        } catch {
          console.log('[JSONDownload] Auto audio analysis fallback skipped.');
        }
      }
      if (getClipSegments(project, clip).length === 0) {
        return res.status(400).json({
          error: 'No captions generated for this clip yet. Click "Analyze Clip Audio & Generate Captions" first.',
        });
      }
      const jsonText = generateJsonTranscript(project, clip);
      const safeName = clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'captions';
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.json"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.send(jsonText);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'json_download',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/subtitles.json',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Download 0%-re-encode bit-exact MP4 with embedded selectable mov_text captions
  app.get('/api/projects/:id/clips/:clipId/download-softsub', async (req, res) => {
    const project = store.getProject(req.params.id);
    const clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      const { filePath, fileSize } = await renderSoftSubtitledMp4({ project, clip });
      const baseName =
        clip.title.replace(/[^a-zA-Z0-9-_]/g, '_').replace(/_+/g, '_').slice(0, 56) || 'video';
      const downloadFilename = `${baseName}_softsub_original.mp4`;

      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
      res.setHeader('Content-Length', String(fileSize));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');

      const stream = fs.createReadStream(filePath);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on('error', (err) => {
        logBackendError({
          projectId: project.id,
          stage: 'softsub_download',
          httpStatus: 500,
          route: 'GET /api/projects/:id/clips/:clipId/download-softsub',
          error: err,
        });
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream soft-subtitled MP4.' });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'softsub_mux',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/download-softsub',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Generate fresh signed download URL after verifying persistent MP4 exists and is non-empty
  app.get('/api/projects/:id/clips/:clipId/download-url', (req, res) => {
    const project = store.getProject(req.params.id);
    const clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) {
      return res.status(404).json({ ready: false, error: 'Clip not found.' });
    }
    if (clip.renderStatus === 'failed') {
      return res.status(409).json({
        ready: false,
        renderStatus: 'failed',
        error: clip.renderError || 'MP4 rendering failed for this clip. Please re-render.',
      });
    }
    if (
      clip.renderStatus === 'queued' ||
      clip.renderStatus === 'rendering' ||
      clip.renderStatus === 'validating' ||
      clip.renderStatus === 'saving'
    ) {
      return res.status(409).json({
        ready: false,
        renderStatus: clip.renderStatus,
        error: clip.renderStageDetail || 'Clip MP4 is still being rendered and validated. Please wait a moment.',
      });
    }

    const fullPath = resolveClipMp4Path(project, clip);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(409).json({
        ready: false,
        renderStatus: 'not_rendered',
        error: 'Verified MP4 file is not rendered yet. Render the clip first.',
      });
    }
    const stat = fs.statSync(fullPath);
    if (stat.size <= 0) {
      return res.status(409).json({
        ready: false,
        renderStatus: 'failed',
        error: 'Rendered MP4 file is empty or corrupted. Please re-render.',
      });
    }

    const filename = buildClipDownloadFilename(clip);
    const storedName = path.basename(fullPath);
    const exp = Math.floor(Date.now() / 1000) + 600; // 10-minute fresh signed URL
    const token = signDownloadToken(project.id, clip.id, storedName, exp);

    res.json({
      ready: true,
      downloadUrl: `/api/projects/${project.id}/clips/${clip.id}/download?token=${token}&exp=${exp}`,
      filename,
      fileSize: stat.size,
      duration: clip.renderedDuration ?? clip.duration,
      resolution: clip.renderedResolution ?? (clip.lastExportConfig?.resolution || '1080p'),
      mimeType: 'video/mp4',
      expiresAt: new Date(exp * 1000).toISOString(),
    });
  });

  // Direct verified MP4 download stream with strict video/mp4 Content-Type & Content-Disposition headers
  app.get('/api/projects/:id/clips/:clipId/download', (req, res) => {
    const project = store.getProject(req.params.id);
    const clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) {
      return res.status(404).json({ error: 'Clip not found.' });
    }
    const fullPath = resolveClipMp4Path(project, clip);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Rendered MP4 file is not available on disk. Please render the clip first.' });
    }
    const stat = fs.statSync(fullPath);
    if (stat.size <= 0) {
      return res.status(404).json({ error: 'Rendered MP4 file is empty. Please re-render.' });
    }

    // Verify signed URL token when provided
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const exp = typeof req.query.exp === 'string' ? Number(req.query.exp) : NaN;
    if (token) {
      const storedName = path.basename(fullPath);
      if (!verifyDownloadToken(project.id, clip.id, storedName, token, exp)) {
        return res.status(403).json({ error: 'Download link expired or invalid. Click Download MP4 to generate a fresh link.' });
      }
    }

    const downloadFilename = buildClipDownloadFilename(clip);
    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    const readStream = fs.createReadStream(fullPath);
    res.on('close', () => {
      if (!readStream.destroyed) readStream.destroy();
    });
    readStream.on('error', (err) => {
      logBackendError({
        projectId: project.id,
        stage: 'mp4_download_stream',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/download',
        error: err,
      });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream MP4 file.' });
      } else {
        res.end();
      }
    });
    readStream.pipe(res);
  });

  // Download Raw Trimmed MP4 clip (without burned-in captions or overlays)
  app.get('/api/projects/:id/clips/:clipId/download-raw', async (req, res) => {
    const project = store.getProject(req.params.id);
    const clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    try {
      const { filePath, fileSize } = await renderRawTrimmedClipMp4({ project, clip });
      const downloadFilename = buildRawClipDownloadFilename(clip);
      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
      res.setHeader('Content-Length', String(fileSize));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');

      const readStream = fs.createReadStream(filePath);
      res.on('close', () => {
        if (!readStream.destroyed) readStream.destroy();
      });
      readStream.on('error', (err) => {
        logBackendError({
          projectId: project.id,
          stage: 'raw_clip_download_stream',
          httpStatus: 500,
          route: 'GET /api/projects/:id/clips/:clipId/download-raw',
          error: err,
        });
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream raw trimmed MP4 file.' });
        } else {
          res.end();
        }
      });
      readStream.pipe(res);
    } catch (err) {
      const safeErr = logBackendError({
        projectId: project.id,
        stage: 'raw_clip_render',
        httpStatus: 500,
        route: 'GET /api/projects/:id/clips/:clipId/download-raw',
        error: err,
      });
      res.status(500).json({ error: safeErr });
    }
  });

  // Queue real FFmpeg render for a single clip
  app.post('/api/projects/:id/clips/:clipId/export', (req, res) => {
    const project = store.getProject(req.params.id);
    const clip = project?.clips.find((c) => c.id === req.params.clipId);
    if (!project || !clip) return res.status(404).json({ error: 'Clip not found.' });

    const settings = store.getSettings();
    const body = (req.body ?? {}) as Partial<ExportOptions>;
    const preserveOrig = Boolean(clip.preserveOriginalVideo || clip.isFullVideoCaption);
    const options: ExportOptions = {
      resolution: body.resolution ?? (preserveOrig ? 'original' : settings.defaultExportResolution),
      codec: body.codec ?? settings.defaultExportCodec,
      fps: body.fps ?? (preserveOrig ? 'original' : settings.defaultExportFps),
      quality: body.quality ?? (preserveOrig ? 'master' : 'excellent'),
      embedCaptions: body.embedCaptions ?? true,
      includeMusic: body.includeMusic ?? (preserveOrig ? false : true),
    };

    const job: ExportJob = {
      id: uuidv4(),
      projectId: project.id,
      clipId: clip.id,
      clipTitle: clip.title,
      status: 'queued',
      stage: 'queued',
      stageDetail: 'Queued for MP4 rendering & FFprobe validation...',
      progress: 0,
      options,
      createdAt: new Date().toISOString(),
    };
    clip.renderStatus = 'queued';
    clip.renderStageDetail = 'Queued for MP4 render...';
    clip.renderError = undefined;
    store.upsertProject(project);
    store.upsertExportJob(job);

    renderQueue.push({ projectId: project.id, clipId: clip.id, jobId: job.id, options });
    void processRenderQueue();

    res.json(job);
  });

  // Queue real FFmpeg batch export for selected or all clips
  app.post('/api/projects/:id/export-batch', (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const settings = store.getSettings();
    const { clipIds, options: rawOptions } = (req.body ?? {}) as {
      clipIds?: string[];
      options?: Partial<ExportOptions>;
    };

    const options: ExportOptions = {
      resolution: rawOptions?.resolution ?? settings.defaultExportResolution,
      codec: rawOptions?.codec ?? settings.defaultExportCodec,
      fps: rawOptions?.fps ?? settings.defaultExportFps,
      quality: rawOptions?.quality ?? 'excellent',
      embedCaptions: rawOptions?.embedCaptions ?? true,
      includeMusic: rawOptions?.includeMusic ?? true,
    };

    const targets =
      Array.isArray(clipIds) && clipIds.length > 0
        ? project.clips.filter((c) => clipIds.includes(c.id))
        : project.clips;

    if (targets.length === 0) {
      return res.status(400).json({ error: 'No clips selected for export.' });
    }

    const jobs: ExportJob[] = targets.map((clip) => {
      const job: ExportJob = {
        id: uuidv4(),
        projectId: project.id,
        clipId: clip.id,
        clipTitle: clip.title,
        status: 'queued',
        stage: 'queued',
        stageDetail: 'Queued for MP4 rendering & FFprobe validation...',
        progress: 0,
        options,
        createdAt: new Date().toISOString(),
      };
      clip.renderStatus = 'queued';
      clip.renderStageDetail = 'Queued for MP4 render...';
      clip.renderError = undefined;
      store.upsertExportJob(job);
      renderQueue.push({ projectId: project.id, clipId: clip.id, jobId: job.id, options });
      return job;
    });
    store.upsertProject(project);

    void processRenderQueue();
    res.json({ jobs });
  });

  // Export jobs polling
  app.get('/api/exports', (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    res.json(store.getExportJobs(projectId));
  });

  app.get('/api/exports/:jobId', (req, res) => {
    const job = store.getExportJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Export job not found.' });
    res.json(job);
  });

  // Download all project clips (captioned or raw) or captions-only files as a real ZIP bundle
  app.get('/api/projects/:id/download-zip', async (req, res) => {
    const project = store.getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'captioned';
    const mode: 'captioned' | 'raw' | 'captions_only' =
      rawMode === 'raw' || rawMode === 'captions_only' ? rawMode : 'captioned';

    if (mode === 'captioned') {
      const verifiedCount = project.clips.filter((c) => {
        const p = resolveClipMp4Path(project, c);
        return Boolean(p && fs.existsSync(p) && fs.statSync(p).size > 0);
      }).length;
      if (verifiedCount === 0) {
        return res.status(409).json({
          error: 'No verified captioned MP4 clips are ready yet. Render clips first or export Raw/Captions ZIP.',
        });
      }
    } else if (mode === 'captions_only') {
      const hasCaptions = project.clips.some((c) => generateSrtSubtitles(project, c).trim().length > 0);
      if (!hasCaptions) {
        return res.status(409).json({ error: 'No captions generated for any clip yet.' });
      }
    } else if (project.clips.length === 0) {
      return res.status(409).json({ error: 'No clips available to bundle.' });
    }

    const safeProjName =
      project.name.replace(/[^a-zA-Z0-9-_ ]/g, '').trim().replace(/\s+/g, '_') || 'clipgenius_export';
    const suffix =
      mode === 'captions_only' ? 'captions_only' : mode === 'raw' ? 'raw_clips' : 'clips';
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeProjName}_${suffix}.zip"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    try {
      await streamProjectClipsZip(project, res, mode);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'ZIP creation failed.' });
      }
    }
  });

  // Ensure unmatched /api routes return JSON 404 instead of SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Always return JSON on Express body-parser / middleware errors under /api
  app.use('/api', (err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status =
      typeof err === 'object' && err && 'status' in err && typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const safeErr = logBackendError({
      stage: 'api_middleware',
      httpStatus: status,
      route: `${req.method} ${req.originalUrl}`,
      error: err,
    });
    if (!res.headersSent) {
      res.status(status).json({ error: sanitizeErrorMessage(safeErr) });
    }
  });

  // Prevent browsers/proxies from caching stale HTML entry pages pointing to outdated Vite dep hashes
  app.use((req, res, next) => {
    const accept = req.headers.accept || '';
    if (req.method === 'GET' && (req.path === '/' || req.path.endsWith('.html') || accept.includes('text/html'))) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  // Bind and listen on PORT immediately so health checks and dev server readiness probes succeed in <200ms,
  // while Vite middleware initializes in the background.
  let viteMiddleware: express.RequestHandler | null = null;
  let viteInitPromise: Promise<void> | null = null;

  if (process.env.NODE_ENV !== 'production') {
    viteInitPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          allowedHosts: true,
          hmr: false,
          watch: null,
        },
        appType: 'spa',
      });
      viteMiddleware = vite.middlewares;
    })().catch((err) => {
      console.error('[SkaDoosh Server] Vite middleware init error:', err);
    });

    app.use(async (req, res, next) => {
      if (!viteMiddleware && viteInitPromise) {
        await viteInitPromise;
      }
      if (viteMiddleware) {
        return viteMiddleware(req, res, next);
      }
      next();
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const portFlagIdx = process.argv.indexOf('--port');
  const cliPort =
    portFlagIdx >= 0 && process.argv[portFlagIdx + 1]
      ? Number(process.argv[portFlagIdx + 1])
      : undefined;
  const PORT = Number(cliPort || process.env.PORT || 3000);
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`SkaDoosh server running at http://0.0.0.0:${PORT}`);
  });
  // Keep Node's keep-alive timeout above Nginx/Cloud Run proxy timeouts to prevent 502 -> warmup HTML 200 races
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 70_000;
  httpServer.requestTimeout = 0;
}

process.on('uncaughtException', (err) => {
  console.error('[ClipGenius Server] Caught uncaughtException (keeping server alive):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[ClipGenius Server] Caught unhandledRejection (keeping server alive):', reason);
});

createServer().catch((err) => {
  console.error('Fatal error starting ClipGenius AI server:', err);
  process.exit(1);
});
