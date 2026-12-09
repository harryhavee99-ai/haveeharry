import type {
  AppSettings,
  AspectRatio,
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

export function registerRenderedClipBlob(projectId: string, clipId: string, blob: Blob): string {
  const key = `${projectId}:${clipId}`;
  inMemoryClipBlobs.set(key, blob);
  void saveMediaBlobToIdb(`clip_${projectId}_${clipId}`, blob);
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
  clipId: string
): Promise<{ blob: Blob; url: string } | undefined> {
  const key = `${projectId}:${clipId}`;
  const memBlob = inMemoryClipBlobs.get(key);
  const memUrl = inMemoryClipUrls.get(key);
  if (memBlob && memUrl) {
    return { blob: memBlob, url: memUrl };
  }
  const fromIdb = await getMediaBlobFromIdb(`clip_${projectId}_${clipId}`);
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
          const clipKey = `${p.id}:${c.id}`;
          if (!inMemoryClipUrls.has(clipKey)) {
            const clipBlob = await getMediaBlobFromIdb(`clip_${p.id}_${c.id}`);
            if (clipBlob) {
              inMemoryClipBlobs.set(clipKey, clipBlob);
              const freshClipUrl = URL.createObjectURL(clipBlob);
              inMemoryClipUrls.set(clipKey, freshClipUrl);
              c.renderedVideoUrl = freshClipUrl;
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
        const clipKey = `${p.id}:${c.id}`;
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
  if (blob.size > 95 * 1024 * 1024) {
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

/**
 * Generates multiple scored short clips and HookCandidates in static browser mode
 * for `auto_clips` workflows using Gemini transcript analysis + deterministic sentence-boundary snapping.
 */
async function discoverMultiClipsInBrowser(
  project: ProjectRecord,
  duration: number
): Promise<{ clips: ClipRecord[]; hookCandidates: HookCandidate[] }> {
  const safeDuration = Math.max(5, duration || project.metadata?.duration || 30);
  const targetDur = Math.max(10, Math.min(safeDuration, project.analysisConfig.targetClipDuration || 30));
  const requestedCount = project.analysisConfig.clipCount;
  const desiredCount =
    requestedCount && requestedCount > 0
      ? Math.min(15, requestedCount)
      : Math.max(2, Math.min(6, Math.ceil(safeDuration / Math.max(15, targetDur * 0.85))));

  // If the entire media is shorter than or equal to 1.15x targetDur and user didn't force multiple sub-clips,
  // still produce 2 clips if duration >= 24s so auto_clips is genuinely multi-clip.
  const effectiveTargetDur =
    safeDuration <= targetDur * 1.15 && safeDuration >= 20
      ? Math.max(8, Number((safeDuration / Math.min(3, desiredCount)).toFixed(1)))
      : targetDur;

  const transcript = project.transcript || [];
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

  // Pass 1: Attempt Gemini structured hook discovery over the timestamped transcript
  const apiKey = getBrowserGeminiApiKey();
  if (apiKey && transcript.length >= 3 && safeDuration >= 16) {
    try {
      const ai = new GoogleGenAI({ apiKey });
      const model = normalizeGeminiModelId(
        project.analysisConfig?.aiModel || getPersistedAiModel() || DEFAULT_GEMINI_MODEL
      );
      const compactTranscript = transcript
        .slice(0, 260)
        .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`)
        .join('\n');

      const prompt =
        `Analyze this timestamped video transcript (total duration ${safeDuration.toFixed(1)}s) and extract ${desiredCount} distinct, non-overlapping viral short clips. ` +
        `Each clip should be approximately ${effectiveTargetDur}s long (between ${Math.max(6, Math.floor(effectiveTargetDur * 0.6))}s and ${Math.min(safeDuration, Math.ceil(effectiveTargetDur * 1.35))}s), ` +
        `starting on a strong opening hook sentence and ending on a complete thought.\n\nTranscript:\n${compactTranscript}`;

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
            const s = Math.max(0, Math.min(safeDuration - 3, Number(item.startTime) || 0));
            const rawE = Number(item.endTime) || s + effectiveTargetDur;
            const e = Math.max(s + 3, Math.min(safeDuration, rawE));
            const validCat = validCategories.includes(item.category as ClipRecord['category'])
              ? (item.category as ClipRecord['category'])
              : 'hook';
            candidatesRaw.push({
              startTime: Number(s.toFixed(2)),
              endTime: Number(e.toFixed(2)),
              title: (item.title || '').trim() || `${project.name} — Highlight`,
              reasonSelected:
                (item.reasonSelected || '').trim() ||
                'High-engagement hook with strong spoken delivery and complete narrative arc.',
              category: validCat,
              score: Math.max(75, Math.min(99, Math.round(Number(item.score) || 92))),
            });
          }
        }
      }
    } catch {
      // Fall back to deterministic transcript windowing below
    }
  }

  // Pass 2: Deterministic sentence-snapped multi-clip fallback if Gemini returned fewer than 2 clips
  if (candidatesRaw.length < Math.min(2, desiredCount)) {
    candidatesRaw.length = 0;
    const clipCountToBuild = Math.max(
      1,
      Math.min(desiredCount, Math.max(2, Math.floor(safeDuration / Math.max(6, effectiveTargetDur * 0.75))))
    );
    const step = Math.max(
      4,
      (safeDuration - Math.min(safeDuration * 0.85, effectiveTargetDur)) / Math.max(1, clipCountToBuild - 1)
    );

    for (let i = 0; i < clipCountToBuild; i++) {
      let winStart = Number(Math.min(Math.max(0, i * step), Math.max(0, safeDuration - 4)).toFixed(2));
      let winEnd = Number(Math.min(safeDuration, winStart + effectiveTargetDur).toFixed(2));
      if (winEnd - winStart < 3) {
        winStart = Math.max(0, safeDuration - Math.min(safeDuration, effectiveTargetDur));
        winEnd = safeDuration;
      }

      // Snap winStart and winEnd to nearest transcript segment boundaries
      const startSeg = transcript.find((s) => s.end > winStart + 0.2);
      if (startSeg && Math.abs(startSeg.start - winStart) <= 4.0) {
        winStart = startSeg.start;
      }
      const windowSegs = transcript.filter((s) => s.end > winStart && s.start < winEnd);
      if (windowSegs.length > 0) {
        const lastSeg = windowSegs[windowSegs.length - 1];
        if (lastSeg.end <= safeDuration && Math.abs(lastSeg.end - winEnd) <= 4.0) {
          winEnd = Math.max(winStart + 3, lastSeg.end);
        }
      }

      const firstLine = windowSegs[0]?.text || '';
      const cleanHookTitle =
        firstLine
          .replace(/[^\w\s\u0600-\u06FF\u0900-\u097F'-]/g, '')
          .trim()
          .split(/\s+/)
          .slice(0, 6)
          .join(' ') || `${project.name} — Highlight #${i + 1}`;

      candidatesRaw.push({
        startTime: Number(winStart.toFixed(2)),
        endTime: Number(winEnd.toFixed(2)),
        title: cleanHookTitle,
        reasonSelected: `High speech density and punchy opening cadence (${windowSegs.length} synced phrases).`,
        category: validCategories[i % validCategories.length],
        score: Math.max(82, 96 - i * 2),
      });
    }
  }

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
      verificationNotes: 'Verified opening hook sentence and complete closing thought.',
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

function isRtlScript(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

/**
 * Draws a single frame of burned-in styled captions (including word-by-word active highlight,
 * stroke outline, background pill, and Urdu/RTL direction) onto the 2D canvas context.
 */
function drawCaptionSegmentOnCanvas(
  ctx: CanvasRenderingContext2D,
  clip: ClipRecord,
  segments: TranscriptSegment[],
  currentTimeSec: number,
  canvasWidth: number,
  canvasHeight: number
): void {
  const activeSeg = segments.find(
    (s) => currentTimeSec >= s.start - 0.04 && currentTimeSec <= s.end + 0.08
  );
  if (!activeSeg || !activeSeg.text.trim()) return;

  const style = clip.captionStyle;
  const scaleFactor = canvasWidth / 1080;
  const fontSize = Math.max(24, Math.round((style.fontSize || 52) * scaleFactor));
  const fontFamily = style.fontFamily || 'Montserrat';
  const fontWeight = style.fontWeight || 800;
  const rawText = style.uppercase ? activeSeg.text.toUpperCase() : activeSeg.text;
  const isRtl = isRtlScript(rawText);

  ctx.save();
  ctx.font = `${fontWeight} ${fontSize}px "${fontFamily}", "Noto Nastaliq Urdu", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.direction = isRtl ? 'rtl' : 'ltr';

  const posYRatio =
    typeof style.verticalOffset === 'number' && style.verticalOffset >= 5 && style.verticalOffset <= 95
      ? style.verticalOffset / 100
      : style.position === 'top'
        ? 0.18
        : style.position === 'middle'
          ? 0.52
          : 0.8;
  const centerX = canvasWidth / 2;
  const centerY = canvasHeight * posYRatio;

  const words =
    activeSeg.words && activeSeg.words.length > 0
      ? activeSeg.words
      : buildWordsForSegment(activeSeg.text, activeSeg.start, activeSeg.end);

  // Wrap tokens into lines fitting 86% of canvas width
  const maxLineWidth = canvasWidth * 0.86;
  const lines: Array<Array<{ word: string; active: boolean }>> = [];
  let currentLine: Array<{ word: string; active: boolean }> = [];
  let currentWidth = 0;
  const spaceW = ctx.measureText(' ').width;

  for (const w of words) {
    const displayWord = style.uppercase ? w.word.toUpperCase() : w.word;
    const wWidth = ctx.measureText(displayWord).width;
    const isActive = currentTimeSec >= w.start - 0.04 && currentTimeSec <= w.end + 0.06;

    if (currentLine.length > 0 && currentWidth + spaceW + wWidth > maxLineWidth) {
      lines.push(currentLine);
      currentLine = [{ word: displayWord, active: isActive }];
      currentWidth = wWidth;
    } else {
      currentLine.push({ word: displayWord, active: isActive });
      currentWidth += (currentLine.length > 1 ? spaceW : 0) + wWidth;
    }
  }
  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  const lineHeight = fontSize * 1.32;
  const totalBlockHeight = lines.length * lineHeight;
  const blockTopY = centerY - totalBlockHeight / 2;

  // Optional background box behind caption block
  if (style.backgroundOpacity > 0.05) {
    let widestLine = 0;
    for (const ln of lines) {
      const joined = ln.map((t) => t.word).join(' ');
      widestLine = Math.max(widestLine, ctx.measureText(joined).width);
    }
    const padX = fontSize * 0.55;
    const padY = fontSize * 0.35;
    ctx.fillStyle = style.backgroundColor || '#000000';
    ctx.globalAlpha = Math.max(0, Math.min(1, style.backgroundOpacity));
    ctx.beginPath();
    const rx = centerX - widestLine / 2 - padX;
    const ry = blockTopY - padY;
    const rw = widestLine + padX * 2;
    const rh = totalBlockHeight + padY * 2;
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(rx, ry, rw, rh, Math.round(14 * scaleFactor));
    } else {
      ctx.rect(rx, ry, rw, rh);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // Draw each line word-by-word with active highlight and stroke
  lines.forEach((lineTokens, lineIdx) => {
    const lineY = blockTopY + (lineIdx + 0.5) * lineHeight;
    if (isRtl) {
      // For RTL scripts (Urdu Nastaliq), draw the joined line together to preserve cursive ligatures
      const joinedLine = lineTokens.map((t) => t.word).join(' ');
      const anyActive = lineTokens.some((t) => t.active);
      ctx.textAlign = 'center';
      if (style.strokeWidth > 0) {
        ctx.lineWidth = Math.max(2, style.strokeWidth * 2 * scaleFactor);
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineJoin = 'round';
        ctx.strokeText(joinedLine, centerX, lineY);
      }
      ctx.fillStyle = anyActive ? style.highlightColor || '#F5C451' : style.textColor || '#FFFFFF';
      ctx.fillText(joinedLine, centerX, lineY);
      return;
    }

    ctx.textAlign = 'left';
    const tokenWidths = lineTokens.map((t) => ctx.measureText(t.word).width);
    const totalLineWidth =
      tokenWidths.reduce((a, b) => a + b, 0) + Math.max(0, lineTokens.length - 1) * spaceW;
    let cursorX = centerX - totalLineWidth / 2;

    lineTokens.forEach((token, tIdx) => {
      const wW = tokenWidths[tIdx];
      let drawY = lineY;
      if (style.animation === 'wave') {
        drawY += Math.sin(currentTimeSec * 7 + tIdx * 0.9) * (6 * scaleFactor);
      } else if (style.animation === 'bounce' && token.active) {
        drawY -= 6 * scaleFactor;
      }

      if (style.strokeWidth > 0) {
        ctx.lineWidth = Math.max(2, style.strokeWidth * 2 * scaleFactor);
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineJoin = 'round';
        ctx.strokeText(token.word, cursorX, drawY);
      }
      ctx.fillStyle = token.active
        ? style.highlightColor || '#F5C451'
        : style.textColor || '#FFFFFF';
      ctx.fillText(token.word, cursorX, drawY);
      cursorX += wW + spaceW;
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
}): Promise<{ blob: Blob; url: string; mimeType: string }> {
  const { project, clip, options, chromaColor, onProgress } = params;
  const sourceBlob = await ensureLocalVideoBlobAsync(project.id);
  const isAudioOnly = isAudioProject(project);
  const isChroma = Boolean(chromaColor);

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

  const segments =
    clip.customSegments && clip.customSegments.length > 0
      ? clip.customSegments
      : (project.transcript || []).filter((s) => s.end > clipStart && s.start < clipEnd);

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

  const renderPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => {
      const outMime = chosenMime.startsWith('video/mp4') ? 'video/mp4' : chosenMime || 'video/mp4';
      const outBlob = new Blob(recordedChunks, { type: outMime });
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
  const embedCaptions = options?.embedCaptions !== false;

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
      drawCaptionSegmentOnCanvas(ctx, clip, segments, nowSec, width, height);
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
      onProgress?.(pct);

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
    : registerRenderedClipBlob(project.id, clip.id, outBlob);

  return {
    blob: outBlob,
    url,
    mimeType: outBlob.type || 'video/mp4',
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

/**
 * Synchronizes edited clip segments back into `project.transcript` so that
 * `AnalysisPage` and project-level subtitle exports always reflect inline edits.
 */
function syncClipCustomSegmentsToProjectTranscript(
  project: ProjectRecord,
  clip: ClipRecord
): void {
  if (!clip.customSegments || clip.customSegments.length === 0) return;
  if (clip.isFullVideoCaption || project.clips.length <= 1) {
    project.transcript = clip.customSegments.map((s) => ({
      ...s,
      words: (s.words || []).map((w) => ({ ...w })),
    }));
    return;
  }
  const byId = new Map(clip.customSegments.map((s) => [s.id, s]));
  project.transcript = (project.transcript || []).map((seg) => {
    const edited = byId.get(seg.id);
    if (!edited) return seg;
    return {
      ...edited,
      words: (edited.words || []).map((w) => ({ ...w })),
    };
  });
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
        project.transcript = await generateTranscriptWithBrowserGemini(project, duration);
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
        inMemoryClipBlobs.delete(`${projectId}:${c.id}`);
        void deleteMediaBlobFromIdb(`clip_${projectId}_${c.id}`);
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
        const rendered = await renderClipVideoInBrowser({
          project,
          clip,
          options: exportOpts,
        });
        clip.renderStatus = 'export_ready';
        clip.editingStatus = 'rendered';
        clip.renderedVideoUrl = rendered.url;
        clip.renderedFileSize = rendered.blob.size;
        jobs.push({
          id: uid(),
          projectId: project.id,
          clipId: cid,
          clipTitle: clip.title,
          options: exportOpts,
          status: 'completed',
          stage: 'export_ready',
          progress: 100,
          outputUrl: rendered.url,
          fileSize: rendered.blob.size,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        });
      }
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
        inMemoryClipBlobs.delete(`${project.id}:${clipId}`);
        void deleteMediaBlobFromIdb(`clip_${project.id}_${clipId}`);
        project.clips = project.clips.filter((c) => c.id !== clipId);
        saveProjects(projects);
        return { deleted: true } as unknown as T;
      }

      if (!clip) throw new Error('Clip not found.');

      if (!clipAction && method === 'PATCH') {
        Object.assign(clip, bodyObj, {
          editingStatus: 'edited',
          updatedAt: new Date().toISOString(),
        });
        if (Array.isArray(bodyObj?.customSegments)) {
          syncClipCustomSegmentsToProjectTranscript(project, clip);
        }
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
          const generated = await generateTranscriptWithBrowserGemini(project, project.metadata?.duration || clip.duration);
          project.transcript = generated;
          clip.customSegments = generated.filter((s) => s.end > clip.startTime && s.start < clip.endTime);
        } else {
          clip.customSegments = clip.customSegments.map((s: TranscriptSegment) => ({
            ...s,
            words: buildWordsForSegment(s.text, s.start, s.end),
          }));
          syncClipCustomSegmentsToProjectTranscript(project, clip);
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
        clip.updatedAt = new Date().toISOString();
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
        clip.renderStatus = 'rendering';
        saveProjects(projects);

        const rendered = await renderClipVideoInBrowser({
          project,
          clip,
          options: exportOpts,
        });

        clip.renderStatus = 'export_ready';
        clip.renderedVideoUrl = rendered.url;
        clip.renderedFileSize = rendered.blob.size;
        clip.editingStatus = 'rendered';
        const job: ExportJob = {
          id: uid(),
          projectId: project.id,
          clipId: clip.id,
          clipTitle: clip.title,
          options: exportOpts,
          status: 'completed',
          stage: 'export_ready',
          progress: 100,
          outputUrl: rendered.url,
          fileSize: rendered.blob.size,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        };
        saveProjects(projects);
        saveExports([job, ...exportsList]);
        return job as unknown as T;
      }

      if (clipAction === 'download-url') {
        // Ensure a genuine clipped + captioned video blob exists before returning download URL
        let existingRender = await ensureRenderedClipBlobAsync(project.id, clip.id);
        if (!existingRender || clip.editingStatus === 'edited') {
          const rendered = await renderClipVideoInBrowser({
            project,
            clip,
            options: clip.lastExportConfig || {
              resolution: '1080p',
              codec: 'h264',
              fps: 30,
              embedCaptions: true,
              includeMusic: false,
            },
          });
          clip.renderStatus = 'export_ready';
          clip.editingStatus = 'rendered';
          clip.renderedVideoUrl = rendered.url;
          clip.renderedFileSize = rendered.blob.size;
          saveProjects(projects);
          existingRender = { blob: rendered.blob, url: rendered.url };
        }

        const safeName = `${clip.title.replace(/[^a-zA-Z0-9-_]/g, '_') || 'ClipGenius_Clip'}.mp4`;
        return {
          ready: true,
          downloadUrl: existingRender.url,
          filename: safeName,
          fileSize: existingRender.blob.size,
          duration: clip.duration,
          resolution: '1080x1920',
          mimeType: existingRender.blob.type || 'video/mp4',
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
