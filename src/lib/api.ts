import type {
  AnalysisConfig,
  AppSettings,
  ClipRecord,
  ExportJob,
  ExportOptions,
  HookCandidate,
  MusicTrack,
  ProjectRecord,
  SystemCapabilities,
} from '../../shared/types.ts';
import {
  getBrowserProjectClip,
  getLocalVideoBlob,
  handleBrowserFallbackRequest,
  isStaticBrowserMode,
  registerLocalVideoFile,
  renderClipVideoInBrowser,
  storeBrowserUploadChunk,
  transcribeMediaBlobWithBrowserGemini,
} from './browserFallback.ts';
import {
  formatAssCanonical,
  formatJsonCanonical,
  formatSrtCanonical,
  formatTxtCanonical,
  formatVttCanonical,
} from '../../shared/captionSync.ts';
import { buildZipBlob, type ZipEntryInput } from './zipBuilder.ts';
import {
  getPersistedAiModel,
  isAudioFilenameOrMime,
  normalizeGeminiModelId,
  resolveMediaMimeType,
} from '../../shared/presets.ts';

export { isStaticBrowserMode };

class ApiResponseError extends Error {
  status: number;
  code: 'warmup' | 'auth' | 'missing_chunk' | 'not_found' | 'validation' | 'server';
  missingChunk?: number;

  constructor(
    message: string,
    opts: {
      status: number;
      code: ApiResponseError['code'];
      missingChunk?: number;
    }
  ) {
    super(message);
    this.name = 'ApiResponseError';
    this.status = opts.status;
    this.code = opts.code;
    this.missingChunk = opts.missingChunk;
  }
}

function classifyResponseError(
  status: number,
  text: string,
  fallback: string,
  responseUrl?: string
): ApiResponseError {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: unknown;
        message?: unknown;
        missingChunk?: unknown;
      };
      const msg =
        typeof parsed?.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : typeof parsed?.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : fallback || `Request failed (${status})`;

      if (typeof parsed?.missingChunk === 'number') {
        return new ApiResponseError(msg, {
          status,
          code: 'missing_chunk',
          missingChunk: parsed.missingChunk,
        });
      }
      if (status === 404) {
        return new ApiResponseError(msg, { status, code: 'not_found' });
      }
      if (status === 400) {
        return new ApiResponseError(msg, { status, code: 'validation' });
      }
      return new ApiResponseError(msg, { status, code: 'server' });
    } catch {
      const isHtml = trimmed.startsWith('<!') || lower.includes('<html');
      if (isHtml) {
        if (
          lower.includes('cookie check') ||
          lower.includes('applet-auth-bridge') ||
          lower.includes('403 forbidden') ||
          (responseUrl && responseUrl.includes('__cookie_check')) ||
          status === 403
        ) {
          return new ApiResponseError(
            'Session cookie verification expired. Please refresh this tab once and retry the upload.',
            { status, code: 'auth' }
          );
        }
        if (
          lower.includes('starting server') ||
          lower.includes('warming up') ||
          status === 502 ||
          status === 503 ||
          status === 504 ||
          status === 200
        ) {
          return new ApiResponseError(
            'Backend server is waking up or restarting — retrying automatically...',
            { status, code: 'warmup' }
          );
        }
        if (status === 413) {
          return new ApiResponseError('Upload chunk exceeded proxy size limit (413).', {
            status,
            code: 'server',
          });
        }
        return new ApiResponseError(
          `Server temporarily returned an HTML page (${status}) instead of JSON.`,
          { status, code: 'warmup' }
        );
      }
      return new ApiResponseError(trimmed.slice(0, 240), {
        status,
        code: status === 404 ? 'not_found' : status === 400 ? 'validation' : 'server',
      });
    }
  }

  return new ApiResponseError(fallback || `Request failed (${status})`, {
    status,
    code: status === 404 ? 'not_found' : status === 400 ? 'validation' : 'server',
  });
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  if (isStaticBrowserMode()) {
    return handleBrowserFallbackRequest<T>(url, init);
  }

  const method = (init?.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 4 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, {
      credentials: 'include',
      ...init,
    });
    const text = await res.text();
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const isVercelStaticHost = Boolean(res.headers.get('x-vercel-id'));
    const isOwnSpaIndexHtml =
      text.includes('id="cg-boot-shell"') || text.includes('SkaDoosh — AI Video Clipping');

    // If deployed as a static SPA on Vercel (rewrites /(.*) -> /index.html or 404/405 for non-GET),
    // switch immediately to the in-browser studio engine without error toasts or retry delays.
    if (isOwnSpaIndexHtml || (isVercelStaticHost && (res.status === 404 || res.status === 405))) {
      return handleBrowserFallbackRequest<T>(url, init);
    }

    if (!res.ok) {
      const apiErr = classifyResponseError(res.status, text, `Request failed (${res.status})`, res.url);
      if (apiErr.code === 'warmup' && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1200 * attempt));
        continue;
      }
      console.log(`[API Request Notice] ${method} ${url} -> HTTP ${res.status}`);
      throw apiErr;
    }

    if (!text) {
      if (method === 'GET' && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      if (method === 'GET') {
        throw new ApiResponseError('Server returned an empty response while waking up. Retrying shortly.', {
          status: res.status,
          code: 'warmup',
        });
      }
      return null as T;
    }

    // Detect Nginx 200 warmup.html / __cookie_check.html / SPA HTML masquerading as 200 OK
    const looksHtml =
      contentType.includes('text/html') ||
      text.trimStart().startsWith('<!') ||
      text.trimStart().toLowerCase().startsWith('<html');

    if (looksHtml) {
      if (isVercelStaticHost) {
        return handleBrowserFallbackRequest<T>(url, init);
      }
      const apiErr = classifyResponseError(res.status, text, 'Unexpected HTML response.', res.url);
      if (apiErr.code === 'warmup' && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1200 * attempt));
        continue;
      }
      throw apiErr;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw classifyResponseError(res.status, text, 'Invalid JSON response from server.', res.url);
    }
  }

  throw new Error('Server is temporarily unavailable. Please try again.');
}

const inFlightBrowserTranscriptSyncs = new Map<
  string,
  Promise<{
    project: ProjectRecord;
    clip: ClipRecord;
    alignedSegments: number;
    wordCount: number;
    mode: 'ai_transcribed_and_waveform_synced';
  } | null>
>();
const attemptedBrowserTranscriptProjects = new Set<string>();

async function syncProjectTranscriptViaBrowserBridge(
  project: ProjectRecord,
  options?: { clipId?: string; language?: string; aiModel?: string; force?: boolean }
): Promise<{
  project: ProjectRecord;
  clip: ClipRecord;
  alignedSegments: number;
  wordCount: number;
  mode: 'ai_transcribed_and_waveform_synced';
} | null> {
  if (isStaticBrowserMode()) {
    return null;
  }
  if (!options?.force && project.transcript && project.transcript.length > 0) {
    return null;
  }
  if (project.metadata?.audioCodec === 'none') {
    return null;
  }
  const activeModel = normalizeGeminiModelId(
    options?.aiModel || project.analysisConfig?.aiModel || getPersistedAiModel()
  );
  const attemptKey = `${project.id}:${activeModel}`;
  if (!options?.force && attemptedBrowserTranscriptProjects.has(attemptKey)) {
    return null;
  }
  const existing = inFlightBrowserTranscriptSyncs.get(project.id);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    attemptedBrowserTranscriptProjects.add(attemptKey);
    try {
      let mediaBlob: Blob | undefined;
      let mimeType = 'audio/mp3';
      let duration = Math.max(1, project.metadata?.duration || 30);

      try {
        const res = await fetch(`/api/projects/${project.id}/speech-audio`, {
          credentials: 'include',
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !ct.includes('text/html') && !ct.includes('application/json')) {
          mediaBlob = await res.blob();
          mimeType = ct || 'audio/mp3';
          const durHeader = Number(res.headers.get('x-media-duration'));
          if (Number.isFinite(durHeader) && durHeader > 0) {
            duration = durHeader;
          }
        }
      } catch {
        // Fall back to local file blob if speech-audio endpoint is unavailable
      }

      if (!mediaBlob || mediaBlob.size === 0) {
        const localBlob = getLocalVideoBlob(project.id);
        if (localBlob && localBlob.size > 0) {
          mediaBlob = localBlob;
          mimeType = localBlob.type || project.mimeType || 'audio/mp3';
        }
      }

      if (!mediaBlob || mediaBlob.size === 0) {
        return null;
      }

      const language = options?.language || project.analysisConfig?.language || 'auto';
      const parsedItems = await transcribeMediaBlobWithBrowserGemini({
        blob: mediaBlob,
        filename:
          mimeType.startsWith('audio/mp3') || mimeType.startsWith('audio/mpeg')
            ? 'speech.mp3'
            : project.originalFilename,
        mimeType,
        duration,
        language,
        aiModel: activeModel,
      });

      if (parsedItems.length === 0) {
        return null;
      }

      const synced = await requestJson<{
        project: ProjectRecord;
        clip: ClipRecord;
        alignedSegments: number;
        wordCount: number;
        mode: 'ai_transcribed_and_waveform_synced';
      }>(`/api/projects/${project.id}/sync-browser-transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clipId: options?.clipId,
          segments: parsedItems,
          detectedLanguage: language,
          aiModel: activeModel,
        }),
      });
      return synced;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (
        errMsg.includes('NOT_FOUND') ||
        errMsg.includes('404') ||
        errMsg.startsWith('AI Model "')
      ) {
        try {
          const failedSync = await requestJson<{
            project: ProjectRecord;
            clip: ClipRecord;
            alignedSegments: number;
            wordCount: number;
            mode: 'ai_transcribed_and_waveform_synced';
          }>(`/api/projects/${project.id}/sync-browser-transcript`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              clipId: options?.clipId,
              aiModel: activeModel,
              errorMessage: errMsg,
            }),
          });
          if (options?.force) {
            throw new Error(errMsg);
          }
          return failedSync;
        } catch (nestedErr) {
          if (options?.force) {
            throw nestedErr instanceof Error ? nestedErr : new Error(errMsg);
          }
        }
      }
      if (options?.force && err instanceof Error) {
        throw err;
      }
      return null;
    } finally {
      inFlightBrowserTranscriptSyncs.delete(project.id);
    }
  })();

  inFlightBrowserTranscriptSyncs.set(project.id, task);
  return task;
}

export const api = {
  getCapabilities: () =>
    requestJson<{
      capabilities: SystemCapabilities;
      storage: { totalBytes: number; projectCount: number; clipCount: number };
    }>('/api/system/capabilities'),

  getSettings: () => requestJson<AppSettings>('/api/settings'),

  updateSettings: (patch: Partial<AppSettings>) =>
    requestJson<AppSettings>('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  getMusicTracks: () => requestJson<MusicTrack[]>('/api/music'),

  getProjects: async () => {
    const projects = await requestJson<ProjectRecord[]>('/api/projects');
    const currentModel = getPersistedAiModel();
    const pendingProj = projects.find(
      (p) =>
        p.status === 'ready' &&
        (!p.transcript || p.transcript.length === 0) &&
        p.metadata?.audioCodec !== 'none' &&
        !attemptedBrowserTranscriptProjects.has(`${p.id}:${normalizeGeminiModelId(p.analysisConfig?.aiModel || currentModel)}`)
    );
    if (pendingProj) {
      const synced = await syncProjectTranscriptViaBrowserBridge(pendingProj);
      if (synced?.project) {
        return projects.map((p) => (p.id === synced.project.id ? synced.project : p));
      }
    }
    return projects;
  },

  getProject: async (id: string) => {
    const proj = await requestJson<ProjectRecord & { isRunning?: boolean }>(`/api/projects/${id}`);
    if (
      proj &&
      !proj.isRunning &&
      proj.status === 'ready' &&
      (!proj.transcript || proj.transcript.length === 0) &&
      proj.metadata?.audioCodec !== 'none'
    ) {
      const synced = await syncProjectTranscriptViaBrowserBridge(proj);
      if (synced?.project) {
        return { ...synced.project, isRunning: false };
      }
    }
    return proj;
  },

  deleteProject: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  createSampleProject: (analysisConfig?: Partial<AnalysisConfig>) =>
    requestJson<ProjectRecord>('/api/projects/sample', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        analysisConfig: {
          ...analysisConfig,
          aiModel: normalizeGeminiModelId(analysisConfig?.aiModel || getPersistedAiModel()),
        },
      }),
    }),

  startAnalysis: (
    projectId: string,
    analysisConfig?: Partial<AnalysisConfig>,
    restartHighlightsOnly = false
  ) => {
    const selectedModel = normalizeGeminiModelId(analysisConfig?.aiModel || getPersistedAiModel());
    attemptedBrowserTranscriptProjects.delete(`${projectId}:${selectedModel}`);
    return requestJson<{ started: boolean; project: ProjectRecord }>(`/api/projects/${projectId}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        analysisConfig: {
          ...analysisConfig,
          aiModel: selectedModel,
        },
        restartHighlightsOnly,
      }),
    });
  },

  updateClip: (projectId: string, clipId: string, patch: Partial<ClipRecord>) =>
    requestJson<ClipRecord>(`/api/projects/${projectId}/clips/${clipId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  ensureBrowserPreview: (projectId: string, force = true) =>
    requestJson<{
      sourceUrl?: string;
      browserProxyStatus: 'ready' | 'transcoding' | 'failed';
      project: ProjectRecord;
    }>(`/api/projects/${projectId}/ensure-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    }),

  createFullVideoCaptions: (
    projectId: string,
    payload?: { captionPresetId?: string; autoRender?: boolean; language?: string; aiModel?: string }
  ) =>
    requestJson<{
      startedPipeline: boolean;
      clip?: ClipRecord;
      exportJob?: ExportJob;
      project: ProjectRecord;
    }>(`/api/projects/${projectId}/captions-full-video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(payload ?? {}),
        aiModel: normalizeGeminiModelId(payload?.aiModel || getPersistedAiModel()),
      }),
    }),

  resyncAudioCaptions: (
    projectId: string,
    clipId?: string,
    forceElasticCalibration = true
  ) =>
    requestJson<{ project: ProjectRecord; alignedSegments: number }>(
      `/api/projects/${projectId}/resync-audio`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clipId, forceElasticCalibration }),
      }
    ),

  getClipWaveform: (projectId: string, clipId: string, bars = 160) =>
    requestJson<{
      clipId: string;
      clipStart: number;
      clipEnd: number;
      duration: number;
      peaks: number[];
      speechIslands: Array<{ start: number; end: number }>;
    }>(`/api/projects/${projectId}/clips/${clipId}/waveform?bars=${bars}`),

  analyzeClipAudioCaptions: async (
    projectId: string,
    clipId: string,
    language?: string,
    aiModel?: string
  ) => {
    const selectedModel = normalizeGeminiModelId(aiModel || getPersistedAiModel());
    const res = await requestJson<{
      project: ProjectRecord;
      clip: ClipRecord;
      alignedSegments: number;
      wordCount: number;
      mode: 'ai_transcribed_and_waveform_synced' | 'waveform_synced';
    }>(`/api/projects/${projectId}/clips/${clipId}/analyze-audio-captions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language, aiModel: selectedModel }),
    });
    if (res.alignedSegments === 0) {
      const synced = await syncProjectTranscriptViaBrowserBridge(res.project, {
        clipId,
        language,
        aiModel: selectedModel,
        force: true,
      });
      if (synced) {
        return synced;
      }
    }
    return res;
  },

  createProjectFromTranscript: (payload: {
    name?: string;
    content: string;
    filename?: string;
    language?: string;
    aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
    captionPresetId?: string;
    animation?: ClipRecord['captionStyle']['animation'];
    targetDurationSeconds?: number;
  }) =>
    requestJson<{ project: ProjectRecord; clip: ClipRecord }>('/api/projects/from-transcript', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  importClipTranscript: (
    projectId: string,
    clipId: string,
    payload: { content: string; filename?: string; syncWithAudio?: boolean }
  ) =>
    requestJson<{
      project: ProjectRecord;
      clip: ClipRecord;
      segmentsCount: number;
      wordCount: number;
    }>(`/api/projects/${projectId}/clips/${clipId}/import-transcript`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  applyCaptionsToAll: (projectId: string, clipId: string, captionStyle: ClipRecord['captionStyle']) =>
    requestJson<{ updatedCount: number; project: ProjectRecord }>(
      `/api/projects/${projectId}/clips/${clipId}/apply-captions-all`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captionStyle }),
      }
    ),

  applyStyleToAll: (
    projectId: string,
    clipId: string,
    payload: {
      colorGrading: ClipRecord['colorGrading'];
      motionGraphics: ClipRecord['motionGraphics'];
      framing?: ClipRecord['framing'];
    }
  ) =>
    requestJson<{ updatedCount: number; project: ProjectRecord }>(
      `/api/projects/${projectId}/clips/${clipId}/apply-style-all`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    ),

  regenerateClip: (
    projectId: string,
    clipId: string,
    payload?: { targetDuration?: number; focusPrompt?: string }
  ) =>
    requestJson<ClipRecord>(`/api/projects/${projectId}/clips/${clipId}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    }),

  deleteClip: (projectId: string, clipId: string) =>
    requestJson<{ deleted: boolean }>(`/api/projects/${projectId}/clips/${clipId}`, {
      method: 'DELETE',
    }),

  exportClip: (projectId: string, clipId: string, options: Partial<ExportOptions>) =>
    requestJson<ExportJob>(`/api/projects/${projectId}/clips/${clipId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    }),

  exportBatch: (projectId: string, clipIds: string[], options: Partial<ExportOptions>) =>
    requestJson<{ jobs: ExportJob[] }>(`/api/projects/${projectId}/export-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clipIds, options }),
    }),

  getExports: (projectId?: string) =>
    requestJson<ExportJob[]>(projectId ? `/api/exports?projectId=${encodeURIComponent(projectId)}` : '/api/exports'),

  getClipDownloadUrl: (projectId: string, clipId: string) =>
    requestJson<{
      ready: boolean;
      downloadUrl: string;
      filename: string;
      fileSize: number;
      duration: number;
      resolution: string;
      mimeType: string;
      expiresAt: string;
    }>(`/api/projects/${projectId}/clips/${clipId}/download-url`),

  downloadClipMp4: async (projectId: string, clipId: string): Promise<{ filename: string; fileSize: number }> => {
    const info = await api.getClipDownloadUrl(projectId, clipId);
    if (!info?.ready || !info.downloadUrl) {
      throw new Error('Verified MP4 file is not ready yet. Please render the clip first.');
    }

    const res = await fetch(info.downloadUrl, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, `MP4 download failed (${res.status})`, res.url);
    }

    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      const errText = await res.text();
      throw classifyResponseError(
        res.status,
        errText,
        'Server did not return a valid video/mp4 binary stream.',
        res.url
      );
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Downloaded MP4 file was empty (0 bytes). Please re-render the clip.');
    }

    const resolvedMime = (blob.type || info.mimeType || 'video/mp4').toLowerCase();
    const isWebm = resolvedMime.includes('webm');
    const finalMime = isWebm ? 'video/webm' : 'video/mp4';
    const rawName = info.filename || 'ClipGenius_Clip';
    const finalFilename = isWebm
      ? rawName.replace(/\.(mp4|webm)$/i, '') + '.webm'
      : rawName.replace(/\.(mp4|webm)$/i, '') + '.mp4';

    const typedBlob = blob.type === finalMime ? blob : new Blob([blob], { type: finalMime });
    const objectUrl = URL.createObjectURL(typedBlob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = finalFilename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }

    return { filename: finalFilename, fileSize: blob.size };
  },

  downloadClipRawClip: async (
    projectId: string,
    clipId: string,
    fallbackName = 'ClipGenius_Raw_Clip'
  ): Promise<{ filename: string; fileSize: number }> => {
    if (isStaticBrowserMode()) {
      const info = await handleBrowserFallbackRequest<{
        ready: boolean;
        downloadUrl: string;
        filename: string;
        fileSize: number;
        mimeType: string;
      }>(`/api/projects/${projectId}/clips/${clipId}/download-raw`, { method: 'GET' });
      const res = await fetch(info.downloadUrl);
      const blob = await res.blob();
      if (!blob || blob.size === 0) {
        throw new Error('Rendered raw trimmed clip was empty.');
      }
      const isWebm = (blob.type || info.mimeType || '').toLowerCase().includes('webm');
      const ext = isWebm ? 'webm' : 'mp4';
      const base = (info.filename || fallbackName).replace(/\.(mp4|webm)$/i, '');
      const filename = base.endsWith('_raw') ? `${base}.${ext}` : `${base}_raw.${ext}`;
      const link = document.createElement('a');
      link.href = info.downloadUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return { filename, fileSize: blob.size };
    }

    const res = await fetch(`/api/projects/${projectId}/clips/${clipId}/download-raw`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, `Raw clip download failed (${res.status})`, res.url);
    }
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, 'Server did not return a valid MP4 stream.', res.url);
    }
    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Downloaded raw clip MP4 was empty.');
    }
    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="?([^"]+)"?/i);
    const filename =
      match?.[1] || `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'clip'}_raw_trimmed.mp4`;
    const mp4Blob = blob.type === 'video/mp4' ? blob : new Blob([blob], { type: 'video/mp4' });
    const objectUrl = URL.createObjectURL(mp4Blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }
    return { filename, fileSize: blob.size };
  },

  downloadClipSoftSubMp4: async (
    projectId: string,
    clipId: string,
    fallbackName = 'SkaDoosh_Captioned_Original'
  ): Promise<{ filename: string; fileSize: number }> => {
    if (isStaticBrowserMode()) {
      const { project, clip } = getBrowserProjectClip(projectId, clipId);
      if (!project || !clip) throw new Error('Clip not found.');
      const rendered = await renderClipVideoInBrowser({
        project,
        clip,
        options: { resolution: 'original', codec: 'h264', fps: 30, embedCaptions: true, includeMusic: false },
      });
      const filename = `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'video'}_captioned.${rendered.extension}`;
      const link = document.createElement('a');
      link.href = rendered.url;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return { filename, fileSize: rendered.blob.size };
    }

    const res = await fetch(`/api/projects/${projectId}/clips/${clipId}/download-softsub`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, `Soft-sub MP4 download failed (${res.status})`, res.url);
    }
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, 'Server did not return a valid MP4 stream.', res.url);
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Downloaded soft-subtitled MP4 was empty.');
    }

    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="?([^"]+)"?/i);
    const filename =
      match?.[1] || `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'video'}_softsub_original.mp4`;

    const mp4Blob = blob.type === 'video/mp4' ? blob : new Blob([blob], { type: 'video/mp4' });
    const objectUrl = URL.createObjectURL(mp4Blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }

    return { filename, fileSize: blob.size };
  },

  downloadClipChromaCaptionsMp4: async (
    projectId: string,
    clipId: string,
    fallbackName = 'SkaDoosh_Chroma_Green_Captions',
    options?: { chromaColor?: string; includeAudio?: boolean; resolution?: string }
  ): Promise<{ filename: string; fileSize: number }> => {
    if (isStaticBrowserMode()) {
      const { project, clip } = getBrowserProjectClip(projectId, clipId);
      if (!project || !clip) throw new Error('Clip not found.');
      const rendered = await renderClipVideoInBrowser({
        project,
        clip,
        chromaColor: options?.chromaColor || '#00FF00',
        options: {
          resolution: (options?.resolution as ExportOptions['resolution']) || '1080p',
          codec: 'h264',
          fps: 30,
          embedCaptions: true,
          includeMusic: false,
        },
      });
      const filename = `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions'}_chroma_green_captions.${rendered.extension}`;
      try {
        const link = document.createElement('a');
        link.href = rendered.url;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setTimeout(() => URL.revokeObjectURL(rendered.url), 15_000);
      }
      return { filename, fileSize: rendered.blob.size };
    }

    const params = new URLSearchParams();
    if (options?.chromaColor) params.set('color', options.chromaColor);
    if (options?.includeAudio !== undefined) params.set('includeAudio', String(options.includeAudio));
    if (options?.resolution) params.set('resolution', options.resolution);
    const qs = params.toString();

    const res = await fetch(
      `/api/projects/${projectId}/clips/${clipId}/download-chroma-captions${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      }
    );

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(
        res.status,
        errText,
        `Chroma Green Screen MP4 download failed (${res.status})`,
        res.url
      );
    }
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      const errText = await res.text();
      throw classifyResponseError(
        res.status,
        errText,
        'Server did not return a valid Chroma Green Screen MP4 stream.',
        res.url
      );
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('Downloaded Chroma Green Screen MP4 was empty.');
    }

    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="?([^"]+)"?/i);
    const filename =
      match?.[1] ||
      `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions'}_chroma_green_captions.mp4`;

    const mp4Blob = blob.type === 'video/mp4' ? blob : new Blob([blob], { type: 'video/mp4' });
    const objectUrl = URL.createObjectURL(mp4Blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }

    return { filename, fileSize: blob.size };
  },

  downloadClipSubtitleFile: async (
    projectId: string,
    clipId: string,
    format: 'srt' | 'vtt' | 'txt' | 'json' | 'ass',
    fallbackName = 'SkaDoosh_Captions',
    options?: { includeTimestamps?: boolean }
  ): Promise<{ filename: string; fileSize: number }> => {
    const includeTimestamps = options?.includeTimestamps ?? true;
    const mimeMap: Record<'srt' | 'vtt' | 'txt' | 'json' | 'ass', string> = {
      srt: 'application/x-subrip;charset=utf-8',
      vtt: 'text/vtt;charset=utf-8',
      txt: 'text/plain;charset=utf-8',
      json: 'application/json;charset=utf-8',
      ass: 'text/plain;charset=utf-8',
    };

    if (isStaticBrowserMode()) {
      const { project, clip } = getBrowserProjectClip(projectId, clipId);
      if (!clip) throw new Error('Clip not found.');
      const textContent =
        format === 'srt'
          ? formatSrtCanonical({ project, clip })
          : format === 'vtt'
            ? formatVttCanonical({ project, clip })
            : format === 'txt'
              ? formatTxtCanonical({ project, clip, includeTimestamps })
              : format === 'json'
                ? formatJsonCanonical({ project, clip })
                : formatAssCanonical({ project, clip });
      const blob = new Blob([textContent], { type: mimeMap[format] });
      const suffix = format === 'txt' ? (includeTimestamps ? '_timestamps' : '_plain') : '';
      const filename = `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions'}${suffix}.${format}`;
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
      }
      return { filename, fileSize: blob.size };
    }

    const qs = format === 'txt' && !includeTimestamps ? '?timestamps=false' : '';
    const res = await fetch(`/api/projects/${projectId}/clips/${clipId}/subtitles.${format}${qs}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(
        res.status,
        errText,
        `${format.toUpperCase()} subtitle download failed (${res.status})`,
        res.url
      );
    }
    if (contentType.includes('text/html') || (format !== 'json' && contentType.includes('application/json'))) {
      const errText = await res.text();
      throw classifyResponseError(
        res.status,
        errText,
        `Server did not return a valid .${format} subtitle file.`,
        res.url
      );
    }

    const textContent = await res.text();
    if (!textContent || !textContent.trim()) {
      throw new Error(`No captions available to download for .${format.toUpperCase()}. Please generate captions first.`);
    }

    const blob = new Blob([textContent], { type: mimeMap[format] });

    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="?([^"]+)"?/i);
    const suffix = format === 'txt' ? (includeTimestamps ? '_timestamps' : '_plain') : '';
    const filename =
      match?.[1] ||
      `${fallbackName.replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions'}${suffix}.${format}`;

    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }

    return { filename, fileSize: blob.size };
  },

  downloadProjectZip: async (
    projectId: string,
    fallbackName = 'clipgenius_clips',
    mode: 'captioned' | 'raw' | 'captions_only' = 'captioned'
  ): Promise<void> => {
    const safeProjName =
      fallbackName.replace(/[^a-zA-Z0-9-_ ]/g, '').trim().replace(/\s+/g, '_') || 'clipgenius_export';

    if (isStaticBrowserMode()) {
      const project = await api.getProject(projectId);
      const clips = project.clips || [];
      if (clips.length === 0) {
        throw new Error('No clips available to bundle. Generate clips first.');
      }

      const entries: ZipEntryInput[] = [];
      const safePrefix = (clip: ClipRecord, idx: number) => {
        const safeTitle =
          clip.title
            .replace(/[^a-zA-Z0-9-_ ]/g, '')
            .trim()
            .replace(/\s+/g, '_')
            .slice(0, 48) || `clip_${idx + 1}`;
        return `${String(idx + 1).padStart(2, '0')}_${safeTitle}`;
      };

      if (mode === 'captions_only') {
        for (let i = 0; i < clips.length; i++) {
          const clip = clips[i];
          const prefix = safePrefix(clip, i);
          const srt = formatSrtCanonical({ project, clip });
          if (!srt.trim()) continue;
          entries.push(
            { name: `${prefix}.srt`, data: srt },
            { name: `${prefix}.vtt`, data: formatVttCanonical({ project, clip }) },
            { name: `${prefix}.txt`, data: formatTxtCanonical({ project, clip, includeTimestamps: true }) },
            { name: `${prefix}.json`, data: formatJsonCanonical({ project, clip }) },
            { name: `${prefix}.ass`, data: formatAssCanonical({ project, clip }) }
          );
        }
        if (entries.length === 0) {
          throw new Error('No captions available for any clip yet. Generate or edit captions first.');
        }
      } else {
        const wantCaptions = mode === 'captioned';
        for (let i = 0; i < clips.length; i++) {
          const clip = clips[i];
          const prefix = safePrefix(clip, i);
          const rendered = await renderClipVideoInBrowser({
            project,
            clip,
            options: {
              resolution: clip.lastExportConfig?.resolution || '1080p',
              codec: 'h264',
              fps: clip.lastExportConfig?.fps || 30,
              embedCaptions: wantCaptions,
              includeMusic: false,
            },
          });
          entries.push({
            name: `${prefix}${wantCaptions ? '' : '_raw'}.${rendered.extension}`,
            data: rendered.blob,
          });
          if (wantCaptions) {
            const srt = formatSrtCanonical({ project, clip });
            if (srt.trim()) {
              entries.push({ name: `${prefix}.srt`, data: srt });
            }
          }
        }
      }

      const zipBlob = await buildZipBlob(entries);
      const suffix =
        mode === 'captions_only' ? 'captions_only' : mode === 'raw' ? 'raw_clips' : 'clips';
      const zipUrl = URL.createObjectURL(zipBlob);
      try {
        const link = document.createElement('a');
        link.href = zipUrl;
        link.download = `${safeProjName}_${suffix}.zip`;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setTimeout(() => URL.revokeObjectURL(zipUrl), 15_000);
      }
      return;
    }

    const res = await fetch(`/api/projects/${projectId}/download-zip?mode=${encodeURIComponent(mode)}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, `ZIP download failed (${res.status})`, res.url);
    }
    if (!contentType.includes('zip') && !contentType.includes('octet-stream')) {
      const errText = await res.text();
      throw classifyResponseError(res.status, errText, 'Server did not return a valid ZIP archive.', res.url);
    }

    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new Error('ZIP archive was empty. Render at least one clip first.');
    }

    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="?([^"]+)"?/i);
    const suffix =
      mode === 'captions_only' ? 'captions_only' : mode === 'raw' ? 'raw_clips' : 'clips';
    const filename = match?.[1] || `${safeProjName}_${suffix}.zip`;

    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    }
  },

  updateHookCandidate: (projectId: string, candidateId: string, patch: Partial<HookCandidate>) =>
    requestJson<{ candidate: HookCandidate; project: ProjectRecord }>(
      `/api/projects/${projectId}/hooks/${candidateId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }
    ),

  generateClipFromHook: (projectId: string, candidateId: string) =>
    requestJson<{
      clip: ClipRecord;
      candidate: HookCandidate;
      exportJob: ExportJob;
      project: ProjectRecord;
    }>(`/api/projects/${projectId}/hooks/${candidateId}/generate-clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }),

  getUploadStatus: (projectId: string) =>
    requestJson<{
      uploadId: string;
      projectId: string;
      status: string;
      fileSize: number;
      totalChunks: number;
      uploadedChunks: number[];
      missingChunks: number[];
      uploadProgress: number;
    }>(`/api/uploads/${projectId}/status`),

  cancelUpload: (projectId: string) =>
    requestJson<{ cancelled: boolean }>(`/api/uploads/${projectId}/cancel`, { method: 'DELETE' }),
};

export interface ResumableUploadController {
  pause: () => void;
  resume: () => Promise<ProjectRecord | null>;
  cancel: () => Promise<void>;
  getProjectId: () => string | null;
}

export interface UploadProgressInfo {
  uploadId?: string;
  projectId: string;
  fileName: string;
  uploadedBytes: number;
  totalBytes: number;
  percentage: number;
  chunkIndex: number;
  totalChunks: number;
  completedChunks?: number;
  activeWorkers?: number;
  parallelStreams?: number;
  chunkSizeBytes?: number;
  speedBytesPerSec: number;
  peakSpeedBytesPerSec?: number;
  etaSeconds?: number;
  elapsedSeconds?: number;
  state: 'uploading' | 'verifying' | 'paused' | 'assembling' | 'completed' | 'cancelled' | 'error';
  error?: string;
  retryNotice?: string;
}

export const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB proxy-safe chunks for universal shared-link reliability
export const UPLOAD_PARALLEL_STREAMS = 2; // 2 concurrent streams prevent uplink saturation on slower residential/mobile connections

export function getAdaptiveChunkSize(fileSize: number): number {
  if (fileSize <= 50 * 1024 * 1024) {
    return 1 * 1024 * 1024; // 1 MB chunks for fast progress and zero proxy issues on smaller files
  }
  if (fileSize <= 500 * 1024 * 1024) {
    return 2 * 1024 * 1024; // 2 MB chunks for standard videos
  }
  return 4 * 1024 * 1024; // 4 MB chunks for multi-GB videos
}

function probeVideoFileInBrowser(
  file: File
): Promise<{ duration?: number; width?: number; height?: number }> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return Promise.resolve({});
  }
  const isAudio = isAudioFilenameOrMime(file.name, file.type);
  return new Promise((resolve) => {
    let settled = false;
    const mediaEl = document.createElement(isAudio ? 'audio' : 'video');
    mediaEl.preload = 'metadata';
    mediaEl.muted = true;
    const objectUrl = URL.createObjectURL(file);

    const finish = (meta: { duration?: number; width?: number; height?: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        mediaEl.removeAttribute('src');
        mediaEl.load();
      } catch {
        // ignore
      }
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
      resolve(meta);
    };

    const timer = setTimeout(() => finish({}), 6000);

    mediaEl.onloadedmetadata = () => {
      const duration = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : undefined;
      if (isAudio) {
        finish({ duration, width: 1080, height: 1920 });
      } else {
        const videoEl = mediaEl as HTMLVideoElement;
        const width = videoEl.videoWidth >= 64 ? videoEl.videoWidth : undefined;
        const height = videoEl.videoHeight >= 64 ? videoEl.videoHeight : undefined;
        finish({ duration, width, height });
      }
    };

    mediaEl.onerror = () => finish({});
    mediaEl.src = objectUrl;
  });
}

/**
 * High-speed parallel resumable chunked uploader capable of streaming multi-GB / 5-hour videos
 * with concurrent streams, pause, resume, offline recovery, automatic per-chunk retry,
 * server-verified disk status sync, automatic server-restart recovery, and live speed/ETA telemetry.
 */
export function createResumableUploader(params: {
  file: File;
  analysisConfig: Partial<AnalysisConfig>;
  autoAnalyze?: boolean;
  onProgress: (info: UploadProgressInfo) => void;
}): ResumableUploadController {
  const { file, analysisConfig, autoAnalyze = false, onProgress } = params;
  const CHUNK_SIZE = getAdaptiveChunkSize(file.size);
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const parallelStreams = Math.min(UPLOAD_PARALLEL_STREAMS, totalChunks);
  const clientMetaPromise = probeVideoFileInBrowser(file);

  let uploadId: string | null = null;
  let projectId: string | null = null;
  const uploadedChunkSet = new Set<number>();
  const activeWorkerChunks = new Set<number>();
  const inFlightChunkBytes = new Map<number, number>();
  let nextChunk = 0;
  let paused = false;
  let cancelled = false;
  let cumulativeElapsedMs = 0;
  let runStartedAt = 0;
  let uploadedBytes = 0;
  let peakSpeedBytesPerSec = 0;
  let sessionRecoveries = 0;
  const activeAborts = new Set<AbortController>();
  const activeXhrs = new Set<XMLHttpRequest>();
  let inFlightPromise: Promise<ProjectRecord | null> | null = null;
  let wakeWaiter: (() => void) | null = null;

  const wakePendingWait = () => {
    const fn = wakeWaiter;
    wakeWaiter = null;
    if (fn) fn();
  };

  const abortAllInFlight = () => {
    for (const ctrl of activeAborts) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    activeAborts.clear();
    for (const xhr of activeXhrs) {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
    }
    activeXhrs.clear();
    inFlightChunkBytes.clear();
    activeWorkerChunks.clear();
  };

  const getChunkSize = (idx: number): number => {
    const start = idx * CHUNK_SIZE;
    const end = Math.min(file.size, start + CHUNK_SIZE);
    return Math.max(0, end - start);
  };

  const computeTotalTransferredBytes = (): number => {
    let completedSum = 0;
    for (const idx of uploadedChunkSet) {
      completedSum += getChunkSize(idx);
    }
    let inFlightSum = 0;
    for (const [idx, bytes] of inFlightChunkBytes.entries()) {
      if (!uploadedChunkSet.has(idx)) {
        inFlightSum += Math.min(getChunkSize(idx), bytes);
      }
    }
    return Math.min(file.size, completedSum + inFlightSum);
  };

  const getActiveElapsedSec = () => {
    const currentRunMs = runStartedAt > 0 ? Date.now() - runStartedAt : 0;
    return Math.max(0.25, (cumulativeElapsedMs + currentRunMs) / 1000);
  };

  const emit = (state: UploadProgressInfo['state'], error?: string, retryNotice?: string) => {
    const elapsedSec = getActiveElapsedSec();
    uploadedBytes = state === 'completed' ? file.size : computeTotalTransferredBytes();
    const speed = uploadedBytes / elapsedSec;
    if (speed > peakSpeedBytesPerSec && uploadedBytes > 64 * 1024) {
      peakSpeedBytesPerSec = speed;
    }
    const remainingBytes = Math.max(0, file.size - uploadedBytes);
    const etaSeconds =
      state === 'completed'
        ? 0
        : speed > 1024
          ? Math.max(1, Math.round(remainingBytes / speed))
          : undefined;

    onProgress({
      uploadId: uploadId || undefined,
      projectId: projectId || '',
      fileName: file.name,
      uploadedBytes,
      totalBytes: file.size,
      percentage:
        state === 'completed'
          ? 100
          : Math.min(99, Math.round((uploadedBytes / Math.max(1, file.size)) * 100)),
      chunkIndex: uploadedChunkSet.size,
      totalChunks,
      completedChunks: uploadedChunkSet.size,
      activeWorkers: activeWorkerChunks.size,
      parallelStreams,
      chunkSizeBytes: CHUNK_SIZE,
      speedBytesPerSec: speed,
      peakSpeedBytesPerSec: Math.max(peakSpeedBytesPerSec, speed),
      etaSeconds,
      elapsedSeconds: Math.round(elapsedSec),
      state,
      error,
      retryNotice,
    });
  };

  const sleepCancellable = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (cancelled || paused) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        wakeWaiter = null;
        resolve();
      }, ms);
      wakeWaiter = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const waitForOnline = (): Promise<void> =>
    new Promise((resolve) => {
      if (cancelled || paused || typeof window === 'undefined' || navigator.onLine) {
        resolve();
        return;
      }
      const onOnline = () => {
        window.removeEventListener('online', onOnline);
        wakeWaiter = null;
        resolve();
      };
      window.addEventListener('online', onOnline);
      wakeWaiter = () => {
        window.removeEventListener('online', onOnline);
        resolve();
      };
    });

  const waitForServerReady = async (): Promise<void> => {
    for (let i = 0; i < 12; i++) {
      if (cancelled || paused) return;
      try {
        const healthRes = await fetch('/api/health', {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
        });
        const ct = (healthRes.headers.get('content-type') || '').toLowerCase();
        if (healthRes.ok && ct.includes('application/json')) {
          return;
        }
      } catch {
        // still waking up
      }
      emit('uploading', undefined, 'Waiting for backend server to finish waking up...');
      await sleepCancellable(Math.min(5000, 1200 + i * 500));
    }
  };

  const retryJsonCall = async <T,>(
    label: string,
    fn: () => Promise<T>,
    maxAttempts = 10
  ): Promise<T> => {
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (cancelled || paused) {
        throw new Error(cancelled ? 'Upload cancelled' : 'Upload paused');
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        emit('uploading', undefined, 'Network offline — waiting to reconnect automatically...');
        await waitForOnline();
        if (cancelled || paused) {
          throw new Error(cancelled ? 'Upload cancelled' : 'Upload paused');
        }
      }
      try {
        return await fn();
      } catch (err) {
        if (cancelled || paused) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ApiResponseError) {
          if (err.code === 'validation' || err.code === 'auth' || err.code === 'missing_chunk') {
            throw err;
          }
          if (err.code === 'warmup') {
            emit('uploading', undefined, 'Server waking up — resuming upload automatically...');
            await waitForServerReady();
            continue;
          }
        }
        if (attempt < maxAttempts) {
          const delay = Math.min(8000, 1000 * Math.pow(1.6, attempt - 1));
          emit('uploading', undefined, `${label} — retrying (${attempt}/${maxAttempts})...`);
          await sleepCancellable(delay);
        }
      }
    }
    throw lastErr || new Error(`${label} failed after ${maxAttempts} attempts.`);
  };

  const initSession = async (): Promise<void> => {
    const resolvedMime = resolveMediaMimeType(file.name, file.type);
    const effectiveAnalysisConfig = {
      ...analysisConfig,
      aiModel: normalizeGeminiModelId(analysisConfig?.aiModel || getPersistedAiModel()),
    };
    const initRes = await retryJsonCall('Initializing high-speed upload', () =>
      requestJson<{ uploadId?: string; projectId: string; chunkSize: number }>('/api/uploads/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          fileSize: file.size,
          mimeType: resolvedMime,
          totalChunks,
          analysisConfig: effectiveAnalysisConfig,
        }),
      })
    );
    uploadId = initRes.uploadId ?? initRes.projectId;
    projectId = initRes.projectId;
    if (projectId) {
      registerLocalVideoFile(projectId, file);
    }
    uploadedChunkSet.clear();
    inFlightChunkBytes.clear();
  };

  const syncWithServerStatus = async (): Promise<number[]> => {
    if (!projectId) return [];
    const statusRes = await retryJsonCall('Verifying uploaded chunks', () => api.getUploadStatus(projectId!), 5);
    uploadedChunkSet.clear();
    for (const idx of statusRes.uploadedChunks) {
      uploadedChunkSet.add(idx);
    }
    uploadedBytes = computeTotalTransferredBytes();
    return statusRes.missingChunks;
  };

  /**
   * Sends a single chunk using XMLHttpRequest so we receive real-time per-byte `upload.onprogress`
   * telemetry at 60fps across all parallel workers.
   */
  const sendChunkViaXhr = (
    chunkIdx: number,
    blob: Blob
  ): Promise<{ status: number; text: string; contentType: string; responseUrl: string }> => {
    if (isStaticBrowserMode() && projectId) {
      storeBrowserUploadChunk(projectId, chunkIdx);
      inFlightChunkBytes.set(chunkIdx, blob.size);
      emit('uploading');
      return Promise.resolve({
        status: 200,
        text: JSON.stringify({ received: chunkIdx }),
        contentType: 'application/json',
        responseUrl: '',
      });
    }

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhrs.add(xhr);
      xhr.open('POST', `/api/uploads/${projectId}/chunk/${chunkIdx}`, true);
      xhr.withCredentials = true;
      xhr.timeout = 40_000; // 40s per-chunk timeout prevents indefinite stalls on proxy hiccups
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');

      let lastProgressEmit = 0;
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && !cancelled && !paused) {
          inFlightChunkBytes.set(chunkIdx, ev.loaded);
          const now = Date.now();
          if (now - lastProgressEmit >= 90) {
            lastProgressEmit = now;
            emit('uploading');
          }
        }
      };

      const cleanup = () => {
        activeXhrs.delete(xhr);
      };

      xhr.onload = () => {
        cleanup();
        resolve({
          status: xhr.status,
          text: xhr.responseText || '',
          contentType: (xhr.getResponseHeader('content-type') || '').toLowerCase(),
          responseUrl: xhr.responseURL || '',
        });
      };

      xhr.onerror = () => {
        cleanup();
        reject(new Error(`Network error while uploading chunk ${chunkIdx + 1}`));
      };

      xhr.ontimeout = () => {
        cleanup();
        reject(new Error(`Chunk ${chunkIdx + 1} timed out after 40s — auto-retrying`));
      };

      xhr.onabort = () => {
        cleanup();
        reject(new Error('Chunk upload aborted'));
      };

      xhr.send(blob);
    });
  };

  const uploadSingleChunk = async (chunkIdx: number): Promise<'ok' | 'paused' | 'cancelled' | 'reset_session'> => {
    const start = chunkIdx * CHUNK_SIZE;
    const end = Math.min(file.size, start + CHUNK_SIZE);
    const blob = file.slice(start, end);

    let lastErr: Error | null = null;
    const MAX_CHUNK_ATTEMPTS = 15;
    activeWorkerChunks.add(chunkIdx);

    try {
      for (let attempt = 1; attempt <= MAX_CHUNK_ATTEMPTS; attempt++) {
        if (cancelled) return 'cancelled';
        if (paused) return 'paused';

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          emit('uploading', undefined, 'Network offline — waiting to reconnect automatically...');
          await waitForOnline();
          if (cancelled) return 'cancelled';
          if (paused) return 'paused';
          emit('uploading', undefined, 'Reconnected — resuming high-speed upload...');
        }

        try {
          inFlightChunkBytes.set(chunkIdx, 0);
          const res = await sendChunkViaXhr(chunkIdx, blob);
          const txt = res.text;
          const ct = res.contentType;

          if (res.status < 200 || res.status >= 300) {
            if (res.status === 404 && sessionRecoveries < 4) {
              return 'reset_session';
            }
            const apiErr = classifyResponseError(
              res.status,
              txt,
              `Chunk ${chunkIdx + 1} failed (${res.status})`,
              res.responseUrl
            );
            if (apiErr.code === 'auth' || apiErr.code === 'validation') {
              throw apiErr;
            }
            if (apiErr.code === 'warmup') {
              emit('uploading', undefined, 'Server waking up — waiting before retrying chunk...');
              await waitForServerReady();
              continue;
            }
            throw apiErr;
          }

          const looksHtml =
            ct.includes('text/html') ||
            txt.trimStart().startsWith('<!') ||
            txt.trimStart().toLowerCase().startsWith('<html');
          if (looksHtml) {
            const apiErr = classifyResponseError(res.status, txt, 'Unexpected HTML response.', res.responseUrl);
            if (apiErr.code === 'auth') {
              throw apiErr;
            }
            emit('uploading', undefined, 'Server restarting — waiting to continue chunk upload...');
            await waitForServerReady();
            continue;
          }

          let ack: { received?: number } | null = null;
          try {
            ack = JSON.parse(txt) as { received?: number };
          } catch {
            throw new Error(`Invalid confirmation for chunk ${chunkIdx + 1}.`);
          }
          if (!ack || ack.received !== chunkIdx) {
            throw new Error(`Server did not confirm chunk ${chunkIdx + 1}.`);
          }

          inFlightChunkBytes.delete(chunkIdx);
          uploadedChunkSet.add(chunkIdx);
          return 'ok';
        } catch (err) {
          inFlightChunkBytes.delete(chunkIdx);
          if (cancelled) return 'cancelled';
          if (paused) return 'paused';
          if (err instanceof ApiResponseError && (err.code === 'auth' || err.code === 'validation')) {
            throw err;
          }
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (attempt < MAX_CHUNK_ATTEMPTS) {
            const backoffMs = Math.min(10000, 900 * Math.pow(1.45, attempt - 1));
            emit(
              'uploading',
              undefined,
              `Connection hiccup on chunk ${chunkIdx + 1} — retrying (${attempt}/${MAX_CHUNK_ATTEMPTS})...`
            );
            await sleepCancellable(backoffMs);
          }
        }
      }
      throw lastErr || new Error(`Chunk ${chunkIdx + 1} upload failed after multiple retries.`);
    } finally {
      activeWorkerChunks.delete(chunkIdx);
      inFlightChunkBytes.delete(chunkIdx);
    }
  };

  const runLoop = async (): Promise<ProjectRecord | null> => {
    paused = false;
    runStartedAt = Date.now();

    try {
      if (!projectId) {
        emit('uploading');
        await initSession();
      } else {
        try {
          emit('verifying', undefined, 'Checking previously uploaded chunks on server...');
          await syncWithServerStatus();
        } catch (syncErr) {
          if (syncErr instanceof ApiResponseError && syncErr.code === 'not_found') {
            projectId = null;
            uploadId = null;
            nextChunk = 0;
            uploadedBytes = 0;
            await initSession();
          }
        }
      }

      emit('uploading');

      // Build queue of remaining chunks and upload in parallel using worker pool
      const pendingQueue: number[] = [];
      for (let i = 0; i < totalChunks; i++) {
        if (!uploadedChunkSet.has(i)) {
          pendingQueue.push(i);
        }
      }

      let resetRequested = false;
      let queueCursor = 0;

      const workerFn = async (): Promise<void> => {
        while (queueCursor < pendingQueue.length) {
          if (cancelled || paused || resetRequested) return;
          const idx = pendingQueue[queueCursor++];
          if (uploadedChunkSet.has(idx)) continue;
          nextChunk = idx;
          const outcome = await uploadSingleChunk(idx);
          if (outcome === 'cancelled' || outcome === 'paused') return;
          if (outcome === 'reset_session') {
            resetRequested = true;
            abortAllInFlight();
            return;
          }
          emit('uploading');
        }
      };

      const workerCount = Math.min(parallelStreams, Math.max(1, pendingQueue.length));
      await Promise.all(Array.from({ length: workerCount }, () => workerFn()));

      if (cancelled) return null;
      if (paused) {
        if (runStartedAt > 0) {
          cumulativeElapsedMs += Date.now() - runStartedAt;
          runStartedAt = 0;
        }
        emit('paused');
        return null;
      }

      if (resetRequested) {
        sessionRecoveries++;
        projectId = null;
        uploadId = null;
        nextChunk = 0;
        uploadedBytes = 0;
        uploadedChunkSet.clear();
        emit('uploading', undefined, 'Server restarted — re-establishing upload session automatically...');
        await waitForServerReady();
        await initSession();
        return runLoop();
      }

      // Verify all chunks on server & finalize upload
      let completed: ProjectRecord | null = null;
      for (let finalizePass = 0; finalizePass < 5; finalizePass++) {
        emit('verifying');
        try {
          const missing = await syncWithServerStatus();
          if (missing.length > 0) {
            for (const missingIdx of missing) {
              emit(
                'uploading',
                undefined,
                `Re-sending missing chunk ${missingIdx + 1} of ${totalChunks}...`
              );
              const repair = await uploadSingleChunk(missingIdx);
              if (repair === 'cancelled') return null;
              if (repair === 'paused') {
                if (runStartedAt > 0) {
                  cumulativeElapsedMs += Date.now() - runStartedAt;
                  runStartedAt = 0;
                }
                emit('paused');
                return null;
              }
              if (repair === 'reset_session') {
                sessionRecoveries++;
                projectId = null;
                uploadId = null;
                nextChunk = 0;
                uploadedBytes = 0;
                uploadedChunkSet.clear();
                return runLoop();
              }
              uploadedChunkSet.add(missingIdx);
            }
          }
        } catch {
          // Proceed to /complete which also validates every chunk strictly
        }

        emit('assembling');
        const clientMeta = await clientMetaPromise.catch(() => ({}));
        try {
          completed = await retryJsonCall(
            'Finalizing video',
            () =>
              requestJson<ProjectRecord>(`/api/uploads/${projectId}/complete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ autoAnalyze, clientMeta }),
              }),
            6
          );
          break;
        } catch (err) {
          if (
            err instanceof ApiResponseError &&
            err.code === 'missing_chunk' &&
            typeof err.missingChunk === 'number'
          ) {
            emit(
              'uploading',
              undefined,
              `Re-sending missing chunk ${err.missingChunk + 1} of ${totalChunks}...`
            );
            const repair = await uploadSingleChunk(err.missingChunk);
            if (repair === 'cancelled') return null;
            if (repair === 'paused') {
              if (runStartedAt > 0) {
                cumulativeElapsedMs += Date.now() - runStartedAt;
                runStartedAt = 0;
              }
              emit('paused');
              return null;
            }
            if (repair === 'reset_session') {
              sessionRecoveries++;
              projectId = null;
              uploadId = null;
              nextChunk = 0;
              uploadedBytes = 0;
              uploadedChunkSet.clear();
              return runLoop();
            }
            uploadedChunkSet.add(err.missingChunk);
            continue;
          }
          if (err instanceof ApiResponseError && err.code === 'not_found' && sessionRecoveries < 4) {
            sessionRecoveries++;
            projectId = null;
            uploadId = null;
            nextChunk = 0;
            uploadedBytes = 0;
            uploadedChunkSet.clear();
            emit('uploading', undefined, 'Re-syncing upload session with server...');
            await waitForServerReady();
            await initSession();
            return runLoop();
          }
          throw err;
        }
      }

      if (!completed) {
        throw new Error('Failed to finalize video upload.');
      }

      if (runStartedAt > 0) {
        cumulativeElapsedMs += Date.now() - runStartedAt;
        runStartedAt = 0;
      }
      emit('completed');
      return completed;
    } catch (err) {
      if (runStartedAt > 0) {
        cumulativeElapsedMs += Date.now() - runStartedAt;
        runStartedAt = 0;
      }
      if (cancelled) return null;
      if (paused) {
        emit('paused');
        return null;
      }
      const message = err instanceof Error ? err.message : 'Upload failed.';
      emit('error', message);
      throw err;
    }
  };

  return {
    pause: () => {
      paused = true;
      abortAllInFlight();
      wakePendingWait();
      if (runStartedAt > 0) {
        cumulativeElapsedMs += Date.now() - runStartedAt;
        runStartedAt = 0;
      }
      emit('paused');
    },
    resume: () => {
      if (inFlightPromise) {
        return inFlightPromise;
      }
      const p = runLoop().finally(() => {
        if (inFlightPromise === p) {
          inFlightPromise = null;
        }
      });
      inFlightPromise = p;
      return p;
    },
    cancel: async () => {
      cancelled = true;
      paused = false;
      abortAllInFlight();
      wakePendingWait();
      if (projectId) {
        try {
          await api.cancelUpload(projectId);
        } catch {
          // ignore cleanup errors on cancel
        }
      }
      emit('cancelled');
    },
    getProjectId: () => projectId,
  };
}

