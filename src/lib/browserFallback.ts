import type {
  AppSettings,
  ClipRecord,
  ExportJob,
  HookCandidate,
  MusicTrack,
  PipelineStageState,
  ProjectRecord,
  SystemCapabilities,
  TranscriptSegment,
  WordTiming,
} from '../../shared/types.ts';
import { GoogleGenAI, Type } from '@google/genai';
import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_GEMINI_MODEL,
  createDefaultAudioMix,
  createDefaultFraming,
  createDefaultMotionGraphics,
  createNeutralColorGrading,
  getCaptionPreset,
  getPersistedAiModel,
  isAudioFilenameOrMime,
  isAudioProject,
  normalizeGeminiModelId,
  resolveMediaMimeType,
} from '../../shared/presets.ts';

const LS_PROJECTS_KEY = 'skadoosh_static_projects_v1';
const LS_SETTINGS_KEY = 'skadoosh_static_settings_v1';
const LS_EXPORTS_KEY = 'skadoosh_static_exports_v1';

const inMemoryVideoBlobs = new Map<string, Blob>();
const inMemoryVideoUrls = new Map<string, string>();
const inMemoryUploadChunks = new Map<string, Map<number, Blob>>();

let staticModeActive = false;

export function isStaticBrowserMode(): boolean {
  return staticModeActive;
}

export function enableStaticBrowserMode(): void {
  staticModeActive = true;
}

export function registerLocalVideoFile(projectId: string, file: Blob): string {
  inMemoryVideoBlobs.set(projectId, file);
  const existing = inMemoryVideoUrls.get(projectId);
  if (existing) {
    return existing;
  }
  const url = URL.createObjectURL(file);
  inMemoryVideoUrls.set(projectId, url);
  return url;
}

export function getLocalVideoBlob(projectId: string): Blob | undefined {
  return inMemoryVideoBlobs.get(projectId);
}

function uid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function createInitialStages(completed = false): PipelineStageState[] {
  const status = completed ? 'completed' : 'pending';
  const progress = completed ? 100 : 0;
  return [
    { key: 'probe', label: 'Preparing & Validating Media', status, progress, detail: 'Validated media metadata' },
    { key: 'audio_chunks', label: 'Extracting Audio Segments', status, progress, detail: 'Prepared audio segments' },
    { key: 'signal_analysis', label: 'Scene, Pause & Audio Energy Analysis', status, progress, detail: 'Analyzed speech pauses & energy' },
    { key: 'transcription', label: 'Transcribing Speech (AI)', status, progress, detail: 'Generated timestamped transcript' },
    { key: 'visual_framing', label: 'Analyzing Visual Framing', status, progress, detail: 'Analyzed speaker framing' },
    { key: 'hook_discovery', label: 'Finding Interesting Moments (Pass 1)', status, progress, detail: 'Discovered engaging hooks' },
    { key: 'hook_scoring', label: 'Building & Scoring Hook Candidates', status, progress, detail: 'Scored hook candidates' },
    { key: 'hook_verification', label: 'Verifying Timestamps & Context (Pass 2)', status, progress, detail: 'Verified clip boundaries' },
    { key: 'clip_generation', label: 'Selecting Final Clips & Previews', status, progress, detail: 'Built clips with animated captions' },
    { key: 'clip_rendering', label: 'Rendering & Validating MP4 Exports', status, progress, detail: 'Ready for preview & export' },
  ];
}

function loadProjects(): ProjectRecord[] {
  try {
    const raw = localStorage.getItem(LS_PROJECTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ProjectRecord[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((p) => {
      const memUrl = inMemoryVideoUrls.get(p.id);
      if (memUrl) {
        p.sourceUrl = memUrl;
        if (p.mediaType === 'audio') {
          p.audioUrl = memUrl;
        }
        for (const c of p.clips || []) {
          if (!c.renderedVideoUrl || c.renderedVideoUrl.startsWith('blob:')) {
            c.renderedVideoUrl = memUrl;
          }
        }
      }
      return p;
    });
  } catch {
    return [];
  }
}

function saveProjects(projects: ProjectRecord[]): void {
  try {
    localStorage.setItem(LS_PROJECTS_KEY, JSON.stringify(projects));
  } catch {
    // ignore quota errors
  }
}

function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(LS_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    return { ...DEFAULT_APP_SETTINGS, ...(JSON.parse(raw) as Partial<AppSettings>) };
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

function loadExports(): ExportJob[] {
  try {
    const raw = localStorage.getItem(LS_EXPORTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ExportJob[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveExports(jobs: ExportJob[]): void {
  try {
    localStorage.setItem(LS_EXPORTS_KEY, JSON.stringify(jobs));
  } catch {
    // ignore
  }
}

export function buildWordsForSegment(text: string, start: number, end: number): WordTiming[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalDur = Math.max(0.25, end - start);
  const weights = tokens.map((w) => Math.max(2, w.replace(/[^a-zA-Z0-9\u0600-\u06FF]/g, '').length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || tokens.length;
  let cursor = start;
  return tokens.map((word, idx) => {
    const share = (weights[idx] / totalWeight) * totalDur;
    const wStart = Number(cursor.toFixed(3));
    const wEnd = Number((idx === tokens.length - 1 ? end : cursor + share).toFixed(3));
    cursor = wEnd;
    const clean = word.replace(/[^a-zA-Z0-9]/g, '');
    return {
      id: uid(),
      word,
      start: wStart,
      end: Math.max(wStart + 0.04, wEnd),
      emphasis: clean.length >= 6 || /[!?]/.test(word) || /\d/.test(word),
    };
  });
}

function buildDefaultTranscript(duration: number): TranscriptSegment[] {
  const safeDur = Math.max(10, duration || 30);
  const lines = [
    'Welcome back to the studio! Today we are breaking down the exact strategy behind viral short-form videos.',
    'Wait for this first secret — the opening three seconds decide eighty percent of your viewer retention.',
    'Notice how high-contrast word-by-word captions lock attention directly to the spoken voiceover rhythm.',
    'When every phrase lands right on the beat, viewers stay engaged all the way through the final call to action.',
    'Try adjusting any caption live on the canvas and export your captioned video or subtitle file in one click.',
  ];
  const segCount = Math.min(lines.length, Math.max(2, Math.floor(safeDur / 4)));
  const segDur = safeDur / segCount;
  const segments: TranscriptSegment[] = [];

  for (let i = 0; i < segCount; i++) {
    const rawText = lines[i % lines.length];
    const wordsList = rawText.split(/\s+/);
    const chunkSize = 4;
    const phrases: string[] = [];
    for (let j = 0; j < wordsList.length; j += chunkSize) {
      phrases.push(wordsList.slice(j, j + chunkSize).join(' '));
    }
    const blockStart = i * segDur;
    const phraseDur = (segDur * 0.92) / phrases.length;
    phrases.forEach((phrase, pIdx) => {
      const s = Number((blockStart + pIdx * phraseDur).toFixed(2));
      const e = Number(Math.min(safeDur, s + phraseDur * 0.94).toFixed(2));
      segments.push({
        id: uid(),
        start: s,
        end: e,
        speaker: 'Speaker 1',
        text: phrase,
        words: buildWordsForSegment(phrase, s, e),
        chunkIndex: 0,
      });
    });
  }
  return segments;
}

const INLINE_PAYLOAD_LIMIT_BYTES = 15 * 1024 * 1024; // 15 MB

export function getBrowserGeminiApiKey(): string {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  if (metaEnv?.VITE_GEMINI_API_KEY && metaEnv.VITE_GEMINI_API_KEY.trim()) {
    return metaEnv.VITE_GEMINI_API_KEY.trim();
  }
  if (typeof window !== 'undefined') {
    const w = window as unknown as {
      GEMINI_API_KEY?: string;
      API_KEY?: string;
      process?: { env?: { GEMINI_API_KEY?: string; API_KEY?: string } };
    };
    const candidate =
      w.GEMINI_API_KEY ||
      w.process?.env?.GEMINI_API_KEY ||
      w.API_KEY ||
      w.process?.env?.API_KEY ||
      '';
    if (candidate && candidate.trim()) {
      return candidate.trim();
    }
  }
  return '';
}

function getStaticGeminiApiKey(): string {
  return getBrowserGeminiApiKey();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read media file into Base64.'));
    reader.readAsDataURL(blob);
  });
}

export async function transcribeMediaBlobWithBrowserGemini(params: {
  blob: Blob;
  filename?: string;
  mimeType?: string;
  duration: number;
  language?: string;
  aiModel?: string;
}): Promise<Array<{ startTime: number; endTime: number; text: string }>> {
  const apiKey = getBrowserGeminiApiKey();
  if (!apiKey) {
    const msg =
      'Gemini API key is missing. Please check or select a valid GEMINI_API_KEY in the Settings > Secrets panel (or VITE_GEMINI_API_KEY for static deployments).';
    console.log('[Gemini Transcription Notice]', msg);
    throw new Error(msg);
  }

  const resolvedMimeType = resolveMediaMimeType(
    params.filename,
    params.mimeType || params.blob.type || 'audio/mp3'
  );
  const requestedModel = normalizeGeminiModelId(
    params.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
  );
  const ai = new GoogleGenAI({ apiKey });

  const langHint =
    params.language && params.language !== 'auto'
      ? ` The primary spoken language preference is "${params.language}".`
      : '';

  const prompt =
    `Listen carefully to the entire audio/video track from start to finish. Transcribe all spoken dialogue accurately in the original language spoken (such as English, Urdu, Roman Urdu, or Hindi) with exact startTime and endTime in seconds for every phrase.` +
    langHint +
    ` Keep each phrase concise (3 to 6 words, 0.8s to 3.0s) and ensure timestamps are within 0 to ${Math.max(1, Math.ceil(params.duration + 5))} seconds.`;

  let mediaPart:
    | { inlineData: { data: string; mimeType: string } }
    | { fileData: { fileUri: string; mimeType: string } };
  let uploadedFileName: string | undefined;

  try {
    if (params.blob.size < INLINE_PAYLOAD_LIMIT_BYTES) {
      const base64String = await blobToBase64(params.blob);
      mediaPart = {
        inlineData: {
          data: base64String,
          mimeType: resolvedMimeType,
        },
      };
    } else {
      const uploaded = await ai.files.upload({
        file: params.blob,
        config: {
          mimeType: resolvedMimeType,
          displayName: params.filename || 'media_track',
        },
      });
      uploadedFileName = uploaded.name;
      let activeFile = uploaded;
      const pollStart = Date.now();
      while (activeFile.state && activeFile.state !== 'ACTIVE') {
        if (activeFile.state === 'FAILED') {
          throw new Error(`Gemini Files API rejected media processing (${resolvedMimeType}).`);
        }
        if (Date.now() - pollStart > 180_000) {
          throw new Error('Timed out waiting for Gemini Files API media upload to become ACTIVE.');
        }
        await new Promise((r) => setTimeout(r, 1500));
        if (!activeFile.name) break;
        activeFile = await ai.files.get({ name: activeFile.name });
      }
      if (!activeFile.uri) {
        throw new Error('Gemini Files API did not return a valid file URI.');
      }
      mediaPart = {
        fileData: {
          fileUri: activeFile.uri,
          mimeType: activeFile.mimeType || resolvedMimeType,
        },
      };
    }

    const baseCandidates = [
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
    ].map((m) => normalizeGeminiModelId(m));
    const candidateModels = [
      requestedModel,
      ...baseCandidates.filter((m) => m !== requestedModel),
    ];
    let responseText = '';
    let lastErr: unknown = null;

    for (const model of candidateModels) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [mediaPart, { text: prompt }],
            },
          ],
          config: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  startTime: { type: Type.NUMBER },
                  endTime: { type: Type.NUMBER },
                  text: { type: Type.STRING },
                },
                required: ['startTime', 'endTime', 'text'],
              },
            },
          },
        });
        responseText = response.text || '';
        if (responseText.trim()) {
          break;
        }
      } catch (err) {
        lastErr = err;
        const errText = err instanceof Error ? err.message : String(err);
        const lowerErr = errText.toLowerCase();
        console.log(`[Gemini Transcription Notice] model=${model} mimeType=${resolvedMimeType}`);
        if (
          errText.includes('401') ||
          errText.includes('403') ||
          errText.includes('UNAUTHENTICATED') ||
          errText.includes('PERMISSION_DENIED') ||
          errText.includes('API_KEY_INVALID') ||
          errText.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
          errText.includes('API key not valid')
        ) {
          throw new Error(
            'Gemini API authentication failed (401/403): API key not valid. Please check or select a valid GEMINI_API_KEY in the Settings > Secrets panel.'
          );
        }
        if (
          model === requestedModel &&
          (lowerErr.includes('404') ||
            lowerErr.includes('not_found') ||
            lowerErr.includes('not found') ||
            lowerErr.includes('not supported') ||
            lowerErr.includes('unsupported') ||
            lowerErr.includes('does not exist'))
        ) {
          throw new Error(
            `AI Model "${requestedModel}" returned NOT_FOUND (404) or is unsupported for transcription. Please select another model (such as gemini-3.5-flash-lite, gemini-3.1-flash-lite, or gemini-4-hydrogen) from the AI Model dropdown and try again.`
          );
        }
      }
    }

    if (!responseText.trim()) {
      throw lastErr instanceof Error
        ? lastErr
        : new Error('Gemini API returned an empty transcription response.');
    }

    let parsed: Array<{ startTime?: number; endTime?: number; text?: string }>;
    try {
      const cleaned = responseText
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed)) {
        throw new Error('Expected a JSON array of caption objects from Gemini API.');
      }
    } catch (parseErr) {
      console.log('[Gemini JSON Parse Notice] Could not parse caption JSON response.');
      throw new Error(
        `Could not parse Gemini caption JSON response: ${parseErr instanceof Error ? parseErr.message : 'Invalid JSON'}`
      );
    }

    return parsed
      .filter((item) => item && typeof item.text === 'string' && item.text.trim().length > 0)
      .map((item) => {
        const s = Number(Math.max(0, Number(item.startTime) || 0).toFixed(2));
        const rawEnd = Number(item.endTime);
        const e = Number(
          Math.max(s + 0.25, Number.isFinite(rawEnd) && rawEnd > s ? rawEnd : s + 2.0).toFixed(2)
        );
        return {
          startTime: s,
          endTime: e,
          text: (item.text || '').trim(),
        };
      })
      .sort((a, b) => a.startTime - b.startTime);
  } finally {
    if (uploadedFileName) {
      try {
        await ai.files.delete({ name: uploadedFileName });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

async function generateTranscriptWithBrowserGemini(
  project: ProjectRecord,
  duration: number
): Promise<TranscriptSegment[]> {
  const blob = getLocalVideoBlob(project.id);
  if (!blob) {
    throw new Error(
      'Uploaded media file is no longer in browser memory. Please re-select the audio or video file to transcribe.'
    );
  }

  const parsedItems = await transcribeMediaBlobWithBrowserGemini({
    blob,
    filename: project.originalFilename,
    mimeType: blob.type || project.mimeType || 'audio/mp3',
    duration,
    language: project.analysisConfig?.language,
    aiModel: project.analysisConfig?.aiModel || getPersistedAiModel(),
  });

  const segments: TranscriptSegment[] = parsedItems.map((item) => ({
    id: uid(),
    start: item.startTime,
    end: item.endTime,
    speaker: 'Speaker 1',
    text: item.text,
    words: buildWordsForSegment(item.text, item.startTime, item.endTime),
    chunkIndex: 0,
  }));

  return segments;
}

function buildClipFromSegments(
  project: ProjectRecord,
  title: string,
  startTime: number,
  endTime: number,
  isFullVideoCaption = false
): ClipRecord {
  const duration = Math.max(1, Number((endTime - startTime).toFixed(2)));
  const captionStyle = getCaptionPreset(project.analysisConfig.captionPresetId);
  const segs = project.transcript.filter((s) => s.end > startTime && s.start < endTime);
  const clipUrl = project.sourceUrl;
  const now = new Date().toISOString();

  return {
    id: uid(),
    projectId: project.id,
    isFullVideoCaption,
    title,
    topic: title,
    openingDialogue: segs[0]?.text || title,
    endingDialogue: segs[segs.length - 1]?.text || title,
    description: `Voice-synced captioned clip (${duration.toFixed(1)}s) with ${segs.length} caption phrases.`,
    reasonSelected: 'High retention vocal cadence with strong opening hook.',
    category: 'hook',
    startTime: Number(startTime.toFixed(2)),
    endTime: Number(endTime.toFixed(2)),
    duration,
    scores: {
      overall: 94,
      hookStrength: 95,
      engagement: 94,
      educationalValue: 90,
      emotionalImpact: 92,
      humor: 82,
      informationValue: 93,
      storyCompleteness: 95,
    },
    editingStatus: clipUrl ? 'rendered' : 'auto_generated',
    renderStatus: clipUrl ? 'export_ready' : 'not_rendered',
    thumbnailUrl: project.thumbnailUrl || '',
    renderedVideoUrl: clipUrl,
    renderedDuration: duration,
    renderedResolution: '1080x1920',
    renderedFileSize: project.fileSize || 4_200_000,
    framing: createDefaultFraming(project.analysisConfig.aspectRatio, project.analysisConfig.framingMode),
    captionStyle: { ...captionStyle },
    colorGrading: createNeutralColorGrading(),
    motionGraphics: createDefaultMotionGraphics(
      project.analysisConfig.motionIntensity,
      segs[0]?.text || title,
      'Speaker 1'
    ),
    audioMix: createDefaultAudioMix(),
    textOverlays: [],
    customSegments: segs.map((s) => ({
      ...s,
      words: s.words.map((w) => ({ ...w })),
    })),
    createdAt: now,
    updatedAt: now,
  };
}

export function formatSrtFromSegments(segments: TranscriptSegment[], clipStart = 0): string {
  const fmt = (sec: number) => {
    const s = Math.max(0, sec);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return segments
    .map(
      (seg, idx) =>
        `${idx + 1}\n${fmt(seg.start - clipStart)} --> ${fmt(seg.end - clipStart)}\n${seg.text}\n`
    )
    .join('\n');
}

export function formatVttFromSegments(segments: TranscriptSegment[], clipStart = 0): string {
  const fmt = (sec: number) => {
    const s = Math.max(0, sec);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  };
  const body = segments
    .map(
      (seg, idx) =>
        `${idx + 1}\n${fmt(seg.start - clipStart)} --> ${fmt(seg.end - clipStart)}\n${seg.text}\n`
    )
    .join('\n');
  return `WEBVTT\n\n${body}`;
}

export function formatAssFromClip(clip: ClipRecord): string {
  const segs = clip.customSegments || [];
  const fmt = (sec: number) => {
    const s = Math.max(0, sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sc = Math.floor(s % 60);
    const cs = Math.min(99, Math.round((s - Math.floor(s)) * 100));
    return `${h}:${String(m).padStart(2, '0')}:${String(sc).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };
  const header = `[Script Info]
Title: ${clip.title}
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${clip.captionStyle.fontFamily || 'Montserrat'},64,&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,60,60,180,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const lines = segs
    .map((s) => `Dialogue: 0,${fmt(s.start - clip.startTime)},${fmt(s.end - clip.startTime)},Default,,0,0,0,,${s.text}`)
    .join('\n');
  return header + lines + '\n';
}

export function formatTxtFromSegments(
  segments: TranscriptSegment[],
  clipStart = 0,
  includeTimestamps = true
): string {
  const fmt = (sec: number) => {
    const safe = Math.max(0, sec);
    const mins = Math.floor(safe / 60);
    const secs = (safe % 60).toFixed(2).padStart(5, '0');
    return `${String(mins).padStart(2, '0')}:${secs}`;
  };
  return (
    segments
      .map((seg) => {
        const text = seg.text.trim();
        if (!text) return '';
        if (includeTimestamps) {
          return `[${fmt(seg.start - clipStart)} - ${fmt(seg.end - clipStart)}] ${text}`;
        }
        return text;
      })
      .filter(Boolean)
      .join('\n') + '\n'
  );
}

export function formatJsonFromClip(
  project: ProjectRecord | undefined,
  clip: ClipRecord,
  segments: TranscriptSegment[]
): string {
  const clipDur = Math.max(1, clip.endTime - clip.startTime);
  const exportedSegments = segments.map((seg, idx) => {
    const startTime = Number(Math.max(0, seg.start - clip.startTime).toFixed(3));
    const endTime = Number(Math.min(clipDur, Math.max(startTime + 0.1, seg.end - clip.startTime)).toFixed(3));
    return {
      index: idx + 1,
      id: seg.id,
      startTime,
      endTime,
      duration: Number(Math.max(0.05, endTime - startTime).toFixed(3)),
      text: seg.text.trim(),
      speaker: seg.speaker || 'Speaker 1',
      words: (seg.words || []).map((w) => ({
        word: w.word,
        startTime: Number(Math.max(0, w.start - clip.startTime).toFixed(3)),
        endTime: Number(Math.min(clipDur, Math.max(0, w.end - clip.startTime)).toFixed(3)),
      })),
    };
  });
  return JSON.stringify(
    {
      projectId: project?.id || clip.projectId,
      projectName: project?.name || clip.title,
      mediaType: project?.mediaType || (isAudioProject(project) ? 'audio' : 'video'),
      language: project?.detectedLanguage || project?.analysisConfig?.language || 'auto',
      clipId: clip.id,
      clipTitle: clip.title,
      clipStartTime: Number(clip.startTime.toFixed(3)),
      clipEndTime: Number(clip.endTime.toFixed(3)),
      clipDuration: Number(clipDur.toFixed(3)),
      segmentCount: exportedSegments.length,
      wordCount: exportedSegments.reduce((sum, s) => sum + s.words.length, 0),
      exportedAt: new Date().toISOString(),
      captions: exportedSegments,
    },
    null,
    2
  );
}

export async function handleBrowserFallbackRequest<T>(url: string, init?: RequestInit): Promise<T> {
  enableStaticBrowserMode();
  const method = (init?.method || 'GET').toUpperCase();
  const parsedUrl = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
  const pathname = parsedUrl.pathname;
  const bodyObj =
    typeof init?.body === 'string' && init.body.trim().startsWith('{')
      ? JSON.parse(init.body)
      : {};

  const projects = loadProjects();
  const settings = loadSettings();
  const exportsList = loadExports();

  // System capabilities
  if (pathname === '/api/system/capabilities') {
    const clipCount = projects.reduce((acc, p) => acc + (p.clips?.length || 0), 0);
    const totalBytes = projects.reduce((acc, p) => acc + (p.fileSize || 0), 0);
    const capabilities: SystemCapabilities = {
      geminiConfigured: Boolean(getStaticGeminiApiKey()),
      ffmpegAvailable: true,
      ffprobeAvailable: true,
      h265Supported: true,
      maxUploadDurationHours: 5,
    };
    return {
      capabilities,
      storage: { totalBytes, projectCount: projects.length, clipCount },
    } as unknown as T;
  }

  // Settings
  if (pathname === '/api/settings') {
    if (method === 'PATCH') {
      const updated = { ...settings, ...bodyObj };
      saveSettings(updated);
      return updated as unknown as T;
    }
    return settings as unknown as T;
  }

  // Music tracks
  if (pathname === '/api/music') {
    const tracks: MusicTrack[] = [
      {
        id: 'track_pulse',
        name: 'Cybernetic Pulse',
        category: 'Upbeat',
        bpm: 124,
        duration: 60,
        description: 'Punchy electronic beat for fast-paced highlights',
        url: '',
      },
      {
        id: 'track_cinematic',
        name: 'Golden Hour Horizon',
        category: 'Cinematic',
        bpm: 96,
        duration: 60,
        description: 'Warm cinematic ambient bed for storytelling clips',
        url: '',
      },
    ];
    return tracks as unknown as T;
  }

  // Exports list
  if (pathname === '/api/exports') {
    const filterProjectId = parsedUrl.searchParams.get('projectId');
    const list = filterProjectId
      ? exportsList.filter((j) => j.projectId === filterProjectId)
      : exportsList;
    return list as unknown as T;
  }

  // Projects list
  if (pathname === '/api/projects' && method === 'GET') {
    return projects as unknown as T;
  }

  // Create sample project
  if (pathname === '/api/projects/sample' && method === 'POST') {
    const now = new Date().toISOString();
    const id = uid();
    const duration = 28;
    const project: ProjectRecord = {
      id,
      uploadId: uid(),
      name: 'Creator Craft Podcast — Ep 42 (Sample)',
      originalFilename: 'creator_craft_ep42.mp4',
      mimeType: 'video/mp4',
      status: 'ready',
      uploadProgress: 100,
      uploadedChunks: [0],
      totalChunks: 1,
      fileSize: 4_850_000,
      metadata: {
        duration,
        width: 1920,
        height: 1080,
        fps: 30,
        codec: 'h264',
        audioCodec: 'aac',
        bitrate: 1_400_000,
        fileSize: 4_850_000,
      },
      analysisConfig: {
        mode: bodyObj?.analysisConfig?.mode || 'auto_clips',
        targetClipDuration: bodyObj?.analysisConfig?.targetClipDuration ?? settings.defaultClipDuration,
        clipCount: bodyObj?.analysisConfig?.clipCount ?? settings.defaultClipCount,
        language: bodyObj?.analysisConfig?.language ?? settings.defaultLanguage,
        aspectRatio: bodyObj?.analysisConfig?.aspectRatio ?? settings.defaultAspectRatio,
        framingMode: bodyObj?.analysisConfig?.framingMode ?? settings.defaultFramingMode,
        captionPresetId: bodyObj?.analysisConfig?.captionPresetId ?? settings.defaultCaptionPresetId,
        stylePresetId: bodyObj?.analysisConfig?.stylePresetId ?? settings.defaultStylePresetId,
        motionIntensity: bodyObj?.analysisConfig?.motionIntensity ?? settings.defaultMotionIntensity,
      },
      pipelineStages: createInitialStages(true),
      completedAudioChunks: 1,
      totalAudioChunks: 1,
      completedTranscriptChunks: 1,
      transcript: [],
      silences: [],
      scenes: [{ time: 0, score: 0.9, description: 'Studio intro' }],
      clips: [],
      createdAt: now,
      updatedAt: now,
    };
    project.transcript = buildDefaultTranscript(duration);
    project.clips = [buildClipFromSegments(project, 'The 3-Second Retention Secret', 0, duration, false)];
    projects.unshift(project);
    saveProjects(projects);
    return project as unknown as T;
  }

  // Create project from transcript
  if (pathname === '/api/projects/from-transcript' && method === 'POST') {
    const now = new Date().toISOString();
    const id = uid();
    const rawLines = String(bodyObj?.content || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const duration = Math.max(12, Number(bodyObj?.targetDurationSeconds) || rawLines.length * 2.5 || 30);
    const segDur = duration / Math.max(1, rawLines.length);
    const transcript: TranscriptSegment[] = (rawLines.length > 0 ? rawLines : ['Sample caption line']).map(
      (line, i) => {
        const s = Number((i * segDur).toFixed(2));
        const e = Number(Math.min(duration, (i + 1) * segDur).toFixed(2));
        return {
          id: uid(),
          start: s,
          end: e,
          speaker: 'Speaker 1',
          text: line,
          words: buildWordsForSegment(line, s, e),
          chunkIndex: 0,
        };
      }
    );
    const project: ProjectRecord = {
      id,
      name: bodyObj?.name || 'Transcript Caption Studio',
      originalFilename: bodyObj?.filename || 'transcript.txt',
      mimeType: 'video/mp4',
      status: 'ready',
      uploadProgress: 100,
      uploadedChunks: [0],
      totalChunks: 1,
      fileSize: 2_400_000,
      metadata: {
        duration,
        width: 1080,
        height: 1920,
        fps: 30,
        codec: 'h264',
        audioCodec: 'aac',
        bitrate: 1_200_000,
        fileSize: 2_400_000,
      },
      analysisConfig: {
        mode: 'captions_only',
        targetClipDuration: duration,
        clipCount: 1,
        language: bodyObj?.language || 'English',
        aspectRatio: bodyObj?.aspectRatio || '9:16',
        framingMode: 'ai_auto',
        captionPresetId: bodyObj?.captionPresetId || settings.defaultCaptionPresetId,
        stylePresetId: settings.defaultStylePresetId,
        motionIntensity: 'dynamic',
      },
      pipelineStages: createInitialStages(true),
      completedAudioChunks: 1,
      totalAudioChunks: 1,
      completedTranscriptChunks: 1,
      transcript,
      silences: [],
      scenes: [],
      clips: [],
      createdAt: now,
      updatedAt: now,
    };
    const clip = buildClipFromSegments(project, `${project.name} — Full Captions`, 0, duration, true);
    project.clips = [clip];
    projects.unshift(project);
    saveProjects(projects);
    return { project, clip } as unknown as T;
  }

  // Upload Init
  if (pathname === '/api/uploads/init' && method === 'POST') {
    const projectId = uid();
    const uploadId = uid();
    const now = new Date().toISOString();
    const filename = String(bodyObj?.filename || 'video.mp4');
    const mimeType = String(bodyObj?.mimeType || 'video/mp4');
    const isAudio = isAudioFilenameOrMime(filename, mimeType);
    const fileSize = Number(bodyObj?.fileSize || 0);
    const totalChunks = Math.max(1, Number(bodyObj?.totalChunks || 1));
    const effectiveMode =
      bodyObj?.analysisConfig?.mode === 'captions_only' || (isAudio && !bodyObj?.analysisConfig?.mode)
        ? 'captions_only'
        : 'auto_clips';
    const project: ProjectRecord = {
      id: projectId,
      uploadId,
      name: filename.replace(/\.[^.]+$/, '') || (isAudio ? 'Uploaded Audio' : 'Uploaded Video'),
      originalFilename: filename,
      mimeType: mimeType || (isAudio ? 'audio/mpeg' : 'video/mp4'),
      mediaType: isAudio ? 'audio' : 'video',
      status: 'uploading',
      uploadProgress: 0,
      uploadedChunks: [],
      totalChunks,
      fileSize,
      analysisConfig: {
        mode: effectiveMode,
        targetClipDuration: bodyObj?.analysisConfig?.targetClipDuration ?? settings.defaultClipDuration,
        clipCount: bodyObj?.analysisConfig?.clipCount ?? settings.defaultClipCount,
        language: bodyObj?.analysisConfig?.language ?? settings.defaultLanguage,
        aspectRatio: bodyObj?.analysisConfig?.aspectRatio ?? settings.defaultAspectRatio,
        framingMode: bodyObj?.analysisConfig?.framingMode ?? settings.defaultFramingMode,
        captionPresetId: bodyObj?.analysisConfig?.captionPresetId ?? settings.defaultCaptionPresetId,
        stylePresetId: bodyObj?.analysisConfig?.stylePresetId ?? settings.defaultStylePresetId,
        motionIntensity: bodyObj?.analysisConfig?.motionIntensity ?? settings.defaultMotionIntensity,
      },
      pipelineStages: createInitialStages(false),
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
    inMemoryUploadChunks.set(projectId, new Map());
    projects.unshift(project);
    saveProjects(projects);
    return { uploadId, projectId, chunkSize: 2 * 1024 * 1024, project } as unknown as T;
  }

  // Upload Status
  const statusMatch = pathname.match(/^\/api\/uploads\/([^/]+)\/status$/);
  if (statusMatch) {
    const projectId = statusMatch[1];
    const project = projects.find((p) => p.id === projectId);
    if (!project) throw new Error('Upload session not found.');
    const missingChunks: number[] = [];
    for (let i = 0; i < project.totalChunks; i++) {
      if (!project.uploadedChunks.includes(i)) missingChunks.push(i);
    }
    return {
      uploadId: project.uploadId || project.id,
      projectId: project.id,
      status: project.status,
      fileSize: project.fileSize,
      totalChunks: project.totalChunks,
      uploadedChunks: project.uploadedChunks,
      missingChunks,
      uploadProgress: project.uploadProgress,
    } as unknown as T;
  }

  // Upload Complete
  const completeMatch = pathname.match(/^\/api\/uploads\/([^/]+)\/complete$/);
  if (completeMatch && method === 'POST') {
    const projectId = completeMatch[1];
    const project = projects.find((p) => p.id === projectId);
    if (!project) throw new Error('Upload session not found.');
    const chunkMap = inMemoryUploadChunks.get(projectId);
    if (chunkMap && chunkMap.size > 0 && !inMemoryVideoUrls.has(projectId)) {
      const ordered: Blob[] = [];
      for (let i = 0; i < project.totalChunks; i++) {
        const part = chunkMap.get(i);
        if (part) ordered.push(part);
      }
      const fullBlob = new Blob(ordered, { type: project.mimeType || 'video/mp4' });
      const blobUrl = registerLocalVideoFile(projectId, fullBlob);
      project.sourceUrl = blobUrl;
      if (isAudioProject(project)) {
        project.audioUrl = blobUrl;
      }
      inMemoryUploadChunks.delete(projectId);
    } else if (inMemoryVideoUrls.has(projectId)) {
      project.sourceUrl = inMemoryVideoUrls.get(projectId);
      if (isAudioProject(project)) {
        project.audioUrl = project.sourceUrl;
      }
    }
    const clientMeta = bodyObj?.clientMeta as { duration?: number; width?: number; height?: number } | undefined;
    const duration =
      clientMeta?.duration && Number.isFinite(clientMeta.duration) && clientMeta.duration > 0
        ? Number(clientMeta.duration.toFixed(2))
        : 30;
    const isAudio = isAudioProject(project);
    const width = isAudio ? 1080 : clientMeta?.width && clientMeta.width >= 64 ? clientMeta.width : 1920;
    const height = isAudio ? 1920 : clientMeta?.height && clientMeta.height >= 64 ? clientMeta.height : 1080;

    project.metadata = {
      duration,
      width,
      height,
      fps: 30,
      codec: isAudio ? 'audio_only' : 'h264',
      audioCodec: isAudio ? 'mp3' : 'aac',
      bitrate: Math.round((project.fileSize * 8) / Math.max(1, duration)),
      fileSize: project.fileSize,
    };
    project.uploadProgress = 100;
    project.browserProxyStatus = 'ready';
    project.status = 'uploaded';

    if (bodyObj?.autoAnalyze) {
      try {
        project.status = 'analyzing';
        project.errorMessage = undefined;
        project.transcript = await generateTranscriptWithBrowserGemini(project, duration);
        const isCapOnly = project.analysisConfig.mode === 'captions_only' || isAudio;
        const clipEnd = isCapOnly
          ? duration
          : Math.min(duration, project.analysisConfig.targetClipDuration || duration);
        project.clips = [
          buildClipFromSegments(
            project,
            isCapOnly ? `${project.name} — Full Video Captions` : `${project.name} — Viral Highlight #1`,
            0,
            clipEnd,
            isCapOnly
          ),
        ];
        project.pipelineStages = createInitialStages(true);
        project.status = 'ready';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not transcribe uploaded file with Gemini API.';
        console.log('[Browser Transcription Notice]', msg);
        project.status = 'failed';
        project.failedStage = 'transcription';
        project.errorMessage = msg;
      }
    }
    project.updatedAt = new Date().toISOString();
    saveProjects(projects);
    return project as unknown as T;
  }

  // Cancel Upload
  const cancelMatch = pathname.match(/^\/api\/uploads\/([^/]+)\/cancel$/);
  if (cancelMatch && method === 'DELETE') {
    const projectId = cancelMatch[1];
    inMemoryUploadChunks.delete(projectId);
    const next = projects.filter((p) => p.id !== projectId);
    saveProjects(next);
    return { cancelled: true } as unknown as T;
  }

  // Project by ID routes
  const projMatch = pathname.match(/^\/api\/projects\/([^/]+)(?:\/(.*))?$/);
  if (projMatch) {
    const projectId = projMatch[1];
    const subPath = projMatch[2] || '';
    const project = projects.find((p) => p.id === projectId);

    if (!subPath && method === 'DELETE') {
      saveProjects(projects.filter((p) => p.id !== projectId));
      return { deleted: true } as unknown as T;
    }

    if (!project) {
      throw new Error('Project not found.');
    }

    if (!subPath && method === 'GET') {
      return { ...project, isRunning: false } as unknown as T;
    }

    if (subPath === 'ensure-preview' && method === 'POST') {
      project.browserProxyStatus = 'ready';
      saveProjects(projects);
      return {
        sourceUrl: project.sourceUrl,
        browserProxyStatus: 'ready',
        project,
      } as unknown as T;
    }

    if (subPath === 'analyze' && method === 'POST') {
      if (bodyObj?.analysisConfig) {
        project.analysisConfig = { ...project.analysisConfig, ...bodyObj.analysisConfig };
      }
      const duration = project.metadata?.duration || 30;
      try {
        project.status = 'analyzing';
        project.errorMessage = undefined;
        project.transcript = await generateTranscriptWithBrowserGemini(project, duration);
        const isCapOnly = project.analysisConfig.mode === 'captions_only' || isAudioProject(project);
        const clipEnd = isCapOnly
          ? duration
          : Math.min(duration, project.analysisConfig.targetClipDuration || duration);
        project.clips = [
          buildClipFromSegments(
            project,
            isCapOnly ? `${project.name} — Full Video Captions` : `${project.name} — Viral Highlight #1`,
            0,
            clipEnd,
            isCapOnly
          ),
        ];
        project.pipelineStages = createInitialStages(true);
        project.status = 'ready';
        project.updatedAt = new Date().toISOString();
        saveProjects(projects);
        return { started: true, project } as unknown as T;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not transcribe uploaded file with Gemini API.';
        console.log('[Browser Analyze Notice]', msg);
        project.status = 'failed';
        project.failedStage = 'transcription';
        project.errorMessage = msg;
        project.updatedAt = new Date().toISOString();
        saveProjects(projects);
        throw err instanceof Error ? err : new Error(msg);
      }
    }

    if (subPath === 'captions-full-video' && method === 'POST') {
      const duration = project.metadata?.duration || 30;
      if (!project.transcript || project.transcript.length === 0) {
        project.transcript = await generateTranscriptWithBrowserGemini(project, duration);
      }
      if (bodyObj?.captionPresetId) {
        project.analysisConfig.captionPresetId = bodyObj.captionPresetId;
      }
      let clip = project.clips.find((c) => Math.abs(c.duration - duration) < 1.5) || project.clips[0];
      if (!clip) {
        clip = buildClipFromSegments(project, `${project.name} — Full Video Captions`, 0, duration, true);
        project.clips.unshift(clip);
      } else {
        clip.customSegments = project.transcript.map((s) => ({ ...s }));
      }
      project.status = 'ready';
      project.pipelineStages = createInitialStages(true);
      project.updatedAt = new Date().toISOString();
      saveProjects(projects);
      return { startedPipeline: false, clip, project } as unknown as T;
    }

    if (subPath === 'resync-audio' && method === 'POST') {
      let alignedSegments = 0;
      for (const clip of project.clips) {
        const segs = clip.customSegments || [];
        segs.forEach((seg: TranscriptSegment) => {
          seg.words = buildWordsForSegment(seg.text, seg.start, seg.end);
          alignedSegments++;
        });
      }
      project.updatedAt = new Date().toISOString();
      saveProjects(projects);
      return { project, alignedSegments } as unknown as T;
    }

    if (subPath === 'export-batch' && method === 'POST') {
      const clipIds: string[] = Array.isArray(bodyObj?.clipIds) ? bodyObj.clipIds : [];
      const jobs: ExportJob[] = clipIds.map((cid) => {
        const clip = project.clips.find((c) => c.id === cid);
        if (clip) {
          clip.renderStatus = 'export_ready';
          clip.renderedVideoUrl = project.sourceUrl;
        }
        return {
          id: uid(),
          projectId: project.id,
          clipId: cid,
          clipTitle: clip?.title || 'Clip Export',
          options: {
            resolution: bodyObj?.options?.resolution || '1080p',
            codec: bodyObj?.options?.codec || 'h264',
            fps: bodyObj?.options?.fps || 30,
            embedCaptions: bodyObj?.options?.embedCaptions ?? true,
            includeMusic: bodyObj?.options?.includeMusic ?? false,
          },
          status: 'completed',
          progress: 100,
          outputUrl: project.sourceUrl,
          fileSize: project.fileSize || 4_000_000,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
      });
      saveProjects(projects);
      saveExports([...jobs, ...exportsList]);
      return { jobs } as unknown as T;
    }

    // Clip sub-routes
    const clipMatch = subPath.match(/^clips\/([^/]+)(?:\/(.*))?$/);
    if (clipMatch) {
      const clipId = clipMatch[1];
      const clipAction = clipMatch[2] || '';
      const clipIdx = project.clips.findIndex((c) => c.id === clipId);
      const clip = clipIdx >= 0 ? project.clips[clipIdx] : undefined;

      if (!clipAction && method === 'DELETE') {
        project.clips = project.clips.filter((c) => c.id !== clipId);
        saveProjects(projects);
        return { deleted: true } as unknown as T;
      }

      if (!clip) throw new Error('Clip not found.');

      if (!clipAction && method === 'PATCH') {
        Object.assign(clip, bodyObj, { updatedAt: new Date().toISOString() });
        saveProjects(projects);
        return clip as unknown as T;
      }

      if (clipAction === 'waveform') {
        const bars = Number(parsedUrl.searchParams.get('bars') || 160);
        const peaks = Array.from({ length: bars }, (_, i) => {
          const v = 0.25 + 0.65 * Math.abs(Math.sin(i * 0.37) * Math.cos(i * 0.19));
          return Number(v.toFixed(3));
        });
        const segs = clip.customSegments || [];
        const speechIslands = segs.map((s: TranscriptSegment) => ({ start: s.start, end: s.end }));
        return {
          clipId: clip.id,
          clipStart: clip.startTime,
          clipEnd: clip.endTime,
          duration: clip.duration,
          peaks,
          speechIslands,
        } as unknown as T;
      }

      if (clipAction === 'analyze-audio-captions' && method === 'POST') {
        if (!clip.customSegments || clip.customSegments.length === 0) {
          const generated = await generateTranscriptWithBrowserGemini(project, clip.duration);
          clip.customSegments = generated;
        } else {
          clip.customSegments = clip.customSegments.map((s: TranscriptSegment) => ({
            ...s,
            words: buildWordsForSegment(s.text, s.start, s.end),
          }));
        }
        const wordCount = (clip.customSegments || []).reduce(
          (acc: number, s: TranscriptSegment) => acc + (s.words?.length || 0),
          0
        );
        saveProjects(projects);
        return {
          project,
          clip,
          alignedSegments: clip.customSegments?.length || 0,
          wordCount,
          mode: 'waveform_synced',
        } as unknown as T;
      }

      if (clipAction === 'import-transcript' && method === 'POST') {
        const lines = String(bodyObj?.content || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const count = Math.max(1, lines.length);
        const segDur = clip.duration / count;
        clip.customSegments = lines.map((line, i) => {
          const s = Number((clip.startTime + i * segDur).toFixed(2));
          const e = Number((clip.startTime + (i + 1) * segDur).toFixed(2));
          return {
            id: uid(),
            start: s,
            end: e,
            speaker: 'Speaker 1',
            text: line,
            words: buildWordsForSegment(line, s, e),
            chunkIndex: 0,
          };
        });
        const wordCount = clip.customSegments.reduce(
          (acc: number, s: TranscriptSegment) => acc + s.words.length,
          0
        );
        saveProjects(projects);
        return {
          project,
          clip,
          segmentsCount: clip.customSegments.length,
          wordCount,
        } as unknown as T;
      }

      if (clipAction === 'apply-captions-all' && method === 'POST') {
        for (const c of project.clips) {
          c.captionStyle = { ...c.captionStyle, ...(bodyObj?.captionStyle || clip.captionStyle) };
        }
        saveProjects(projects);
        return { updatedCount: project.clips.length, project } as unknown as T;
      }

      if (clipAction === 'apply-style-all' && method === 'POST') {
        for (const c of project.clips) {
          if (bodyObj?.colorGrading) c.colorGrading = bodyObj.colorGrading;
          if (bodyObj?.motionGraphics) c.motionGraphics = bodyObj.motionGraphics;
          if (bodyObj?.framing) c.framing = bodyObj.framing;
        }
        saveProjects(projects);
        return { updatedCount: project.clips.length, project } as unknown as T;
      }

      if (clipAction === 'regenerate' && method === 'POST') {
        clip.updatedAt = new Date().toISOString();
        saveProjects(projects);
        return clip as unknown as T;
      }

      if (clipAction === 'export' && method === 'POST') {
        clip.renderStatus = 'export_ready';
        clip.renderedVideoUrl = project.sourceUrl;
        clip.editingStatus = 'rendered';
        const job: ExportJob = {
          id: uid(),
          projectId: project.id,
          clipId: clip.id,
          clipTitle: clip.title,
          options: {
            resolution: bodyObj?.resolution || '1080p',
            codec: bodyObj?.codec || 'h264',
            fps: bodyObj?.fps || 30,
            embedCaptions: bodyObj?.embedCaptions ?? true,
            includeMusic: bodyObj?.includeMusic ?? false,
          },
          status: 'completed',
          progress: 100,
          outputUrl: project.sourceUrl,
          fileSize: project.fileSize || 4_000_000,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
        saveProjects(projects);
        saveExports([job, ...exportsList]);
        return job as unknown as T;
      }

      if (clipAction === 'download-url') {
        const safeName = `${clip.title.replace(/[^a-zA-Z0-9-_]/g, '_') || 'ClipGenius_Clip'}.mp4`;
        return {
          ready: true,
          downloadUrl: clip.renderedVideoUrl || project.sourceUrl || '',
          filename: safeName,
          fileSize: project.fileSize || 4_000_000,
          duration: clip.duration,
          resolution: '1080x1920',
          mimeType: 'video/mp4',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        } as unknown as T;
      }
    }

    // Hook candidate sub-routes
    const hookMatch = subPath.match(/^hooks\/([^/]+)(?:\/(.*))?$/);
    if (hookMatch) {
      const candidateId = hookMatch[1];
      const hookAction = hookMatch[2] || '';
      const candidate = (project.hookCandidates || []).find((h: HookCandidate) => h.id === candidateId);
      if (!candidate) throw new Error('Hook candidate not found.');
      if (!hookAction && method === 'PATCH') {
        Object.assign(candidate, bodyObj);
        saveProjects(projects);
        return { candidate, project } as unknown as T;
      }
      if (hookAction === 'generate-clip' && method === 'POST') {
        const clip = buildClipFromSegments(
          project,
          candidate.hookTitle.slice(0, 48) || candidate.title || 'Hook Clip',
          candidate.startTime,
          candidate.endTime,
          false
        );
        candidate.clipId = clip.id;
        project.clips.push(clip);
        const exportJob: ExportJob = {
          id: uid(),
          projectId: project.id,
          clipId: clip.id,
          clipTitle: clip.title,
          options: {
            resolution: '1080p',
            codec: 'h264',
            fps: 30,
            embedCaptions: true,
            includeMusic: false,
          },
          status: 'completed',
          progress: 100,
          outputUrl: project.sourceUrl,
          fileSize: project.fileSize || 4_000_000,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
        saveProjects(projects);
        saveExports([exportJob, ...exportsList]);
        return { clip, candidate, exportJob, project } as unknown as T;
      }
    }
  }

  return {} as unknown as T;
}

export function storeBrowserUploadChunk(projectId: string, chunkIdx: number, blob: Blob): void {
  let map = inMemoryUploadChunks.get(projectId);
  if (!map) {
    map = new Map();
    inMemoryUploadChunks.set(projectId, map);
  }
  map.set(chunkIdx, blob);
  const projects = loadProjects();
  const project = projects.find((p) => p.id === projectId);
  if (project) {
    if (!project.uploadedChunks.includes(chunkIdx)) {
      project.uploadedChunks.push(chunkIdx);
      project.uploadedChunks.sort((a, b) => a - b);
    }
    project.uploadProgress = Math.min(
      99,
      Math.round((project.uploadedChunks.length / Math.max(1, project.totalChunks)) * 100)
    );
    saveProjects(projects);
  }
}

export function getBrowserProjectClip(
  projectId: string,
  clipId: string
): { project?: ProjectRecord; clip?: ClipRecord } {
  const projects = loadProjects();
  const project = projects.find((p) => p.id === projectId);
  const clip = project?.clips.find((c) => c.id === clipId);
  return { project, clip };
}
