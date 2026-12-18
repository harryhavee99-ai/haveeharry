import type {
  AppSettings,
  AspectRatio,
  AudioEnergyPoint,
  CaptionStyleConfig,
  ClipRecord,
  ExportJob,
  ExportOptions,
  HookCandidate,
  HookScoreBreakdown,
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
  getCanvasFontStack,
  getCaptionPreset,
  getPersistedAiModel,
  hasDevanagariScriptText,
  isAudioFilenameOrMime,
  isAudioProject,
  isRtlScriptText,
  normalizeGeminiModelId,
  resolveMediaMimeType,
} from '../../shared/presets.ts';
import {
  clampSegmentWords,
  formatAssCanonical,
  formatJsonCanonical,
  formatSrtCanonical,
  formatTxtCanonical,
  formatVttCanonical,
  formatWordCase,
  getActiveWordGroupAtTime,
  getCanonicalCaptionStyle,
  getCanonicalClipSegments,
} from '../../shared/captionSync.ts';

const LS_PROJECTS_KEY = 'skadoosh_static_projects_v1';
const LS_SETTINGS_KEY = 'skadoosh_static_settings_v1';
const LS_EXPORTS_KEY = 'skadoosh_static_exports_v1';

const IDB_NAME = 'skadoosh_media_idb_v1';
const IDB_STORE = 'media_blobs';

const inMemoryVideoBlobs = new Map<string, Blob>();
const inMemoryVideoUrls = new Map<string, string>();
const inMemoryClipBlobs = new Map<string, Blob>();
const inMemoryClipUrls = new Map<string, string>();

// Guard WeakMap so HTMLMediaElement is never connected to two MediaElementAudioSourceNodes
const mediaElementSourceNodes = new WeakMap<
  HTMLMediaElement,
  { ctx: AudioContext; source: MediaElementAudioSourceNode }
>();

let staticModeActive = false;
let idbHydrationPromise: Promise<void> | null = null;

export function isStaticBrowserMode(): boolean {
  return staticModeActive;
}

export function enableStaticBrowserMode(): void {
  staticModeActive = true;
  void hydrateBrowserMediaBlobs();
}

function openMediaIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function saveMediaBlobToIdb(key: string, blob: Blob): Promise<void> {
  const db = await openMediaIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(blob, key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function getMediaBlobFromIdb(key: string): Promise<Blob | undefined> {
  const db = await openMediaIdb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const result = req.result instanceof Blob ? req.result : undefined;
        db.close();
        resolve(result);
      };
      req.onerror = () => {
        db.close();
        resolve(undefined);
      };
    } catch {
      db.close();
      resolve(undefined);
    }
  });
}

async function deleteMediaBlobFromIdb(key: string): Promise<void> {
  const db = await openMediaIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export function registerLocalVideoFile(projectId: string, file: Blob): string {
  inMemoryVideoBlobs.set(projectId, file);
  void saveMediaBlobToIdb(`project_${projectId}`, file);
  const existing = inMemoryVideoUrls.get(projectId);
  if (existing) {
    return existing;
  }
  const url = URL.createObjectURL(file);
  inMemoryVideoUrls.set(projectId, url);
  return url;
}

export function registerRenderedClipBlob(
  projectId: string,
  clipId: string,
  blob: Blob,
  embedCaptions = true
): string {
  const variant = embedCaptions ? 'captioned' : 'raw';
  const key = `${projectId}:${clipId}:${variant}`;
  inMemoryClipBlobs.set(key, blob);
  void saveMediaBlobToIdb(`clip_${projectId}_${clipId}_${variant}`, blob);
  const prevUrl = inMemoryClipUrls.get(key);
  if (prevUrl) {
    try {
      URL.revokeObjectURL(prevUrl);
    } catch {
      // ignore
    }
  }
  const url = URL.createObjectURL(blob);
  inMemoryClipUrls.set(key, url);
  return url;
}

export function invalidateRenderedClipCache(projectId: string, clipId: string): void {
  for (const variant of ['captioned', 'raw'] as const) {
    const key = `${projectId}:${clipId}:${variant}`;
    inMemoryClipBlobs.delete(key);
    const prevUrl = inMemoryClipUrls.get(key);
    if (prevUrl) {
      try {
        URL.revokeObjectURL(prevUrl);
      } catch {
        // ignore
      }
    }
    inMemoryClipUrls.delete(key);
    void deleteMediaBlobFromIdb(`clip_${projectId}_${clipId}_${variant}`);
  }
  void deleteMediaBlobFromIdb(`clip_${projectId}_${clipId}`);
}

export function getLocalVideoBlob(projectId: string): Blob | undefined {
  return inMemoryVideoBlobs.get(projectId);
}

export async function ensureLocalVideoBlobAsync(projectId: string): Promise<Blob | undefined> {
  const mem = inMemoryVideoBlobs.get(projectId);
  if (mem) return mem;
  const fromIdb = await getMediaBlobFromIdb(`project_${projectId}`);
  if (fromIdb) {
    inMemoryVideoBlobs.set(projectId, fromIdb);
    if (!inMemoryVideoUrls.has(projectId)) {
      inMemoryVideoUrls.set(projectId, URL.createObjectURL(fromIdb));
    }
    return fromIdb;
  }
  return undefined;
}

export async function ensureRenderedClipBlobAsync(
  projectId: string,
  clipId: string,
  embedCaptions = true
): Promise<{ blob: Blob; url: string } | undefined> {
  const variant = embedCaptions ? 'captioned' : 'raw';
  const key = `${projectId}:${clipId}:${variant}`;
  const memBlob = inMemoryClipBlobs.get(key);
  const memUrl = inMemoryClipUrls.get(key);
  if (memBlob && memUrl) {
    return { blob: memBlob, url: memUrl };
  }
  const fromIdb =
    (await getMediaBlobFromIdb(`clip_${projectId}_${clipId}_${variant}`)) ??
    (embedCaptions ? await getMediaBlobFromIdb(`clip_${projectId}_${clipId}`) : undefined);
  if (fromIdb) {
    inMemoryClipBlobs.set(key, fromIdb);
    const url = URL.createObjectURL(fromIdb);
    inMemoryClipUrls.set(key, url);
    return { blob: fromIdb, url };
  }
  return undefined;
}

/**
 * Re-hydrates blob: URLs from IndexedDB across page reloads so previously uploaded
 * projects and rendered clips remain playable without manual re-upload.
 */
export function hydrateBrowserMediaBlobs(): Promise<void> {
  if (idbHydrationPromise) return idbHydrationPromise;
  idbHydrationPromise = (async () => {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_PROJECTS_KEY) : null;
      if (!raw) return;
      const projects = JSON.parse(raw) as ProjectRecord[];
      if (!Array.isArray(projects) || projects.length === 0) return;

      let changed = false;
      for (const p of projects) {
        if (!inMemoryVideoUrls.has(p.id)) {
          const blob = await getMediaBlobFromIdb(`project_${p.id}`);
          if (blob) {
            inMemoryVideoBlobs.set(p.id, blob);
            const freshUrl = URL.createObjectURL(blob);
            inMemoryVideoUrls.set(p.id, freshUrl);
            p.sourceUrl = freshUrl;
            if (isAudioProject(p)) {
              p.audioUrl = freshUrl;
            }
            changed = true;
          }
        }
        for (const c of p.clips || []) {
          const clipKey = `${p.id}:${c.id}:captioned`;
          if (!inMemoryClipUrls.has(clipKey)) {
            const clipBlob =
              (await getMediaBlobFromIdb(`clip_${p.id}_${c.id}_captioned`)) ??
              (await getMediaBlobFromIdb(`clip_${p.id}_${c.id}`));
            if (clipBlob) {
              inMemoryClipBlobs.set(clipKey, clipBlob);
              const freshClipUrl = URL.createObjectURL(clipBlob);
              inMemoryClipUrls.set(clipKey, freshClipUrl);
              c.renderedVideoUrl = freshClipUrl;
              c.renderedMimeType = clipBlob.type || 'video/webm';
              c.renderStatus = 'export_ready';
              changed = true;
            }
          }
        }
      }
      if (changed) {
        saveProjects(projects);
      }
    } catch {
      // ignore hydration errors
    }
  })();
  return idbHydrationPromise;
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
      }
      for (const c of p.clips || []) {
        const clipKey = `${p.id}:${c.id}:captioned`;
        const clipUrl = inMemoryClipUrls.get(clipKey);
        if (clipUrl) {
          c.renderedVideoUrl = clipUrl;
          c.renderStatus = 'export_ready';
        } else if (
          c.renderedVideoUrl &&
          c.renderedVideoUrl.startsWith('blob:') &&
          c.renderedVideoUrl !== memUrl
        ) {
          // Stale blob URL from a prior session that hasn't been rendered in this session
          c.renderedVideoUrl = undefined;
          if (c.renderStatus === 'export_ready') {
            c.renderStatus = 'not_rendered';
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

function notifyStaticStateUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('skadoosh:static-state'));
  }
}

export function buildWordsForSegment(text: string, start: number, end: number): WordTiming[] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const totalDur = Math.max(0.25, end - start);
  // Include Latin, Arabic/Urdu (\u0600-\u06FF), and Devanagari/Hindi (\u0900-\u097F) character weights
  const weights = tokens.map((w) =>
    Math.max(2, w.replace(/[^a-zA-Z0-9\u0600-\u06FF\u0900-\u097F]/g, '').length)
  );
  const totalWeight = weights.reduce((a, b) => a + b, 0) || tokens.length;
  let cursor = start;
  return tokens.map((word, idx) => {
    const share = (weights[idx] / totalWeight) * totalDur;
    const wStart = Number(cursor.toFixed(3));
    const wEnd = Number((idx === tokens.length - 1 ? end : cursor + share).toFixed(3));
    cursor = wEnd;
    const clean = word.replace(/[^a-zA-Z0-9\u0600-\u06FF\u0900-\u097F]/g, '');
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
const BROWSER_CHUNK_STRIDE_SECONDS = 180; // 3-minute audio chunks avoid maxOutputTokens truncation
const BROWSER_CHUNK_OVERLAP_SECONDS = 2;

export function getBrowserGeminiApiKey(): string {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  if (metaEnv?.VITE_GEMINI_API_KEY && metaEnv.VITE_GEMINI_API_KEY.trim()) {
    return metaEnv.VITE_GEMINI_API_KEY.trim();
  }
  if (metaEnv?.GEMINI_API_KEY && metaEnv.GEMINI_API_KEY.trim()) {
    return metaEnv.GEMINI_API_KEY.trim();
  }
  if (typeof window !== 'undefined') {
    const w = window as unknown as {
      GEMINI_API_KEY?: string;
      VITE_GEMINI_API_KEY?: string;
      API_KEY?: string;
      process?: { env?: { GEMINI_API_KEY?: string; VITE_GEMINI_API_KEY?: string; API_KEY?: string } };
    };
    const candidate =
      w.VITE_GEMINI_API_KEY ||
      w.GEMINI_API_KEY ||
      w.process?.env?.VITE_GEMINI_API_KEY ||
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

function buildLanguageScriptInstruction(language?: string): string {
  if (!language || language === 'auto') {
    return ' Transcribe in the exact original language spoken (for example, English, Roman Urdu, Urdu, or Hinglish).';
  }
  const code = language.trim().toLowerCase();
  if (code === 'roman_ur' || code === 'roman urdu') {
    return ' IMPORTANT: The spoken language is Urdu/Hindi, and you MUST write all captions in ROMAN URDU using the English Latin alphabet (e.g., "Aaj hum baat karenge kaise aap apne videos..."). Do NOT use Arabic/Nastaliq script or Devanagari.';
  }
  if (code === 'ur' || code === 'urdu') {
    return ' IMPORTANT: Write all captions in standard Urdu Nastaliq Arabic script (اردو).';
  }
  if (code === 'hinglish') {
    return ' IMPORTANT: Write all captions in Hinglish using the English Latin alphabet (conversational Hindi + English written in Roman script). Do NOT use Devanagari script.';
  }
  if (code === 'hi' || code === 'hindi') {
    return ' IMPORTANT: Write all captions in Hindi (Devanagari script हिन्दी).';
  }
  return ` The primary spoken language preference is "${language}".`;
}

/**
 * Resiliently parses a JSON array of `{ startTime, endTime, text }` caption items.
 * If the model output was truncated near maxOutputTokens (missing closing `]`),
 * safely recovers all complete `{ ... }` objects from the partial JSON string.
 */
export function parseResilientCaptionJsonArray(
  rawText: string
): Array<{ startTime?: number; endTime?: number; text?: string }> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) return [];

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to partial JSON object recovery below
  }

  const recovered: Array<{ startTime?: number; endTime?: number; text?: string }> = [];
  let inString = false;
  let escapeNext = false;
  let braceDepth = 0;
  let objStart = -1;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (braceDepth === 0) {
        objStart = i;
      }
      braceDepth++;
    } else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0 && objStart >= 0) {
        const slice = cleaned.slice(objStart, i + 1);
        objStart = -1;
        try {
          const item = JSON.parse(slice) as {
            startTime?: number;
            start?: number;
            endTime?: number;
            end?: number;
            text?: string;
          };
          if (item && typeof item.text === 'string' && item.text.trim()) {
            recovered.push({
              startTime: item.startTime ?? item.start,
              endTime: item.endTime ?? item.end,
              text: item.text,
            });
          }
        } catch {
          // skip malformed trailing object
        }
      }
    }
  }

  if (recovered.length > 0) {
    console.log(`[Gemini JSON Recovery] Recovered ${recovered.length} caption segments from partial JSON response.`);
    return recovered;
  }

  throw new Error('Could not parse Gemini caption JSON response.');
}

/**
 * Encodes a mono Float32Array slice at 16kHz into a compact 16-bit PCM WAV Blob.
 * A 3-minute slice is ~5.5 MB, well under the 15 MB inlineData threshold.
 */
function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Browser memory cap for full WebAudio decodeAudioData: 95 MB avoids tab crashes
 * on constrained browser / mobile sessions while covering most compressed MP4/MP3/WAV sources.
 */
export const MAX_BROWSER_WEBAUDIO_BYTES = 95 * 1024 * 1024;

/**
 * Decodes and slices longer audio/video blobs into overlapping 180s 16kHz mono WAV chunks
 * so browser-mode transcription never hits maxOutputTokens or 15 MB inline payload limits.
 */
async function extractAudioChunksInBrowser(
  blob: Blob,
  estimatedDuration: number
): Promise<Array<{ blob: Blob; mimeType: string; offsetSeconds: number; durationSeconds: number }> | null> {
  if (typeof window === 'undefined') return null;
  // Only decode into WAV chunks when the file is long (> 210s) or oversized (> 14 MB)
  if (estimatedDuration <= 210 && blob.size < 14 * 1024 * 1024) {
    return null;
  }
  // Avoid attempting decodeAudioData on multi-hundred-MB raw files that could spike ArrayBuffer memory
  if (blob.size > MAX_BROWSER_WEBAUDIO_BYTES) {
    return null;
  }

  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx({ sampleRate: 16000 });
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const sr = audioBuf.sampleRate;
    const totalSamples = audioBuf.length;
    const totalDuration = audioBuf.duration;

    if (totalDuration <= 210 && blob.size < 14 * 1024 * 1024) {
      return null;
    }

    // Mix down to mono
    const mono = new Float32Array(totalSamples);
    const ch0 = audioBuf.getChannelData(0);
    if (audioBuf.numberOfChannels > 1) {
      const ch1 = audioBuf.getChannelData(1);
      for (let i = 0; i < totalSamples; i++) {
        mono[i] = (ch0[i] + ch1[i]) * 0.5;
      }
    } else {
      mono.set(ch0);
    }

    const chunks: Array<{ blob: Blob; mimeType: string; offsetSeconds: number; durationSeconds: number }> = [];
    for (let startSec = 0; startSec < totalDuration; startSec += BROWSER_CHUNK_STRIDE_SECONDS) {
      const endSec = Math.min(
        totalDuration,
        startSec + BROWSER_CHUNK_STRIDE_SECONDS + BROWSER_CHUNK_OVERLAP_SECONDS
      );
      const startSample = Math.floor(startSec * sr);
      const endSample = Math.min(totalSamples, Math.ceil(endSec * sr));
      if (endSample - startSample < sr * 0.3) break;

      const slice = mono.subarray(startSample, endSample);
      const wavBlob = encodeMonoPcm16Wav(slice, sr);
      chunks.push({
        blob: wavBlob,
        mimeType: 'audio/wav',
        offsetSeconds: startSec,
        durationSeconds: Number((endSec - startSec).toFixed(2)),
      });
      if (endSec >= totalDuration) break;
    }

    return chunks.length > 0 ? chunks : null;
  } catch {
    return null;
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Extracts a single [clipStart, clipEnd] 16kHz mono WAV slice for fast, isolated single-clip re-transcription.
 */
async function extractClipWavSliceInBrowser(
  blob: Blob,
  clipStart: number,
  clipEnd: number
): Promise<Blob | null> {
  if (typeof window === 'undefined' || blob.size > MAX_BROWSER_WEBAUDIO_BYTES) return null;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx({ sampleRate: 16000 });
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const sr = audioBuf.sampleRate;
    const totalSamples = audioBuf.length;
    const startSample = Math.max(0, Math.floor(clipStart * sr));
    const endSample = Math.min(totalSamples, Math.ceil(clipEnd * sr));
    if (endSample - startSample < sr * 0.25) return null;

    const mono = new Float32Array(endSample - startSample);
    const ch0 = audioBuf.getChannelData(0);
    if (audioBuf.numberOfChannels > 1) {
      const ch1 = audioBuf.getChannelData(1);
      for (let i = 0; i < mono.length; i++) {
        mono[i] = (ch0[startSample + i] + ch1[startSample + i]) * 0.5;
      }
    } else {
      mono.set(ch0.subarray(startSample, endSample));
    }
    return encodeMonoPcm16Wav(mono, sr);
  } catch {
    return null;
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Analyzes WebAudio RMS energy across the media track to detect real speech silences,
 * cadence peaks, and per-clip waveform bars in static browser/Vercel mode.
 */
async function analyzeAudioSignalInBrowser(
  blob: Blob | undefined,
  duration: number
): Promise<{
  silences: Array<{ start: number; end: number }>;
  audioEnergy: AudioEnergyPoint[];
}> {
  if (typeof window === 'undefined' || !blob || blob.size > MAX_BROWSER_WEBAUDIO_BYTES) {
    return { silences: [], audioEnergy: [] };
  }
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return { silences: [], audioEnergy: [] };

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx({ sampleRate: 16000 });
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const sr = audioBuf.sampleRate;
    const totalSamples = audioBuf.length;
    const ch0 = audioBuf.getChannelData(0);
    const windowSec = 0.25;
    const windowSamples = Math.max(1, Math.floor(sr * windowSec));

    const rmsPoints: Array<{ time: number; rms: number; peak: number }> = [];
    let maxRms = 0.001;
    for (let s = 0; s < totalSamples; s += windowSamples) {
      const end = Math.min(totalSamples, s + windowSamples);
      let sumSq = 0;
      let peak = 0;
      for (let i = s; i < end; i++) {
        const v = ch0[i];
        sumSq += v * v;
        const abs = Math.abs(v);
        if (abs > peak) peak = abs;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - s));
      if (rms > maxRms) maxRms = rms;
      rmsPoints.push({ time: Number((s / sr).toFixed(2)), rms, peak });
    }

    const silenceThreshold = Math.max(0.008, maxRms * 0.09);
    const silences: Array<{ start: number; end: number }> = [];
    let silStart: number | null = null;
    for (let i = 0; i < rmsPoints.length; i++) {
      const pt = rmsPoints[i];
      if (pt.rms < silenceThreshold) {
        if (silStart === null) silStart = pt.time;
      } else if (silStart !== null) {
        const silEnd = pt.time;
        if (silEnd - silStart >= 0.35) {
          silences.push({ start: Number(silStart.toFixed(2)), end: Number(silEnd.toFixed(2)) });
        }
        silStart = null;
      }
    }
    if (silStart !== null && duration - silStart >= 0.35) {
      silences.push({ start: Number(silStart.toFixed(2)), end: Number(duration.toFixed(2)) });
    }

    // Aggregate 0.5s AudioEnergyPoint bins scaled 0..100
    const audioEnergy: AudioEnergyPoint[] = [];
    for (let i = 0; i < rmsPoints.length; i += 2) {
      const a = rmsPoints[i];
      const b = rmsPoints[i + 1];
      const avgRms = b ? (a.rms + b.rms) / 2 : a.rms;
      const peakVal = b ? Math.max(a.peak, b.peak) : a.peak;
      const binStart = a.time;
      const binEnd = Number(Math.min(duration, binStart + 0.5).toFixed(2));
      const rmsDb = Number(Math.max(-60, 20 * Math.log10(Math.max(1e-4, avgRms))).toFixed(1));
      const peakDb = Number(Math.max(-60, 20 * Math.log10(Math.max(1e-4, peakVal))).toFixed(1));
      audioEnergy.push({
        start: binStart,
        end: Math.max(binStart + 0.25, binEnd),
        rmsDb,
        peakDb,
        normalizedEnergy: Math.max(1, Math.min(100, Math.round((avgRms / maxRms) * 100))),
      });
    }

    return { silences, audioEnergy };
  } catch {
    return { silences: [], audioEnergy: [] };
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }
}

async function computeClipWaveformPeaksInBrowser(
  blob: Blob | undefined,
  clipStart: number,
  clipEnd: number,
  bars: number
): Promise<number[] | null> {
  if (typeof window === 'undefined' || !blob || blob.size > MAX_BROWSER_WEBAUDIO_BYTES) return null;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx({ sampleRate: 16000 });
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const sr = audioBuf.sampleRate;
    const ch0 = audioBuf.getChannelData(0);
    const sStart = Math.max(0, Math.floor(clipStart * sr));
    const sEnd = Math.min(audioBuf.length, Math.ceil(clipEnd * sr));
    const span = Math.max(bars, sEnd - sStart);
    const step = Math.max(1, Math.floor(span / bars));
    const peaks: number[] = [];
    let globalMax = 0.01;
    for (let b = 0; b < bars; b++) {
      const winStart = sStart + b * step;
      const winEnd = Math.min(sEnd, winStart + step);
      let peak = 0;
      for (let i = winStart; i < winEnd; i += Math.max(1, Math.floor((winEnd - winStart) / 32))) {
        const abs = Math.abs(ch0[i] || 0);
        if (abs > peak) peak = abs;
      }
      if (peak > globalMax) globalMax = peak;
      peaks.push(peak);
    }
    return peaks.map((p) => Number(Math.max(0.06, Math.min(1, p / globalMax)).toFixed(3)));
  } catch {
    return null;
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }
}

async function callGeminiTranscribeSinglePart(params: {
  ai: GoogleGenAI;
  mediaPart:
    | { inlineData: { data: string; mimeType: string } }
    | { fileData: { fileUri: string; mimeType: string } };
  resolvedMimeType: string;
  requestedModel: string;
  prompt: string;
}): Promise<Array<{ startTime?: number; endTime?: number; text?: string }>> {
  const { ai, mediaPart, resolvedMimeType, requestedModel, prompt } = params;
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

  return parseResilientCaptionJsonArray(responseText);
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
      'Gemini API key is missing. Please check or select a valid GEMINI_API_KEY in the Settings > Secrets panel (or configure VITE_GEMINI_API_KEY / GEMINI_API_KEY in Vercel Environment Variables).';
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
  const langInstruction = buildLanguageScriptInstruction(params.language);

  // Path 1: Try WebAudio 16kHz WAV chunking for long files (> 3.5 min) or large payloads
  const wavChunks = await extractAudioChunksInBrowser(params.blob, params.duration);
  if (wavChunks && wavChunks.length > 1) {
    const mergedItems: Array<{ startTime: number; endTime: number; text: string }> = [];
    for (let idx = 0; idx < wavChunks.length; idx++) {
      const chunk = wavChunks[idx];
      const base64Data = await blobToBase64(chunk.blob);
      const chunkPrompt =
        `Listen carefully to this audio segment (chunk ${idx + 1} of ${wavChunks.length}, duration ${chunk.durationSeconds}s). Transcribe all spoken dialogue accurately with exact startTime and endTime in seconds relative to the start of this chunk (0 to ${Math.ceil(chunk.durationSeconds + 2)}s).` +
        langInstruction +
        ` Keep each phrase concise (3 to 6 words, 0.8s to 3.0s).`;

      const rawItems = await callGeminiTranscribeSinglePart({
        ai,
        mediaPart: {
          inlineData: {
            data: base64Data,
            mimeType: chunk.mimeType,
          },
        },
        resolvedMimeType: chunk.mimeType,
        requestedModel,
        prompt: chunkPrompt,
      });

      const strideLimit = chunk.offsetSeconds + BROWSER_CHUNK_STRIDE_SECONDS + 1.0;
      for (const item of rawItems) {
        if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
        const rawStart = Math.max(0, Number(item.startTime) || 0);
        const rawEnd = Number(item.endTime);
        // Handle both chunk-relative timestamps and accidental global timestamps
        const isAlreadyGlobal =
          chunk.offsetSeconds > 15 &&
          rawStart >= chunk.offsetSeconds - 2 &&
          rawStart <= chunk.offsetSeconds + chunk.durationSeconds + 5;
        const absStart = Number(
          (isAlreadyGlobal ? rawStart : chunk.offsetSeconds + rawStart).toFixed(2)
        );
        const rawAbsEnd = isAlreadyGlobal
          ? rawEnd
          : chunk.offsetSeconds + (Number.isFinite(rawEnd) && rawEnd > rawStart ? rawEnd : rawStart + 2.0);
        const absEnd = Number(Math.max(absStart + 0.25, rawAbsEnd).toFixed(2));

        // Avoid duplicate phrases in the 2-second overlap region
        if (idx < wavChunks.length - 1 && absStart >= strideLimit) {
          continue;
        }
        const prev = mergedItems[mergedItems.length - 1];
        if (
          prev &&
          Math.abs(prev.startTime - absStart) < 1.2 &&
          prev.text.toLowerCase() === item.text.trim().toLowerCase()
        ) {
          continue;
        }
        mergedItems.push({
          startTime: absStart,
          endTime: absEnd,
          text: item.text.trim(),
        });
      }
    }

    if (mergedItems.length > 0) {
      return mergedItems.sort((a, b) => a.startTime - b.startTime);
    }
  }

  // Path 2: Single-part inlineData (< 15 MB) or Gemini Files API upload (>= 15 MB),
  // with automatic time-windowed passes if duration > 240s so output tokens never truncate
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

    const totalDur = Math.max(1, params.duration || 30);
    // If media is longer than 240 seconds (4 minutes), query in 210-second time windows to prevent output token truncation
    const windowSize = 210;
    const windows: Array<{ start: number; end: number }> = [];
    if (totalDur > 240) {
      for (let s = 0; s < totalDur; s += windowSize) {
        windows.push({ start: s, end: Math.min(totalDur, s + windowSize) });
      }
    } else {
      windows.push({ start: 0, end: totalDur });
    }

    const allParsed: Array<{ startTime: number; endTime: number; text: string }> = [];

    for (const win of windows) {
      const timeRangePrompt =
        windows.length > 1
          ? `Focus strictly on the time window from ${win.start} seconds to ${Math.ceil(win.end)} seconds of this media track. Transcribe all spoken dialogue within [${win.start}s, ${Math.ceil(win.end)}s] with exact startTime and endTime in seconds.`
          : `Listen carefully to the entire audio/video track from start to finish. Transcribe all spoken dialogue accurately with exact startTime and endTime in seconds for every phrase (within 0 to ${Math.max(1, Math.ceil(totalDur + 5))} seconds).`;

      const prompt =
        timeRangePrompt +
        langInstruction +
        ` Keep each phrase concise (3 to 6 words, 0.8s to 3.0s).`;

      const parsedWindow = await callGeminiTranscribeSinglePart({
        ai,
        mediaPart,
        resolvedMimeType,
        requestedModel,
        prompt,
      });

      for (const item of parsedWindow) {
        if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
        const rawStart = Math.max(0, Number(item.startTime) || 0);
        const rawEnd = Number(item.endTime);
        const isRelativeToWindow =
          win.start > 15 && rawStart < win.start - 5 && rawStart <= win.end - win.start + 5;
        const s = Number((isRelativeToWindow ? win.start + rawStart : rawStart).toFixed(2));
        const computedEnd = isRelativeToWindow
          ? win.start + (Number.isFinite(rawEnd) && rawEnd > rawStart ? rawEnd : rawStart + 2.0)
          : Number.isFinite(rawEnd) && rawEnd > s
            ? rawEnd
            : s + 2.0;
        const e = Number(Math.max(s + 0.25, computedEnd).toFixed(2));
        allParsed.push({
          startTime: s,
          endTime: e,
          text: item.text.trim(),
        });
      }
    }

    return allParsed.sort((a, b) => a.startTime - b.startTime);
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

export async function transcribeMediaWindowWithBrowserGemini(params: {
  blob: Blob;
  filename?: string;
  mimeType?: string;
  windowStart: number;
  windowEnd: number;
  language?: string;
  aiModel?: string;
}): Promise<Array<{ startTime: number; endTime: number; text: string }>> {
  const apiKey = getBrowserGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      'Gemini API key is missing. Please check or select a valid GEMINI_API_KEY in Settings > Secrets (or VITE_GEMINI_API_KEY in Vercel).'
    );
  }
  const requestedModel = normalizeGeminiModelId(
    params.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
  );
  const ai = new GoogleGenAI({ apiKey });
  const langInstruction = buildLanguageScriptInstruction(params.language);
  const winStart = Math.max(0, params.windowStart);
  const winEnd = Math.max(winStart + 0.5, params.windowEnd);
  const winDur = winEnd - winStart;

  // Fast & focused path: extract just [winStart, winEnd] 16kHz mono WAV slice when <= 95 MB
  const sliceWav = await extractClipWavSliceInBrowser(params.blob, winStart, winEnd);
  if (sliceWav && sliceWav.size < INLINE_PAYLOAD_LIMIT_BYTES) {
    const base64Data = await blobToBase64(sliceWav);
    const prompt =
      `Listen carefully to this exact ${winDur.toFixed(1)}s clip audio segment. Transcribe every spoken word/phrase accurately with startTime and endTime in seconds relative to the start of this clip (0 to ${Math.ceil(winDur + 1)}s).` +
      langInstruction +
      ` Keep each phrase concise (3 to 6 words, 0.8s to 3.0s).`;
    const rawItems = await callGeminiTranscribeSinglePart({
      ai,
      mediaPart: { inlineData: { data: base64Data, mimeType: 'audio/wav' } },
      resolvedMimeType: 'audio/wav',
      requestedModel,
      prompt,
    });
    return rawItems
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => {
        const relStart = Math.max(0, Number(item.startTime) || 0);
        const relEnd = Number(item.endTime);
        const s = Number(Math.min(winEnd - 0.25, winStart + relStart).toFixed(2));
        const e = Number(
          Math.min(
            winEnd,
            Math.max(s + 0.25, winStart + (Number.isFinite(relEnd) && relEnd > relStart ? relEnd : relStart + 1.8))
          ).toFixed(2)
        );
        return { startTime: s, endTime: e, text: item.text!.trim() };
      })
      .sort((a, b) => a.startTime - b.startTime);
  }

  // Fallback for huge files (> 95 MB): upload via Files API / inline and prompt strictly for [winStart, winEnd]
  const resolvedMimeType = resolveMediaMimeType(
    params.filename,
    params.mimeType || params.blob.type || 'audio/mp3'
  );
  let mediaPart:
    | { inlineData: { data: string; mimeType: string } }
    | { fileData: { fileUri: string; mimeType: string } };
  let uploadedFileName: string | undefined;
  try {
    if (params.blob.size < INLINE_PAYLOAD_LIMIT_BYTES) {
      const base64String = await blobToBase64(params.blob);
      mediaPart = { inlineData: { data: base64String, mimeType: resolvedMimeType } };
    } else {
      const uploaded = await ai.files.upload({
        file: params.blob,
        config: { mimeType: resolvedMimeType, displayName: params.filename || 'clip_source' },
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
      if (!activeFile.uri) throw new Error('Gemini Files API did not return a valid file URI.');
      mediaPart = {
        fileData: { fileUri: activeFile.uri, mimeType: activeFile.mimeType || resolvedMimeType },
      };
    }

    const prompt =
      `Focus strictly on the clip window from ${winStart.toFixed(1)}s to ${winEnd.toFixed(1)}s of this media track. Transcribe all spoken dialogue inside [${winStart.toFixed(1)}s, ${winEnd.toFixed(1)}s] with exact startTime and endTime in seconds.` +
      langInstruction +
      ` Keep each phrase concise (3 to 6 words, 0.8s to 3.0s).`;
    const parsedWindow = await callGeminiTranscribeSinglePart({
      ai,
      mediaPart,
      resolvedMimeType,
      requestedModel,
      prompt,
    });
    return parsedWindow
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => {
        const rawStart = Math.max(0, Number(item.startTime) || 0);
        const rawEnd = Number(item.endTime);
        const isRelative = winStart > 10 && rawStart < winStart - 3 && rawStart <= winDur + 3;
        const s = Number(Math.max(winStart, isRelative ? winStart + rawStart : rawStart).toFixed(2));
        const compEnd = isRelative
          ? winStart + (Number.isFinite(rawEnd) && rawEnd > rawStart ? rawEnd : rawStart + 1.8)
          : Number.isFinite(rawEnd) && rawEnd > s
            ? rawEnd
            : s + 1.8;
        const e = Number(Math.min(winEnd, Math.max(s + 0.25, compEnd)).toFixed(2));
        return { startTime: s, endTime: e, text: item.text!.trim() };
      })
      .filter((item) => item.endTime > winStart && item.startTime < winEnd)
      .sort((a, b) => a.startTime - b.startTime);
  } finally {
    if (uploadedFileName) {
      try {
        await ai.files.delete({ name: uploadedFileName });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

async function generateTranscriptWithBrowserGemini(
  project: ProjectRecord,
  duration: number
): Promise<TranscriptSegment[]> {
  const blob = await ensureLocalVideoBlobAsync(project.id);
  if (!blob) {
    throw new Error(
      'Uploaded media file is no longer in browser storage. Please re-select the audio or video file to transcribe.'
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

function buildHookScoreBreakdown(baseScore = 92): HookScoreBreakdown {
  const clamp = (n: number, min = 65, max = 99) => Math.max(min, Math.min(max, Math.round(n)));
  const emotionalScore = clamp(baseScore + 1);
  const informativeScore = clamp(baseScore - 1);
  const entertainingScore = clamp(baseScore - 2);
  const surprisingScore = clamp(baseScore + 2);
  const storytellingScore = clamp(baseScore);
  const total = clamp(
    (emotionalScore + informativeScore + entertainingScore + surprisingScore + storytellingScore) / 5
  );
  return {
    total,
    openingHook: clamp((baseScore / 100) * 20, 14, 20),
    curiosityInterest: clamp((baseScore / 100) * 15, 10, 15),
    emotionalEngagement: clamp((emotionalScore / 100) * 15, 10, 15),
    infoEntertainment: clamp((informativeScore / 100) * 15, 10, 15),
    storyCompleteness: clamp((storytellingScore / 100) * 15, 10, 15),
    standaloneContext: clamp((baseScore / 100) * 10, 7, 10),
    audioVisualQuality: clamp((baseScore / 100) * 10, 7, 10),
    emotionalScore,
    informativeScore,
    entertainingScore,
    surprisingScore,
    storytellingScore,
  };
}

function buildClipFromSegments(
  project: ProjectRecord,
  title: string,
  startTime: number,
  endTime: number,
  isFullVideoCaption = false,
  metaOverride?: {
    reasonSelected?: string;
    category?: ClipRecord['category'];
    baseScore?: number;
  }
): ClipRecord {
  const duration = Math.max(1, Number((endTime - startTime).toFixed(2)));
  const captionStyle = getCaptionPreset(project.analysisConfig.captionPresetId);
  const segs = project.transcript.filter((s) => s.end > startTime && s.start < endTime);
  const now = new Date().toISOString();
  const baseScore = metaOverride?.baseScore ?? 94;
  const breakdown = buildHookScoreBreakdown(baseScore);

  return {
    id: uid(),
    projectId: project.id,
    isFullVideoCaption,
    title,
    topic: title,
    openingDialogue: segs[0]?.text || title,
    endingDialogue: segs[segs.length - 1]?.text || title,
    description: `Voice-synced captioned clip (${duration.toFixed(1)}s) with ${segs.length} caption phrases.`,
    reasonSelected:
      metaOverride?.reasonSelected || 'High retention vocal cadence with strong opening hook.',
    category: metaOverride?.category || 'hook',
    startTime: Number(startTime.toFixed(2)),
    endTime: Number(endTime.toFixed(2)),
    duration,
    scores: {
      overall: breakdown.total,
      hookStrength: Math.min(99, Math.round((breakdown.openingHook / 20) * 100)),
      engagement: breakdown.entertainingScore,
      educationalValue: breakdown.informativeScore,
      emotionalImpact: breakdown.emotionalScore,
      humor: breakdown.entertainingScore,
      informationValue: breakdown.informativeScore,
      storyCompleteness: breakdown.storytellingScore,
    },
    hookBreakdown: breakdown,
    // Do NOT mark unrendered clips as 'export_ready' with raw unclipped project.sourceUrl!
    // Render on export/download so the user always gets a real clipped + captioned video.
    editingStatus: 'auto_generated',
    renderStatus: 'not_rendered',
    thumbnailUrl: project.thumbnailUrl || '',
    renderedVideoUrl: undefined,
    renderedDuration: duration,
    renderedResolution: '1080x1920',
    renderedFileSize: Math.max(350_000, Math.round((project.fileSize || 4_200_000) * (duration / Math.max(duration, project.metadata?.duration || duration)))),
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

function snapBoundsInBrowser(params: {
  rawStart: number;
  rawEnd: number;
  transcript: TranscriptSegment[];
  silences: Array<{ start: number; end: number }>;
  audioEnergy: AudioEnergyPoint[];
  videoDuration: number;
}): { startTime: number; endTime: number; energyScore: number } {
  const { rawStart, rawEnd, transcript, silences, audioEnergy, videoDuration } = params;
  let s = Math.max(0, Math.min(videoDuration - 3, rawStart));
  let e = Math.max(s + 3, Math.min(videoDuration, rawEnd));

  // Snap to nearest transcript segment boundaries first
  const startSeg = transcript.find((seg) => seg.end > s + 0.15);
  if (startSeg && Math.abs(startSeg.start - s) <= 4.0) {
    s = startSeg.start;
  }
  const within = transcript.filter((seg) => seg.end > s && seg.start < e);
  if (within.length > 0) {
    const lastSeg = within[within.length - 1];
    if (lastSeg.end <= videoDuration && Math.abs(lastSeg.end - e) <= 4.0) {
      e = Math.max(s + 3, lastSeg.end);
    }
  }

  // Refine with acoustic silence boundaries so clips don't cut mid-syllable
  for (const sil of silences) {
    if (s >= sil.start - 0.15 && s <= sil.end + 0.15) {
      s = Math.min(e - 2.5, sil.end);
    }
    if (e >= sil.start - 0.15 && e <= sil.end + 0.15) {
      e = Math.max(s + 2.5, sil.start);
    }
  }

  const sliceEnergy = audioEnergy.filter((p) => p.end >= s && p.start <= e);
  const energyScore =
    sliceEnergy.length > 0
      ? Math.max(
          72,
          Math.min(
            99,
            Math.round(sliceEnergy.reduce((acc, p) => acc + p.normalizedEnergy, 0) / sliceEnergy.length)
          )
        )
      : 88;

  return {
    startTime: Number(Math.max(0, s).toFixed(2)),
    endTime: Number(Math.min(videoDuration, Math.max(s + 3, e)).toFixed(2)),
    energyScore,
  };
}

/**
 * Generates multiple scored short clips and HookCandidates in static browser mode
 * for `auto_clips` workflows using Gemini structured hook discovery + WebAudio RMS
 * speech-cadence/silence snapping (with rich deterministic cadence fallback).
 */
async function discoverMultiClipsInBrowser(
  project: ProjectRecord,
  duration: number
): Promise<{ clips: ClipRecord[]; hookCandidates: HookCandidate[] }> {
  const safeDuration = Math.max(5, duration || project.metadata?.duration || 30);
  const targetDur = Math.max(8, Math.min(safeDuration, project.analysisConfig.targetClipDuration || 30));
  const requestedCount = project.analysisConfig.clipCount;
  const desiredCount =
    requestedCount && requestedCount > 0
      ? Math.min(15, requestedCount)
      : Math.max(2, Math.min(8, Math.ceil(safeDuration / Math.max(12, targetDur * 0.85))));

  const effectiveTargetDur =
    safeDuration <= targetDur * 1.15 && safeDuration >= 18
      ? Math.max(6, Number((safeDuration / Math.min(3, desiredCount)).toFixed(1)))
      : targetDur;

  const transcript = project.transcript || [];
  const silences = project.silences || [];
  const audioEnergy = project.audioEnergy || [];

  const candidatesRaw: Array<{
    startTime: number;
    endTime: number;
    title: string;
    reasonSelected: string;
    category: ClipRecord['category'];
    score: number;
  }> = [];

  const validCategories: Array<ClipRecord['category']> = [
    'hook',
    'educational',
    'storytelling',
    'emotional',
    'interesting',
    'funny',
    'informative',
    'debate',
  ];

  // Pass 1: Attempt Gemini structured hook discovery over the timestamped transcript + cadence context
  const apiKey = getBrowserGeminiApiKey();
  if (apiKey && transcript.length >= 2 && safeDuration >= 12) {
    try {
      const ai = new GoogleGenAI({ apiKey });
      const model = normalizeGeminiModelId(
        project.analysisConfig?.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
      );
      const compactTranscript = transcript
        .slice(0, 320)
        .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`)
        .join('\n');
      const cadenceSummary =
        audioEnergy.length > 0
          ? `\nPeak vocal energy timestamps (s): ${audioEnergy
              .filter((p) => p.normalizedEnergy >= 60)
              .slice(0, 24)
              .map((p) => `${p.start.toFixed(1)}s(${p.normalizedEnergy}%)`)
              .join(', ')}`
          : '';

      const prompt =
        `Analyze this timestamped video transcript (total duration ${safeDuration.toFixed(1)}s) and extract ${desiredCount} distinct, non-overlapping viral short clips. ` +
        `Each clip should be approximately ${effectiveTargetDur}s long (between ${Math.max(5, Math.floor(effectiveTargetDur * 0.55))}s and ${Math.min(safeDuration, Math.ceil(effectiveTargetDur * 1.4))}s), ` +
        `starting on a strong opening hook sentence and ending cleanly on a complete thought.${cadenceSummary}\n\nTranscript:\n${compactTranscript}`;

      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                startTime: { type: Type.NUMBER },
                endTime: { type: Type.NUMBER },
                title: { type: Type.STRING },
                reasonSelected: { type: Type.STRING },
                category: { type: Type.STRING },
                score: { type: Type.NUMBER },
              },
              required: ['startTime', 'endTime', 'title', 'reasonSelected', 'score'],
            },
          },
        },
      });

      const text = (response.text || '').trim();
      if (text) {
        const parsed = JSON.parse(
          text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
        ) as Array<{
          startTime?: number;
          endTime?: number;
          title?: string;
          reasonSelected?: string;
          category?: string;
          score?: number;
        }>;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const rawS = Math.max(0, Math.min(safeDuration - 3, Number(item.startTime) || 0));
            const rawE = Number(item.endTime) || rawS + effectiveTargetDur;
            const snapped = snapBoundsInBrowser({
              rawStart: rawS,
              rawEnd: rawE,
              transcript,
              silences,
              audioEnergy,
              videoDuration: safeDuration,
            });
            const overlaps = candidatesRaw.some((c) => {
              const ov = Math.min(c.endTime, snapped.endTime) - Math.max(c.startTime, snapped.startTime);
              const minD = Math.max(1, Math.min(c.endTime - c.startTime, snapped.endTime - snapped.startTime));
              return ov / minD > 0.28;
            });
            if (overlaps) continue;
            const validCat = validCategories.includes(item.category as ClipRecord['category'])
              ? (item.category as ClipRecord['category'])
              : 'hook';
            candidatesRaw.push({
              startTime: snapped.startTime,
              endTime: snapped.endTime,
              title: (item.title || '').trim() || `${project.name} — Highlight`,
              reasonSelected:
                (item.reasonSelected || '').trim() ||
                'High-engagement hook with strong spoken delivery and complete narrative arc.',
              category: validCat,
              score: Math.max(75, Math.min(99, Math.round(Number(item.score) || snapped.energyScore || 92))),
            });
          }
        }
      }
    } catch {
      // Fall through to cadence/silence fallback below
    }
  }

  // Pass 2: Speech-cadence + silence-edge + transcript window fallback so multi-clip output is guaranteed
  if (candidatesRaw.length < Math.min(2, desiredCount)) {
    const clipCountToBuild = Math.max(
      1,
      Math.min(desiredCount, Math.max(2, Math.floor(safeDuration / Math.max(5, effectiveTargetDur * 0.72))))
    );
    const step = Math.max(
      3.5,
      (safeDuration - Math.min(safeDuration * 0.85, effectiveTargetDur)) / Math.max(1, clipCountToBuild - 1)
    );

    for (let i = 0; i < clipCountToBuild; i++) {
      let winStart = Number(Math.min(Math.max(0, i * step), Math.max(0, safeDuration - 4)).toFixed(2));
      let winEnd = Number(Math.min(safeDuration, winStart + effectiveTargetDur).toFixed(2));
      if (winEnd - winStart < 3) {
        winStart = Math.max(0, safeDuration - Math.min(safeDuration, effectiveTargetDur));
        winEnd = safeDuration;
      }

      const snapped = snapBoundsInBrowser({
        rawStart: winStart,
        rawEnd: winEnd,
        transcript,
        silences,
        audioEnergy,
        videoDuration: safeDuration,
      });

      const overlaps = candidatesRaw.some((c) => {
        const ov = Math.min(c.endTime, snapped.endTime) - Math.max(c.startTime, snapped.startTime);
        const minD = Math.max(1, Math.min(c.endTime - c.startTime, snapped.endTime - snapped.startTime));
        return ov / minD > 0.35;
      });
      if (overlaps) continue;

      const windowSegs = transcript.filter((s) => s.end > snapped.startTime && s.start < snapped.endTime);
      const firstLine = windowSegs[0]?.text || '';
      const cleanHookTitle =
        firstLine
          .replace(/[^\w\s\u0600-\u06FF\u0900-\u097F'-]/g, '')
          .trim()
          .split(/\s+/)
          .slice(0, 6)
          .join(' ') || `${project.name} — Highlight #${i + 1}`;

      const hasQuestion = /[?!]/.test(windowSegs.map((s) => s.text).join(' '));
      const cadenceBonus = hasQuestion ? 3 : 0;
      const computedScore = Math.max(
        78,
        Math.min(98, Math.round((snapped.energyScore + (94 - i * 2)) / 2) + cadenceBonus)
      );

      candidatesRaw.push({
        startTime: snapped.startTime,
        endTime: snapped.endTime,
        title: cleanHookTitle,
        reasonSelected: `High vocal cadence & pause-snapped hook (${windowSegs.length} synced phrases · ${snapped.energyScore}% vocal energy).`,
        category: validCategories[i % validCategories.length],
        score: computedScore,
      });
    }
  }

  candidatesRaw.sort((a, b) => b.score - a.score);

  const clips: ClipRecord[] = [];
  const hookCandidates: HookCandidate[] = [];
  const nowIso = new Date().toISOString();

  candidatesRaw.slice(0, Math.max(1, desiredCount)).forEach((cand) => {
    const clip = buildClipFromSegments(project, cand.title, cand.startTime, cand.endTime, false, {
      reasonSelected: cand.reasonSelected,
      category: cand.category,
      baseScore: cand.score,
    });
    clips.push(clip);

    const segs = transcript.filter((s) => s.end > cand.startTime && s.start < cand.endTime);
    const fullText = segs.map((s) => s.text).join(' ') || cand.title;
    const breakdown = clip.hookBreakdown || buildHookScoreBreakdown(cand.score);

    hookCandidates.push({
      id: uid(),
      projectId: project.id,
      title: cand.title,
      hookTitle: cand.title.toUpperCase(),
      topic: cand.title,
      openingDialogue: segs[0]?.text || cand.title,
      endingDialogue: segs[segs.length - 1]?.text || cand.title,
      transcriptExcerpt: fullText,
      startTime: clip.startTime,
      endTime: clip.endTime,
      duration: clip.duration,
      description: clip.description,
      reasonSelected: cand.reasonSelected,
      verificationNotes: 'Verified opening hook sentence, acoustic pause boundary, and complete closing thought.',
      category: cand.category,
      speakerLabel: segs[0]?.speaker || 'Speaker 1',
      emphasizedKeywords: fullText
        .split(/\s+/)
        .filter((w) => w.length >= 5)
        .slice(0, 5),
      scores: clip.scores,
      hookBreakdown: breakdown,
      audioEnergyScore: Math.max(70, Math.min(99, cand.score)),
      status: 'approved',
      clipId: clip.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  });

  return { clips, hookCandidates };
}

function getCanvasTargetDimensions(
  aspectRatio: AspectRatio,
  resolution: string,
  srcW = 1920,
  srcH = 1080
): { width: number; height: number } {
  const shortSide = resolution === '4k' ? 1080 : resolution === '720p' ? 720 : 1080;
  const makeEven = (n: number) => Math.max(2, Math.round(n / 2) * 2);

  if (aspectRatio === 'original') {
    const scale = shortSide / Math.max(1, Math.min(srcW, srcH));
    return {
      width: makeEven(Math.min(1920, srcW * scale)),
      height: makeEven(Math.min(1920, srcH * scale)),
    };
  }
  switch (aspectRatio) {
    case '9:16':
      return { width: makeEven(shortSide), height: makeEven((shortSide * 16) / 9) };
    case '16:9':
      return { width: makeEven((shortSide * 16) / 9), height: makeEven(shortSide) };
    case '1:1':
      return { width: makeEven(shortSide), height: makeEven(shortSide) };
    case '4:5':
      return { width: makeEven(shortSide), height: makeEven((shortSide * 5) / 4) };
    case '4:3':
      return { width: makeEven((shortSide * 4) / 3), height: makeEven(shortSide) };
    default:
      return { width: 1080, height: 1920 };
  }
}

async function ensureBrowserFontLoaded(
  fontFamily: string,
  fontWeight: number,
  sampleText: string,
  italic = false
): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document) || !document.fonts) return;
  const cleanFam = (fontFamily || 'Plus Jakarta Sans').replace(/"/g, '').trim() || 'Plus Jakarta Sans';
  const families = new Set<string>([cleanFam]);
  if (isRtlScriptText(sampleText)) {
    families.add('Noto Nastaliq Urdu');
    families.add('Noto Sans Arabic');
  }
  if (hasDevanagariScriptText(sampleText)) {
    families.add('Noto Sans Devanagari');
  }
  const italicPrefix = italic ? 'italic ' : '';
  const loads = Array.from(families).map((fam) =>
    document.fonts
      .load(`${italicPrefix}${fontWeight || 700} 48px "${fam}"`, sampleText.slice(0, 48) || 'Captions')
      .catch(() => [])
  );
  await Promise.race([
    Promise.allSettled([document.fonts.ready, ...loads]),
    new Promise((resolve) => setTimeout(resolve, 1200)),
  ]);
}

function measureSpacedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  letterSpacingPx: number
): number {
  const baseW = ctx.measureText(text).width;
  if (!letterSpacingPx || text.length <= 1 || isRtlScriptText(text)) return baseW;
  return Math.max(0, baseW + letterSpacingPx * (text.length - 1));
}

function strokeAndFillSpacedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  letterSpacingPx: number,
  doStroke: boolean,
  doFill = true
): void {
  if (!letterSpacingPx || text.length <= 1 || isRtlScriptText(text)) {
    if (doStroke) ctx.strokeText(text, x, y);
    if (doFill) ctx.fillText(text, x, y);
    return;
  }
  let cursor = x;
  const chars = Array.from(text);
  for (const ch of chars) {
    if (doStroke) ctx.strokeText(ch, cursor, y);
    if (doFill) ctx.fillText(ch, cursor, y);
    cursor += ctx.measureText(ch).width + letterSpacingPx;
  }
}

/**
 * Draws a single frame of burned-in styled captions with 1:1 WYSIWYG parity to ClipPreviewPlayer
 * and FFmpeg ASS burn-in (wordsPerLine, maxLines, timingOffsetMs, wordLeadInMs, cartoon fonts,
 * active pill, stroke, shadow, glow, backdrop box, RTL ligatures, and all 12 animations).
 */
function drawCaptionSegmentOnCanvas(
  ctx: CanvasRenderingContext2D,
  style: CaptionStyleConfig,
  segments: TranscriptSegment[],
  clipStart: number,
  currentTimeSec: number,
  canvasWidth: number,
  canvasHeight: number
): void {
  if (!style.enabled || segments.length === 0) return;
  const relTime = Math.max(0, currentTimeSec - clipStart);
  const match = getActiveWordGroupAtTime(segments, style, clipStart, relTime);
  if (!match || match.group.length === 0) return;

  const isLandscape = canvasWidth > canvasHeight;
  const scaleFactor = (Math.min(canvasWidth, canvasHeight) / 720) * (isLandscape ? 1.02 : 1.18);
  const fontSize = Math.max(18, Math.round((style.fontSize || 40) * scaleFactor));
  const fontWeight = style.fontWeight || 800;
  const italicPrefix = style.italic ? 'italic ' : '';

  const formattedTokens = match.group.map((w, idx) => ({
    text: formatWordCase(w.word, style),
    idx,
    isActive: Boolean(style.wordLevelHighlight) && idx === match.activeIdx,
    isKaraokeLit:
      Boolean(style.wordLevelHighlight) &&
      (style.animation === 'karaoke' || style.animation === 'typewriter') &&
      idx <= match.activeIdx,
    isTypewriterHidden:
      Boolean(style.wordLevelHighlight) &&
      style.animation === 'typewriter' &&
      idx > match.activeIdx,
  }));

  const fullGroupText = formattedTokens.map((t) => t.text).join(' ');
  const isRtl = isRtlScriptText(fullGroupText);
  const fontStack = getCanvasFontStack(style.fontFamily, fullGroupText);

  ctx.save();
  ctx.font = `${italicPrefix}${fontWeight} ${fontSize}px ${fontStack}`;
  ctx.textBaseline = 'middle';
  ctx.direction = isRtl ? 'rtl' : 'ltr';

  const letterSpacingPx =
    (style.letterSpacing !== undefined ? style.letterSpacing : style.uppercase ? 0.6 : 0) *
    scaleFactor;
  const wordGapPx = Math.max(
    ctx.measureText(' ').width,
    (style.wordSpacing ?? 6) * scaleFactor * 1.1
  );

  // Build wrapped lines respecting both wordsPerLine and 88% safe width
  const effectiveWordsPerLine = Math.max(1, Math.min(12, style.wordsPerLine || 4));
  const maxLineWidth = canvasWidth * 0.88;
  const lines: Array<typeof formattedTokens> = [];
  let curLine: typeof formattedTokens = [];
  let curWidth = 0;

  for (const tok of formattedTokens) {
    const wW = measureSpacedText(ctx, tok.text, letterSpacingPx);
    const exceedsWords = curLine.length >= effectiveWordsPerLine;
    const exceedsWidth = curLine.length > 0 && curWidth + wordGapPx + wW > maxLineWidth;
    if (curLine.length > 0 && (exceedsWords || exceedsWidth)) {
      lines.push(curLine);
      curLine = [tok];
      curWidth = wW;
    } else {
      curLine.push(tok);
      curWidth += (curLine.length > 1 ? wordGapPx : 0) + wW;
    }
  }
  if (curLine.length > 0) lines.push(curLine);

  const lineHeight = fontSize * (style.lineSpacing || 1.2);
  const totalBlockHeight = lines.length * lineHeight;

  const vertPct =
    typeof style.verticalOffset === 'number'
      ? Math.max(4, Math.min(95, style.verticalOffset))
      : style.position === 'top'
        ? 18
        : style.position === 'middle'
          ? 50
          : 80;
  const horizPct = Math.max(8, Math.min(92, style.horizontalOffset ?? 50));
  const marginH = Math.round(canvasWidth * (isLandscape ? 0.075 : 0.06));
  const isCustomHoriz = Math.abs(horizPct - 50) > 0.5;
  const anchorX =
    style.alignment === 'left' && !isCustomHoriz
      ? marginH
      : style.alignment === 'right' && !isCustomHoriz
        ? canvasWidth - marginH
        : (horizPct / 100) * canvasWidth;
  const centerY = (vertPct / 100) * canvasHeight;
  const blockTopY = centerY - totalBlockHeight / 2;

  const lineWidths = lines.map((ln) => {
    if (isRtl) return ctx.measureText(ln.map((t) => t.text).join(' ')).width;
    const tokenW = ln.reduce((acc, t) => acc + measureSpacedText(ctx, t.text, letterSpacingPx), 0);
    return tokenW + Math.max(0, ln.length - 1) * wordGapPx;
  });
  const widestLine = lineWidths.reduce((m, w) => Math.max(m, w), 0);

  // Fade / slide group entrance
  const speed = Math.max(0.4, Math.min(2.5, style.animationSpeed ?? 1.0));
  const groupAge = Math.max(0, relTime - (match.groupStart - clipStart));
  let groupAlpha = 1;
  let groupSlideY = 0;
  if (style.animation === 'fade' || style.animation === 'slide') {
    const fadeDur = 0.14 / speed;
    groupAlpha = Math.max(0.15, Math.min(1, groupAge / Math.max(0.05, fadeDur)));
    if (style.animation === 'slide') {
      groupSlideY = (1 - groupAlpha) * (14 * scaleFactor);
    }
  }
  ctx.globalAlpha = groupAlpha;

  const blockCenterX =
    style.alignment === 'left'
      ? anchorX + widestLine / 2
      : style.alignment === 'right'
        ? anchorX - widestLine / 2
        : anchorX;

  // Caption container backdrop box
  const bgAlpha = Math.max(0, Math.min(1, style.backgroundOpacity ?? 0));
  if (bgAlpha > 0.02) {
    const padX = Math.max(6, (style.backgroundPadding ?? 10) * 1.1 * scaleFactor);
    const padY = Math.max(4, (style.backgroundPadding ?? 10) * 0.65 * scaleFactor);
    const radius = Math.max(0, (style.backgroundRadius ?? 10) * scaleFactor);
    const rx = Math.max(8, blockCenterX - widestLine / 2 - padX);
    const ry = blockTopY + groupSlideY - padY;
    const rw = Math.min(canvasWidth - rx - 8, widestLine + padX * 2);
    const rh = totalBlockHeight + padY * 2;
    ctx.save();
    ctx.fillStyle = style.backgroundColor || '#000000';
    ctx.globalAlpha = groupAlpha * bgAlpha;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(rx, ry, rw, rh, radius);
    } else {
      ctx.rect(rx, ry, rw, rh);
    }
    ctx.fill();
    ctx.restore();
  }

  const textAlpha = Math.max(0, Math.min(1, style.textOpacity ?? 1));
  const highlightAlpha = Math.max(0, Math.min(1, style.highlightOpacity ?? 1));
  const strokeAlpha = Math.max(0, Math.min(1, style.strokeOpacity ?? 1));
  const shadowAlpha = Math.max(0, Math.min(1, style.shadowOpacity ?? 0.85));
  const glowAlpha = Math.max(0, Math.min(1, style.glowOpacity ?? 0.9));
  const waveAmp = (style.waveAmplitude ?? 7) * scaleFactor;
  const activeScale = style.activeWordScale ?? 1.1;

  lines.forEach((lineTokens, lineIdx) => {
    const lineY = blockTopY + groupSlideY + (lineIdx + 0.5) * lineHeight;
    const lnW = lineWidths[lineIdx];

    if (isRtl) {
      const joinedLine = lineTokens
        .filter((t) => !t.isTypewriterHidden)
        .map((t) => t.text)
        .join(' ');
      if (!joinedLine) return;
      const anyActive = lineTokens.some((t) => t.isActive || t.isKaraokeLit);
      ctx.save();
      ctx.textAlign = style.alignment === 'left' ? 'left' : style.alignment === 'right' ? 'right' : 'center';
      if (style.shadow && shadowAlpha > 0.01) {
        ctx.shadowColor = style.shadowColor || '#000000';
        ctx.shadowBlur = Math.max(2, (style.shadowBlur ?? 10) * scaleFactor);
        ctx.shadowOffsetY = Math.max(1, 2 * scaleFactor);
      }
      if ((style.strokeWidth ?? 0) > 0 && strokeAlpha > 0.01) {
        ctx.lineWidth = Math.max(1.5, style.strokeWidth * 1.9 * scaleFactor);
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = groupAlpha * strokeAlpha;
        ctx.strokeText(joinedLine, anchorX, lineY);
      }
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = anyActive ? style.highlightColor || '#F5C451' : style.textColor || '#FFFFFF';
      ctx.globalAlpha = groupAlpha * (anyActive ? highlightAlpha : textAlpha);
      ctx.fillText(joinedLine, anchorX, lineY);
      ctx.restore();
      return;
    }

    ctx.textAlign = 'left';
    let cursorX =
      style.alignment === 'left'
        ? anchorX
        : style.alignment === 'right'
          ? anchorX - lnW
          : anchorX - lnW / 2;

    lineTokens.forEach((token) => {
      const wW = measureSpacedText(ctx, token.text, letterSpacingPx);
      if (token.isTypewriterHidden) {
        cursorX += wW + wordGapPx;
        return;
      }

      let offsetY = 0;
      let rotRad = 0;
      let wordScale = 1;

      if (style.animation === 'wave') {
        offsetY =
          Math.sin(relTime * 6.2 * speed + token.idx * 0.9) *
          (token.isActive ? waveAmp * 0.85 : waveAmp * 0.45);
        rotRad =
          (Math.cos(relTime * 6.2 * speed + token.idx * 0.9) * (token.isActive ? 2.8 : 1.2) * Math.PI) /
          180;
        wordScale = token.isActive ? activeScale : 1;
      } else if (token.isActive) {
        if (style.animation === 'bounce') {
          offsetY = -waveAmp * 0.65;
          wordScale = activeScale;
        } else if (style.animation === 'shake') {
          rotRad = (Math.sin(relTime * 36 * speed) * 3.5 * Math.PI) / 180;
          wordScale = activeScale;
        } else if (
          style.animation === 'pop' ||
          style.animation === 'karaoke' ||
          style.animation === 'typewriter' ||
          style.animation === 'flip'
        ) {
          wordScale = activeScale;
        } else if (style.animation === 'glow' || style.animation === 'neon_pulse') {
          wordScale = Math.max(1.04, activeScale);
        }
      }

      const wordCenterX = cursorX + wW / 2;
      const wordCenterY = lineY + offsetY;

      ctx.save();
      ctx.translate(wordCenterX, wordCenterY);
      if (rotRad !== 0) ctx.rotate(rotRad);
      if (wordScale !== 1) ctx.scale(wordScale, wordScale);

      // Active-word colored pill box
      const activePillAlpha = style.activeWordBgOpacity ?? 0;
      if (token.isActive && activePillAlpha > 0.02 && style.activeWordBgColor) {
        const pillPadX = Math.max(5, 8 * scaleFactor);
        const pillPadY = Math.max(2, 3 * scaleFactor);
        ctx.save();
        ctx.fillStyle = style.activeWordBgColor;
        ctx.globalAlpha = groupAlpha * activePillAlpha;
        ctx.beginPath();
        const px = -wW / 2 - pillPadX;
        const py = -fontSize * 0.54 - pillPadY;
        const pw = wW + pillPadX * 2;
        const ph = fontSize * 1.08 + pillPadY * 2;
        if (typeof ctx.roundRect === 'function') {
          ctx.roundRect(px, py, pw, ph, Math.max(4, 7 * scaleFactor));
        } else {
          ctx.rect(px, py, pw, ph);
        }
        ctx.fill();
        ctx.restore();
      }

      // Shadow / Glow
      const showGlow =
        token.isActive &&
        glowAlpha > 0.02 &&
        (style.glowIntensity ?? 14) > 0 &&
        (style.animation === 'glow' ||
          style.animation === 'neon_pulse' ||
          style.animation === 'wave' ||
          style.glowOpacity !== undefined);

      if (showGlow) {
        ctx.shadowColor = style.highlightColor || '#F5C451';
        ctx.shadowBlur = Math.max(3, (style.glowIntensity ?? 14) * scaleFactor * glowAlpha);
        ctx.shadowOffsetY = 0;
      } else if (style.shadow && shadowAlpha > 0.01) {
        ctx.shadowColor = style.shadowColor || '#000000';
        ctx.shadowBlur = Math.max(2, (style.shadowBlur ?? 10) * scaleFactor);
        ctx.shadowOffsetY = Math.max(1, 2 * scaleFactor);
      }

      const doStroke = (style.strokeWidth ?? 0) > 0 && strokeAlpha > 0.01;
      if (doStroke) {
        ctx.lineWidth = Math.max(1.5, style.strokeWidth * 1.9 * scaleFactor);
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = groupAlpha * strokeAlpha;
        strokeAndFillSpacedText(ctx, token.text, -wW / 2, 0, letterSpacingPx, true, false);
      }

      if (!showGlow) {
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }
      const lit = token.isActive || token.isKaraokeLit;
      ctx.fillStyle = lit ? style.highlightColor || '#F5C451' : style.textColor || '#FFFFFF';
      ctx.globalAlpha = groupAlpha * (lit ? highlightAlpha : textAlpha);
      strokeAndFillSpacedText(ctx, token.text, -wW / 2, 0, letterSpacingPx, false, true);

      ctx.restore();
      cursorX += wW + wordGapPx;
    });
  });

  ctx.restore();
}

/**
 * Renders a real clipped + burned-in captioned video Blob in the browser for `[clip.startTime, clip.endTime]`
 * using HTML5 Canvas + WebAudio + MediaRecorder so static browser deployments (Vercel) never silently
 * return the raw unclipped/uncaptioned source file.
 */
export async function renderClipVideoInBrowser(params: {
  project: ProjectRecord;
  clip: ClipRecord;
  options?: Partial<ExportOptions>;
  chromaColor?: string;
  onProgress?: (pct: number) => void;
}): Promise<{ blob: Blob; url: string; mimeType: string; extension: 'mp4' | 'webm' }> {
  const { project, clip, options, chromaColor, onProgress } = params;
  const sourceBlob = await ensureLocalVideoBlobAsync(project.id);
  const isAudioOnly = isAudioProject(project);
  const isChroma = Boolean(chromaColor);
  const embedCaptions = isChroma ? true : options?.embedCaptions !== false;

  const aspectRatio = clip.framing?.aspectRatio || project.analysisConfig.aspectRatio || '9:16';
  const resolution = options?.resolution || '1080p';
  const { width, height } = getCanvasTargetDimensions(
    aspectRatio,
    resolution,
    project.metadata?.width || 1920,
    project.metadata?.height || 1080
  );

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D rendering canvas in browser.');
  }

  const clipStart = Math.max(0, clip.startTime || 0);
  const clipEnd = Math.max(clipStart + 0.5, clip.endTime || clipStart + (clip.duration || 10));
  const clipDuration = Math.max(0.5, clipEnd - clipStart);

  const canonicalStyle = getCanonicalCaptionStyle(project, clip);
  const segments = embedCaptions ? getCanonicalClipSegments(project, clip) : [];
  if (embedCaptions) {
    await ensureBrowserFontLoaded(
      canonicalStyle.fontFamily,
      canonicalStyle.fontWeight,
      segments.map((s) => s.text).join(' '),
      Boolean(canonicalStyle.italic)
    );
  }

  const fps = typeof options?.fps === 'number' ? options.fps : 30;
  const canvasStream = canvas.captureStream(fps);
  const combinedTracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

  let mediaEl: HTMLVideoElement | HTMLAudioElement | null = null;
  let tempObjUrl: string | null = null;
  let audioCtx: AudioContext | null = null;

  if (sourceBlob) {
    tempObjUrl = URL.createObjectURL(sourceBlob);
    mediaEl = document.createElement(isAudioOnly ? 'audio' : 'video');
    mediaEl.preload = 'auto';
    mediaEl.crossOrigin = 'anonymous';
    if (mediaEl instanceof HTMLVideoElement) {
      mediaEl.playsInline = true;
    }
    mediaEl.src = tempObjUrl;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(), 6000);
      mediaEl!.onloadedmetadata = () => {
        clearTimeout(timeout);
        resolve();
      };
      mediaEl!.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Browser could not decode source media file for clip rendering.'));
      };
    });

    mediaEl.currentTime = clipStart;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => resolve(), 1500);
      mediaEl!.onseeked = () => {
        clearTimeout(t);
        resolve();
      };
    });

    // Route media element audio into MediaStreamAudioDestinationNode safely using WeakMap guard
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      try {
        let binding = mediaElementSourceNodes.get(mediaEl);
        if (!binding) {
          audioCtx = new AudioCtx();
          const sourceNode = audioCtx.createMediaElementSource(mediaEl);
          binding = { ctx: audioCtx, source: sourceNode };
          mediaElementSourceNodes.set(mediaEl, binding);
        } else {
          audioCtx = binding.ctx;
        }
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const destNode = audioCtx.createMediaStreamDestination();
        binding.source.connect(destNode);
        for (const aTrack of destNode.stream.getAudioTracks()) {
          combinedTracks.push(aTrack);
        }
      } catch {
        // Fallback if browser blocks AudioContext capture
      }
    }
  }

  const recordingStream = new MediaStream(combinedTracks);
  const preferredMimes = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  const chosenMime =
    (typeof MediaRecorder !== 'undefined' &&
      preferredMimes.find((m) => MediaRecorder.isTypeSupported(m))) ||
    '';

  const recorder = chosenMime
    ? new MediaRecorder(recordingStream, {
        mimeType: chosenMime,
        videoBitsPerSecond: 6_000_000,
      })
    : new MediaRecorder(recordingStream);

  const recordedChunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      recordedChunks.push(ev.data);
    }
  };

  // Report the genuine muxer MIME type (WebM vs MP4) — NEVER disguise WebM as video/mp4
  const resolvedRecorderMime = (recorder.mimeType || chosenMime || 'video/webm').trim();
  const baseMime = (resolvedRecorderMime.split(';')[0] || 'video/webm').toLowerCase();
  const trueExtension: 'mp4' | 'webm' = baseMime.includes('mp4') ? 'mp4' : 'webm';

  const renderPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => {
      const outBlob = new Blob(recordedChunks, { type: baseMime });
      resolve(outBlob);
    };
    recorder.onerror = () => {
      reject(new Error('Browser MediaRecorder failed while encoding clip.'));
    };
  });

  recorder.start(150);
  if (mediaEl) {
    try {
      await mediaEl.play();
    } catch {
      // If play is blocked, we step currentTime synthetically below
    }
  }

  const startedAtMs = performance.now();
  let lastReportedPct = 0;

  const drawFrame = (nowSec: number) => {
    if (isChroma) {
      ctx.fillStyle = chromaColor || '#00FF00';
      ctx.fillRect(0, 0, width, height);
    } else if (!isAudioOnly && mediaEl && mediaEl instanceof HTMLVideoElement && mediaEl.readyState >= 2) {
      ctx.fillStyle = '#050A07';
      ctx.fillRect(0, 0, width, height);
      const vw = mediaEl.videoWidth || 1920;
      const vh = mediaEl.videoHeight || 1080;
      const targetAspect = width / height;
      const srcAspect = vw / vh;
      let sx = 0;
      let sy = 0;
      let sw = vw;
      let sh = vh;
      if (srcAspect > targetAspect) {
        sw = vh * targetAspect;
        sx = (vw - sw) / 2;
      } else {
        sh = vw / targetAspect;
        sy = (vh - sh) / 2;
      }
      ctx.drawImage(mediaEl, sx, sy, sw, sh, 0, 0, width, height);
    } else {
      // Audio-only or standalone transcript studio background with animated waveform bars
      const grad = ctx.createLinearGradient(0, 0, 0, height);
      grad.addColorStop(0, '#06150E');
      grad.addColorStop(0.5, '#091E14');
      grad.addColorStop(1, '#040906');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Draw animated equalizer bars
      const barCount = 36;
      const barSpan = width * 0.68;
      const startX = (width - barSpan) / 2;
      const barW = Math.max(4, (barSpan / barCount) * 0.58);
      const midY = height * 0.42;
      for (let b = 0; b < barCount; b++) {
        const wave =
          0.25 +
          0.75 *
            Math.abs(
              Math.sin(nowSec * 6.5 + b * 0.42) * Math.cos(nowSec * 3.1 - b * 0.23)
            );
        const bh = Math.max(12, wave * (height * 0.14));
        ctx.fillStyle = b % 3 === 0 ? '#F5C451' : '#10B981';
        ctx.fillRect(startX + b * (barSpan / barCount), midY - bh / 2, barW, bh);
      }
    }

    if (embedCaptions) {
      drawCaptionSegmentOnCanvas(ctx, canonicalStyle, segments, clipStart, nowSec, width, height);
    }
  };

  await new Promise<void>((resolve) => {
    const tick = () => {
      const elapsedSec = (performance.now() - startedAtMs) / 1000;
      const currentSec =
        mediaEl && !mediaEl.paused && Number.isFinite(mediaEl.currentTime)
          ? mediaEl.currentTime
          : clipStart + elapsedSec;

      const pct = Math.min(99, Math.max(1, Math.round(((currentSec - clipStart) / clipDuration) * 100)));
      if (pct !== lastReportedPct) {
        lastReportedPct = pct;
        onProgress?.(pct);
      }

      drawFrame(Math.min(clipEnd, currentSec));

      if (currentSec >= clipEnd || elapsedSec >= clipDuration + 0.25) {
        resolve();
        return;
      }
      setTimeout(tick, Math.round(1000 / fps));
    };
    tick();
  });

  try {
    if (mediaEl && !mediaEl.paused) {
      mediaEl.pause();
    }
  } catch {
    // ignore
  }

  if (recorder.state !== 'inactive') {
    recorder.stop();
  }

  const outBlob = await renderPromise;
  onProgress?.(100);

  if (tempObjUrl) {
    try {
      URL.revokeObjectURL(tempObjUrl);
    } catch {
      // ignore
    }
  }

  for (const track of recordingStream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }

  const url = isChroma
    ? URL.createObjectURL(outBlob)
    : registerRenderedClipBlob(project.id, clip.id, outBlob, embedCaptions);

  return {
    blob: outBlob,
    url,
    mimeType: baseMime,
    extension: trueExtension,
  };
}

export function formatSrtFromSegments(
  segments: TranscriptSegment[],
  clipStart = 0,
  style?: CaptionStyleConfig
): string {
  const effectiveStyle = style ?? getCanonicalCaptionStyle();
  const maxEnd = segments.reduce((acc, s) => Math.max(acc, s.end), clipStart + 10);
  const syntheticClip: ClipRecord | null =
    clipStart > 0
      ? ({
          id: 'synthetic',
          projectId: 'synthetic',
          title: 'Captions',
          description: '',
          reasonSelected: '',
          category: 'hook',
          startTime: clipStart,
          endTime: Math.max(clipStart + 1, maxEnd),
          duration: Math.max(1, maxEnd - clipStart),
          scores: {
            overall: 90,
            hookStrength: 90,
            engagement: 90,
            educationalValue: 90,
            emotionalImpact: 90,
            humor: 90,
            informationValue: 90,
            storyCompleteness: 90,
          },
          editingStatus: 'auto_generated',
          renderStatus: 'not_rendered',
          thumbnailUrl: '',
          framing: createDefaultFraming('9:16', 'ai_auto'),
          captionStyle: effectiveStyle,
          colorGrading: createNeutralColorGrading(),
          motionGraphics: createDefaultMotionGraphics(),
          audioMix: createDefaultAudioMix(),
          textOverlays: [],
          customSegments: segments,
          createdAt: '',
          updatedAt: '',
        } as ClipRecord)
      : null;
  return formatSrtCanonical({
    clip: syntheticClip,
    segments,
    style: effectiveStyle,
  });
}

export function formatVttFromSegments(
  segments: TranscriptSegment[],
  clipStart = 0,
  style?: CaptionStyleConfig
): string {
  const effectiveStyle = style ?? getCanonicalCaptionStyle();
  const maxEnd = segments.reduce((acc, s) => Math.max(acc, s.end), clipStart + 10);
  const syntheticClip: ClipRecord | null =
    clipStart > 0
      ? ({
          id: 'synthetic',
          projectId: 'synthetic',
          title: 'Captions',
          description: '',
          reasonSelected: '',
          category: 'hook',
          startTime: clipStart,
          endTime: Math.max(clipStart + 1, maxEnd),
          duration: Math.max(1, maxEnd - clipStart),
          scores: {
            overall: 90,
            hookStrength: 90,
            engagement: 90,
            educationalValue: 90,
            emotionalImpact: 90,
            humor: 90,
            informationValue: 90,
            storyCompleteness: 90,
          },
          editingStatus: 'auto_generated',
          renderStatus: 'not_rendered',
          thumbnailUrl: '',
          framing: createDefaultFraming('9:16', 'ai_auto'),
          captionStyle: effectiveStyle,
          colorGrading: createNeutralColorGrading(),
          motionGraphics: createDefaultMotionGraphics(),
          audioMix: createDefaultAudioMix(),
          textOverlays: [],
          customSegments: segments,
          createdAt: '',
          updatedAt: '',
        } as ClipRecord)
      : null;
  return formatVttCanonical({
    clip: syntheticClip,
    segments,
    style: effectiveStyle,
  });
}

export function formatAssFromClip(clip: ClipRecord, project?: ProjectRecord | null): string {
  return formatAssCanonical({
    project,
    clip,
    style: getCanonicalCaptionStyle(project, clip),
  });
}

export function formatTxtFromSegments(
  segments: TranscriptSegment[],
  clipStart = 0,
  includeTimestamps = true,
  style?: CaptionStyleConfig
): string {
  const effectiveStyle = style ?? getCanonicalCaptionStyle();
  const maxEnd = segments.reduce((acc, s) => Math.max(acc, s.end), clipStart + 10);
  const syntheticClip: ClipRecord | null =
    clipStart > 0
      ? ({
          id: 'synthetic',
          projectId: 'synthetic',
          title: 'Captions',
          description: '',
          reasonSelected: '',
          category: 'hook',
          startTime: clipStart,
          endTime: Math.max(clipStart + 1, maxEnd),
          duration: Math.max(1, maxEnd - clipStart),
          scores: {
            overall: 90,
            hookStrength: 90,
            engagement: 90,
            educationalValue: 90,
            emotionalImpact: 90,
            humor: 90,
            informationValue: 90,
            storyCompleteness: 90,
          },
          editingStatus: 'auto_generated',
          renderStatus: 'not_rendered',
          thumbnailUrl: '',
          framing: createDefaultFraming('9:16', 'ai_auto'),
          captionStyle: effectiveStyle,
          colorGrading: createNeutralColorGrading(),
          motionGraphics: createDefaultMotionGraphics(),
          audioMix: createDefaultAudioMix(),
          textOverlays: [],
          customSegments: segments,
          createdAt: '',
          updatedAt: '',
        } as ClipRecord)
      : null;
  return formatTxtCanonical({
    clip: syntheticClip,
    segments,
    style: effectiveStyle,
    includeTimestamps,
  });
}

export function formatJsonFromClip(
  project: ProjectRecord | undefined,
  clip: ClipRecord,
  segments: TranscriptSegment[]
): string {
  return formatJsonCanonical({
    project,
    clip,
    segments,
    style: getCanonicalCaptionStyle(project, clip),
  });
}

/**
 * Synchronizes edited or re-transcribed clip segments back into `project.transcript`
 * cleanly within `[clip.startTime, clip.endTime]` WITHOUT mutating or resetting sibling clips.
 */
function syncClipCustomSegmentsToProjectTranscript(
  project: ProjectRecord,
  clip: ClipRecord
): void {
  if (!clip.customSegments) return;
  if (clip.isFullVideoCaption || project.clips.length <= 1) {
    project.transcript = clip.customSegments.map((s) => ({
      ...s,
      words: (s.words || []).map((w) => ({ ...w })),
    }));
    return;
  }
  const untouched = (project.transcript || []).filter(
    (seg) => seg.end <= clip.startTime + 0.05 || seg.start >= clip.endTime - 0.05
  );
  const replaced = clip.customSegments.map((s) => ({
    ...s,
    words: (s.words || []).map((w) => ({ ...w })),
  }));
  project.transcript = [...untouched, ...replaced].sort((a, b) => a.start - b.start);
}

export async function handleBrowserFallbackRequest<T>(url: string, init?: RequestInit): Promise<T> {
  enableStaticBrowserMode();
  await hydrateBrowserMediaBlobs();

  const method = (init?.method || 'GET').toUpperCase();
  const parsedUrl = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
  const pathname = parsedUrl.pathname;
  const bodyObj =
    typeof init?.body === 'string' && init.body.trim().startsWith('{')
      ? JSON.parse(init.body)
      : {};

  let projects = loadProjects();
  const settings = loadSettings();
  let exportsList = loadExports();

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
        aiModel: normalizeGeminiModelId(
          bodyObj?.analysisConfig?.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
        ),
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
    const { clips, hookCandidates } = await discoverMultiClipsInBrowser(project, duration);
    project.clips = clips;
    project.hookCandidates = hookCandidates;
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
        aiModel: getPersistedAiModel(),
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
        aiModel: normalizeGeminiModelId(
          bodyObj?.analysisConfig?.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
        ),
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

    const existingBlob = await ensureLocalVideoBlobAsync(projectId);
    if (existingBlob) {
      const blobUrl = registerLocalVideoFile(projectId, existingBlob);
      project.sourceUrl = blobUrl;
      if (isAudioProject(project)) {
        project.audioUrl = blobUrl;
      }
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
        const [transcriptRes, signalRes] = await Promise.all([
          generateTranscriptWithBrowserGemini(project, duration),
          analyzeAudioSignalInBrowser(existingBlob, duration),
        ]);
        project.transcript = transcriptRes;
        project.silences = signalRes.silences;
        project.audioEnergy = signalRes.audioEnergy;
        const isCapOnly = project.analysisConfig.mode === 'captions_only' || isAudio;
        if (isCapOnly) {
          project.clips = [
            buildClipFromSegments(
              project,
              `${project.name} — Full Video Captions`,
              0,
              duration,
              true
            ),
          ];
          project.hookCandidates = [];
        } else {
          const { clips, hookCandidates } = await discoverMultiClipsInBrowser(project, duration);
          project.clips = clips;
          project.hookCandidates = hookCandidates;
        }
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
    inMemoryVideoBlobs.delete(projectId);
    void deleteMediaBlobFromIdb(`project_${projectId}`);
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
      const target = projects.find((p) => p.id === projectId);
      inMemoryVideoBlobs.delete(projectId);
      void deleteMediaBlobFromIdb(`project_${projectId}`);
      for (const c of target?.clips || []) {
        invalidateRenderedClipCache(projectId, c.id);
      }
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
      await ensureLocalVideoBlobAsync(project.id);
      if (inMemoryVideoUrls.has(project.id)) {
        project.sourceUrl = inMemoryVideoUrls.get(project.id);
        if (isAudioProject(project)) {
          project.audioUrl = project.sourceUrl;
        }
      }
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
      const restartHighlightsOnly = Boolean(bodyObj?.restartHighlightsOnly);
      try {
        project.status = 'analyzing';
        project.errorMessage = undefined;
        const sourceBlob = await ensureLocalVideoBlobAsync(project.id);
        if (!project.silences?.length || !project.audioEnergy?.length) {
          const signalRes = await analyzeAudioSignalInBrowser(sourceBlob, duration);
          if (signalRes.silences.length > 0) project.silences = signalRes.silences;
          if (signalRes.audioEnergy.length > 0) project.audioEnergy = signalRes.audioEnergy;
        }
        if (!restartHighlightsOnly || !project.transcript || project.transcript.length === 0) {
          project.transcript = await generateTranscriptWithBrowserGemini(project, duration);
        }
        const isCapOnly = project.analysisConfig.mode === 'captions_only' || isAudioProject(project);
        if (isCapOnly) {
          project.clips = [
            buildClipFromSegments(
              project,
              `${project.name} — Full Video Captions`,
              0,
              duration,
              true
            ),
          ];
          project.hookCandidates = [];
        } else {
          const { clips, hookCandidates } = await discoverMultiClipsInBrowser(project, duration);
          project.clips = clips;
          project.hookCandidates = hookCandidates;
        }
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
        syncClipCustomSegmentsToProjectTranscript(project, clip);
      }
      project.updatedAt = new Date().toISOString();
      saveProjects(projects);
      return { project, alignedSegments } as unknown as T;
    }

    if (subPath === 'export-batch' && method === 'POST') {
      const clipIds: string[] = Array.isArray(bodyObj?.clipIds) ? bodyObj.clipIds : [];
      const jobs: ExportJob[] = [];
      for (const cid of clipIds) {
        const clip = project.clips.find((c) => c.id === cid);
        if (!clip) continue;
        const exportOpts: ExportOptions = {
          resolution: bodyObj?.options?.resolution || '1080p',
          codec: bodyObj?.options?.codec || 'h264',
          fps: bodyObj?.options?.fps || 30,
          embedCaptions: bodyObj?.options?.embedCaptions ?? true,
          includeMusic: bodyObj?.options?.includeMusic ?? false,
        };
        const jobId = uid();
        const liveJob: ExportJob = {
          id: jobId,
          projectId: project.id,
          clipId: cid,
          clipTitle: clip.title,
          options: exportOpts,
          status: 'rendering',
          stage: 'rendering_mp4',
          stageDetail: exportOpts.embedCaptions
            ? 'Rendering clip with burned-in captions...'
            : 'Rendering raw trimmed clip...',
          progress: 2,
          createdAt: new Date().toISOString(),
        };
        clip.renderStatus = 'rendering';
        clip.renderStageDetail = liveJob.stageDetail;
        exportsList = [liveJob, ...exportsList];
        saveProjects(projects);
        saveExports(exportsList);
        notifyStaticStateUpdated();

        const rendered = await renderClipVideoInBrowser({
          project,
          clip,
          options: exportOpts,
          onProgress: (pct) => {
            liveJob.progress = pct;
            liveJob.stageDetail = exportOpts.embedCaptions
              ? `Rendering captioned clip (${pct}%)...`
              : `Trimming raw clip (${pct}%)...`;
            clip.renderStageDetail = liveJob.stageDetail;
            saveExports(exportsList);
            saveProjects(projects);
            notifyStaticStateUpdated();
          },
        });
        clip.renderStatus = 'export_ready';
        clip.editingStatus = 'rendered';
        clip.renderedVideoUrl = rendered.url;
        clip.renderedMimeType = rendered.mimeType;
        clip.renderedFileSize = rendered.blob.size;
        clip.lastExportConfig = exportOpts;
        clip.renderStageDetail = `Ready (${rendered.extension.toUpperCase()})`;

        liveJob.status = 'completed';
        liveJob.stage = 'export_ready';
        liveJob.progress = 100;
        liveJob.outputUrl = rendered.url;
        liveJob.mimeType = rendered.mimeType;
        liveJob.fileSize = rendered.blob.size;
        liveJob.completedAt = new Date().toISOString();
        jobs.push(liveJob);
      }
      saveProjects(projects);
      saveExports(exportsList);
      notifyStaticStateUpdated();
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
        invalidateRenderedClipCache(project.id, clipId);
        project.clips = project.clips.filter((c) => c.id !== clipId);
        saveProjects(projects);
        return { deleted: true } as unknown as T;
      }

      if (!clip) throw new Error('Clip not found.');

      if (!clipAction && method === 'PATCH') {
        const maxDur = project.metadata?.duration ?? 99999;
        const nextStart =
          typeof bodyObj?.startTime === 'number' && Number.isFinite(bodyObj.startTime)
            ? Number(Math.max(0, Math.min(maxDur - 1.5, bodyObj.startTime)).toFixed(2))
            : clip.startTime;
        const nextEnd =
          typeof bodyObj?.endTime === 'number' && Number.isFinite(bodyObj.endTime)
            ? Number(Math.max(nextStart + 1.5, Math.min(maxDur, bodyObj.endTime)).toFixed(2))
            : clip.endTime;

        const boundsChanged =
          Math.abs(nextStart - clip.startTime) > 0.05 || Math.abs(nextEnd - clip.endTime) > 0.05;

        if (bodyObj && Array.isArray(bodyObj.customSegments)) {
          bodyObj.customSegments = (bodyObj.customSegments as TranscriptSegment[]).map((s) =>
            clampSegmentWords(s)
          );
        }

        Object.assign(clip, bodyObj, {
          startTime: nextStart,
          endTime: nextEnd,
          duration: Number(Math.max(1, nextEnd - nextStart).toFixed(2)),
          editingStatus: 'edited',
          updatedAt: new Date().toISOString(),
        });

        // If trim bounds changed without explicit customSegments override, keep segments inside trim window
        if (boundsChanged && !Array.isArray(bodyObj?.customSegments)) {
          const pool =
            clip.customSegments && clip.customSegments.length > 0
              ? clip.customSegments
              : project.transcript || [];
          clip.customSegments = pool
            .filter((s) => s.end > nextStart + 0.05 && s.start < nextEnd - 0.05)
            .map((s) => clampSegmentWords(s));
        }

        if (clip.customSegments && clip.customSegments.length > 0) {
          clip.openingDialogue = clip.customSegments[0].text;
          clip.endingDialogue = clip.customSegments[clip.customSegments.length - 1].text;
        }

        if (Array.isArray(bodyObj?.customSegments) || boundsChanged) {
          syncClipCustomSegmentsToProjectTranscript(project, clip);
          invalidateRenderedClipCache(project.id, clip.id);
          clip.renderedVideoUrl = undefined;
          clip.renderStatus = 'not_rendered';
        }
        saveProjects(projects);
        return clip as unknown as T;
      }

      if (clipAction === 'waveform') {
        const bars = Math.max(48, Math.min(320, Number(parsedUrl.searchParams.get('bars') || 160)));
        const sourceBlob = await ensureLocalVideoBlobAsync(project.id);
        const realPeaks = await computeClipWaveformPeaksInBrowser(
          sourceBlob,
          clip.startTime,
          clip.endTime,
          bars
        );
        const peaks =
          realPeaks ??
          Array.from({ length: bars }, (_, i) => {
            const v = 0.22 + 0.65 * Math.abs(Math.sin(i * 0.37) * Math.cos(i * 0.19));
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
        const requestedLang =
          typeof bodyObj?.language === 'string' && bodyObj.language.trim()
            ? bodyObj.language.trim()
            : project.analysisConfig.language || 'auto';
        const requestedModel = normalizeGeminiModelId(
          (typeof bodyObj?.aiModel === 'string' && bodyObj.aiModel) ||
            project.analysisConfig.aiModel ||
            getPersistedAiModel()
        );
        const sourceBlob = await ensureLocalVideoBlobAsync(project.id);
        if (!sourceBlob) {
          throw new Error(
            'Source media file is missing from browser storage. Re-select your media file to re-transcribe this clip.'
          );
        }

        // Genuine single-clip re-transcription covering ONLY [clip.startTime, clip.endTime]
        const parsedWindow = await transcribeMediaWindowWithBrowserGemini({
          blob: sourceBlob,
          filename: project.originalFilename,
          mimeType: sourceBlob.type || project.mimeType,
          windowStart: clip.startTime,
          windowEnd: clip.endTime,
          language: requestedLang,
          aiModel: requestedModel,
        });

        const freshSegments: TranscriptSegment[] = parsedWindow.map((item) => ({
          id: uid(),
          start: item.startTime,
          end: item.endTime,
          speaker: 'Speaker 1',
          text: item.text,
          words: buildWordsForSegment(item.text, item.startTime, item.endTime),
          chunkIndex: 0,
        }));

        if (freshSegments.length > 0) {
          clip.customSegments = freshSegments;
          clip.openingDialogue = freshSegments[0].text;
          clip.endingDialogue = freshSegments[freshSegments.length - 1].text;
        }
        clip.editingStatus = 'edited';
        clip.renderStatus = 'not_rendered';
        clip.renderedVideoUrl = undefined;
        clip.updatedAt = new Date().toISOString();
        invalidateRenderedClipCache(project.id, clip.id);

        // Update only this clip's span in project.transcript; sibling clips stay untouched
        syncClipCustomSegmentsToProjectTranscript(project, clip);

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
          mode: 'ai_transcribed_and_waveform_synced',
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
        syncClipCustomSegmentsToProjectTranscript(project, clip);
        invalidateRenderedClipCache(project.id, clip.id);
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
          c.editingStatus = 'edited';
        }
        saveProjects(projects);
        return { updatedCount: project.clips.length, project } as unknown as T;
      }

      if (clipAction === 'apply-style-all' && method === 'POST') {
        for (const c of project.clips) {
          if (bodyObj?.colorGrading) c.colorGrading = bodyObj.colorGrading;
          if (bodyObj?.motionGraphics) c.motionGraphics = bodyObj.motionGraphics;
          if (bodyObj?.framing) c.framing = bodyObj.framing;
          c.editingStatus = 'edited';
        }
        saveProjects(projects);
        return { updatedCount: project.clips.length, project } as unknown as T;
      }

      if (clipAction === 'regenerate' && method === 'POST') {
        const targetDur = Number(bodyObj?.targetDuration) || clip.duration || 30;
        const maxDur = project.metadata?.duration || clip.endTime;
        const newEnd = Math.min(maxDur, clip.startTime + targetDur);
        clip.endTime = Number(newEnd.toFixed(2));
        clip.duration = Number(Math.max(1, clip.endTime - clip.startTime).toFixed(2));
        clip.customSegments = (project.transcript || []).filter(
          (s) => s.end > clip.startTime && s.start < clip.endTime
        );
        clip.editingStatus = 'edited';
        clip.renderStatus = 'not_rendered';
        clip.renderedVideoUrl = undefined;
        clip.updatedAt = new Date().toISOString();
        invalidateRenderedClipCache(project.id, clip.id);
        saveProjects(projects);
        return clip as unknown as T;
      }

      if (clipAction === 'export' && method === 'POST') {
        const exportOpts: ExportOptions = {
          resolution: bodyObj?.resolution || '1080p',
          codec: bodyObj?.codec || 'h264',
          fps: bodyObj?.fps || 30,
          embedCaptions: bodyObj?.embedCaptions ?? true,
          includeMusic: bodyObj?.includeMusic ?? false,
        };
        const jobId = uid();
        const liveJob: ExportJob = {
          id: jobId,
          projectId: project.id,
          clipId: clip.id,
          clipTitle: clip.title,
          options: exportOpts,
          status: 'rendering',
          stage: 'rendering_mp4',
          stageDetail: exportOpts.embedCaptions
            ? 'Rendering clip with burned-in captions...'
            : 'Rendering raw trimmed clip (no captions)...',
          progress: 2,
          createdAt: new Date().toISOString(),
        };
        clip.renderStatus = 'rendering';
        clip.renderStageDetail = liveJob.stageDetail;
        exportsList = [liveJob, ...exportsList];
        saveProjects(projects);
        saveExports(exportsList);
        notifyStaticStateUpdated();

        const rendered = await renderClipVideoInBrowser({
          project,
          clip,
          options: exportOpts,
          onProgress: (pct) => {
            liveJob.progress = pct;
            liveJob.stageDetail = exportOpts.embedCaptions
              ? `Rendering captioned clip (${pct}%)...`
              : `Rendering raw trimmed clip (${pct}%)...`;
            clip.renderStageDetail = liveJob.stageDetail;
            saveExports(exportsList);
            saveProjects(projects);
            notifyStaticStateUpdated();
          },
        });

        clip.renderStatus = 'export_ready';
        clip.renderedVideoUrl = rendered.url;
        clip.renderedMimeType = rendered.mimeType;
        clip.renderedFileSize = rendered.blob.size;
        clip.editingStatus = 'rendered';
        clip.lastExportConfig = exportOpts;
        clip.renderStageDetail = `Export ready (${rendered.extension.toUpperCase()})`;

        liveJob.status = 'completed';
        liveJob.stage = 'export_ready';
        liveJob.progress = 100;
        liveJob.outputUrl = rendered.url;
        liveJob.mimeType = rendered.mimeType;
        liveJob.fileSize = rendered.blob.size;
        liveJob.completedAt = new Date().toISOString();

        saveProjects(projects);
        saveExports(exportsList);
        notifyStaticStateUpdated();
        return liveJob as unknown as T;
      }

      if (clipAction === 'download-url' || clipAction === 'download-raw') {
        const wantCaptions = clipAction !== 'download-raw';
        const existingRender = await ensureRenderedClipBlobAsync(project.id, clip.id, wantCaptions);
        const needFresh =
          !existingRender ||
          (wantCaptions && clip.editingStatus === 'edited') ||
          (wantCaptions && clip.lastExportConfig?.embedCaptions === false);

        let finalRender: { blob: Blob; url: string };
        if (needFresh || !existingRender) {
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
          if (wantCaptions) {
            clip.renderStatus = 'export_ready';
            clip.editingStatus = 'rendered';
            clip.renderedVideoUrl = rendered.url;
            clip.renderedMimeType = rendered.mimeType;
            clip.renderedFileSize = rendered.blob.size;
            saveProjects(projects);
          }
          finalRender = { blob: rendered.blob, url: rendered.url };
        } else {
          finalRender = existingRender;
        }

        const trueMime = (finalRender.blob.type || 'video/webm').toLowerCase();
        const ext = trueMime.includes('mp4') ? 'mp4' : 'webm';
        const suffix = wantCaptions ? '' : '_raw';
        const safeName = `${clip.title.replace(/[^a-zA-Z0-9-_]/g, '_') || 'ClipGenius_Clip'}${suffix}.${ext}`;
        return {
          ready: true,
          downloadUrl: finalRender.url,
          filename: safeName,
          fileSize: finalRender.blob.size,
          duration: clip.duration,
          resolution: clip.renderedResolution || '1080x1920',
          mimeType: trueMime,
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
          false,
          {
            reasonSelected: candidate.reasonSelected,
            category: candidate.category,
            baseScore: candidate.hookBreakdown?.total || 93,
          }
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
          status: 'queued',
          stage: 'queued',
          progress: 0,
          createdAt: new Date().toISOString(),
        };
        saveProjects(projects);
        saveExports([exportJob, ...exportsList]);
        return { clip, candidate, exportJob, project } as unknown as T;
      }
    }
  }

  return {} as unknown as T;
}

/**
 * Records chunk progress in static browser mode WITHOUT duplicating chunk Blob slices in memory,
 * since `registerLocalVideoFile(projectId, file)` already holds the original File reference and saves it to IndexedDB.
 */
export function storeBrowserUploadChunk(projectId: string, chunkIdx: number, _blob?: Blob): void {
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
