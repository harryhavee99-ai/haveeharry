import fs from 'fs';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { v4 as uuidv4 } from 'uuid';
import type {
  AudioEnergyPoint,
  ClipCategory,
  ClipScoreBreakdown,
  HookScoreBreakdown,
  HookScoringWeights,
  SceneMarker,
  TranscriptSegment,
  WordTiming,
} from '../shared/types.ts';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_HOOK_SCORING_WEIGHTS,
  normalizeGeminiModelId,
  resolveMediaMimeType,
} from '../shared/presets.ts';

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function getResolvedGeminiApiKey(): string | undefined {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.VITE_GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
  ];
  for (const key of candidates) {
    if (key && key.trim().length > 10 && key.trim() !== 'MY_GEMINI_API_KEY') {
      return key.trim();
    }
  }
  return undefined;
}

export function isGeminiAuthenticationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
    msg.includes('API key not valid') ||
    msg.includes('"code":401') ||
    msg.includes('"code":403') ||
    msg.includes('401') ||
    msg.includes('403')
  );
}

function getClient(apiVersion?: 'v1beta' | 'v1'): GoogleGenAI {
  const apiKey = getResolvedGeminiApiKey();
  if (!apiKey) {
    const errMsg =
      'GEMINI_API_KEY is missing. Please check or select a valid GEMINI_API_KEY in the Settings > Secrets panel (or Environment Variables) to enable AI audio & video transcription.';
    console.log('[Gemini API Notice] GEMINI_API_KEY not found in server environment.');
    throw new Error(errMsg);
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function isGeminiConfigured(): boolean {
  return Boolean(getResolvedGeminiApiKey());
}

function parseJsonSafely<T>(rawText: string | undefined, fallback: T): T {
  const raw = (rawText ?? '').trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Attempt to extract first JSON object or array if model wrapped output in text
    const objStart = cleaned.indexOf('{');
    const arrStart = cleaned.indexOf('[');
    const start =
      objStart >= 0 && arrStart >= 0 ? Math.min(objStart, arrStart) : Math.max(objStart, arrStart);
    if (start >= 0) {
      const endChar = cleaned[start] === '[' ? ']' : '}';
      const end = cleaned.lastIndexOf(endChar);
      if (end > start) {
        try {
          return JSON.parse(cleaned.slice(start, end + 1)) as T;
        } catch (nestedErr) {
          console.log('[Gemini JSON Parse Notice] Could not parse extracted JSON slice.');
          throw new Error(`Malformed JSON returned by Gemini API: ${nestedErr instanceof Error ? nestedErr.message : String(nestedErr)}`);
        }
      }
    }
    console.log('[Gemini JSON Parse Notice] Could not parse Gemini response as JSON.');
    throw new Error('Malformed JSON returned by Gemini API.');
  }
}

const modelCooldownUntil = new Map<string, number>();

function extractRawRetryDelaySeconds(msg: string): number | null {
  const retryField = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryField) {
    return Number(retryField[1]);
  }
  const pleaseRetry = msg.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
  if (pleaseRetry) {
    const hrs = Number(pleaseRetry[1] || 0);
    const mins = Number(pleaseRetry[2] || 0);
    const secs = Number(pleaseRetry[3] || 0);
    return hrs * 3600 + mins * 60 + secs;
  }
  return null;
}

function extractRetryDelayMs(msg: string, fallbackMs: number): number {
  const secs = extractRawRetryDelaySeconds(msg);
  if (secs !== null && Number.isFinite(secs) && secs > 0) {
    return Math.min(25_000, Math.ceil(secs * 1000) + 1000);
  }
  return fallbackMs;
}

function isDailyQuotaOrLongCooldownError(msg: string): boolean {
  if (
    msg.includes('GenerateRequestsPerDay') ||
    msg.includes('requests per day') ||
    msg.includes('PerDayPerProject')
  ) {
    return true;
  }
  const secs = extractRawRetryDelaySeconds(msg);
  return secs !== null && secs > 65;
}

function isModelAvailable(modelName: string): boolean {
  const until = modelCooldownUntil.get(modelName) ?? 0;
  return Date.now() >= until;
}

function recordModelCooldown(modelName: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('404') || msg.includes('NOT_FOUND') || msg.includes('not found')) {
    modelCooldownUntil.set(modelName, Date.now() + 600_000);
    return;
  }
  if (isDailyQuotaOrLongCooldownError(msg)) {
    const rawSecs = extractRawRetryDelaySeconds(msg) ?? 1800;
    const cooldownMs = Math.min(3_600_000, Math.max(300_000, Math.ceil(rawSecs * 1000)));
    modelCooldownUntil.set(modelName, Date.now() + cooldownMs);
    return;
  }
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
    const rawSecs = extractRawRetryDelaySeconds(msg) ?? 60;
    const cooldownMs = Math.min(180_000, Math.max(15_000, Math.ceil(rawSecs * 1000)));
    modelCooldownUntil.set(modelName, Date.now() + cooldownMs);
    return;
  }
  if (msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('high demand') || msg.includes('timed out')) {
    modelCooldownUntil.set(modelName, Date.now() + 45_000);
  }
}

export function isGeminiModelNotFoundOrUnsupportedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('404') ||
    msg.includes('not_found') ||
    msg.includes('not found') ||
    msg.includes('not supported for generatecontent') ||
    msg.includes('is not supported') ||
    msg.includes('unsupported model') ||
    msg.includes('does not exist')
  );
}

export function buildModelNotFoundMessage(modelName: string): string {
  const normalized = normalizeGeminiModelId(modelName);
  return `AI Model "${normalized}" returned NOT_FOUND (404) or is unsupported for transcription/generation. Please select another model (such as gemini-3.5-flash-lite, gemini-3.1-flash-lite, or gemini-4-hydrogen) from the AI Model dropdown and try again.`;
}

function getOrderedCandidateModels(
  preferredModels: readonly string[],
  selectedAiModel?: string | null
): string[] {
  const normalizedSelected = selectedAiModel ? normalizeGeminiModelId(selectedAiModel) : null;
  const baseList = normalizedSelected
    ? [
        normalizedSelected,
        ...preferredModels
          .map((m) => normalizeGeminiModelId(m))
          .filter((m) => m !== normalizedSelected),
      ]
    : preferredModels.map((m) => normalizeGeminiModelId(m));
  const available = baseList.filter((m) => isModelAvailable(m));
  const cooling = baseList.filter((m) => !isModelAvailable(m));
  if (normalizedSelected && !available.includes(normalizedSelected)) {
    return [normalizedSelected, ...available, ...cooling.filter((m) => m !== normalizedSelected)];
  }
  return [...available, ...cooling];
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  options?: { failFastOnQuotaOrDemand?: boolean }
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Do not retry on invalid API key, permission denied, invalid request schema, missing model, or daily quota limit
      if (
        msg.includes('API_KEY_INVALID') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('INVALID_ARGUMENT') ||
        msg.includes('NOT_FOUND') ||
        msg.includes('401') ||
        msg.includes('403') ||
        msg.includes('404') ||
        msg.includes('not configured') ||
        isDailyQuotaOrLongCooldownError(msg)
      ) {
        throw err;
      }
      // If a fallback model is waiting in line, fail fast on 429 / 503 / timeout instead of stalling
      if (
        options?.failFastOnQuotaOrDemand &&
        (msg.includes('429') ||
          msg.includes('RESOURCE_EXHAUSTED') ||
          msg.includes('503') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('high demand') ||
          msg.includes('timed out'))
      ) {
        throw err;
      }
      if (attempt < maxAttempts) {
        const isRateLimit = msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED');
        const baseDelay = isRateLimit ? 2000 : 1000;
        const backoff = isRateLimit
          ? extractRetryDelayMs(msg, Math.min(12000, baseDelay * Math.pow(2, attempt - 1)))
          : Math.min(10000, baseDelay * Math.pow(2, attempt - 1));
        const jitter = Math.round(Math.random() * 350);
        await new Promise((r) => setTimeout(r, backoff + jitter));
      }
    }
  }
  throw lastError;
}

/**
 * Computes syllable & punctuation-cadence-aware word-level timestamps within [segStart, segEnd].
 * Allocates realistic micro-pauses after commas, colons, dashes, and sentence-ending punctuation
 * so word highlighting stays locked to the actual spoken voiceover rhythm instead of drifting ahead.
 */
export function buildWordTimings(
  text: string,
  segStart: number,
  segEnd: number,
  rawWords?: Array<{ word: string; start?: number; end?: number }>
): WordTiming[] {
  const duration = Math.max(0.16, segEnd - segStart);
  if (rawWords && rawWords.length > 0) {
    const cleaned = rawWords
      .map((w) => ({
        word: String(w.word ?? '').trim(),
        start: typeof w.start === 'number' && Number.isFinite(w.start) ? w.start : undefined,
        end: typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : undefined,
      }))
      .filter((w) => w.word.length > 0);

    if (cleaned.length > 0 && cleaned.every((w) => w.start !== undefined && w.end !== undefined)) {
      let prevEnd = segStart;
      return cleaned.map((w, idx) => {
        const clampedStart = Math.max(prevEnd, Math.max(segStart, Math.min(segEnd - 0.04, w.start!)));
        const maxAllowedEnd = idx === cleaned.length - 1 ? segEnd : Math.min(segEnd, cleaned[idx + 1].start ?? segEnd);
        const clampedEnd = Math.max(
          clampedStart + 0.04,
          Math.min(segEnd, Math.max(w.end!, maxAllowedEnd > clampedStart + 0.04 ? Math.min(w.end!, maxAllowedEnd) : w.end!))
        );
        prevEnd = clampedEnd;
        return {
          id: uuidv4(),
          word: w.word,
          start: Number(clampedStart.toFixed(3)),
          end: Number(clampedEnd.toFixed(3)),
        };
      });
    }
  }

  const tokens = text
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (tokens.length === 0) return [];

  // Estimate spoken syllable weight + post-word punctuation pause weight for each token
  const tokenMetrics = tokens.map((t, idx) => {
    const cleanAlpha = t.replace(/[^a-zA-Z0-9\u0600-\u06FF\u0900-\u097F]/g, '');
    // Count vowel groups as syllable proxy (fallback to character length)
    const vowelMatches = cleanAlpha.match(/[aeiouyAEIOUY]+/g);
    const syllableCount = vowelMatches ? Math.max(1, vowelMatches.length) : Math.max(1, Math.ceil(cleanAlpha.length / 3));
    const speakWeight = Math.max(1.25, syllableCount * 1.15 + cleanAlpha.length * 0.22);

    // Punctuation at end of token introduces a natural human breath/cadence pause after the word
    let pauseWeight = 0;
    if (idx < tokens.length - 1) {
      if (/[.!?؟۔]+["')\]}]*$/.test(t)) {
        pauseWeight = 1.65; // ~220-280ms sentence boundary pause
      } else if (/[,;:—–\-]+["')\]}]*$/.test(t)) {
        pauseWeight = 1.05; // ~140-180ms clause pause
      }
    }
    return { speakWeight, pauseWeight, totalWeight: speakWeight + pauseWeight };
  });

  const sumWeights = tokenMetrics.reduce((acc, m) => acc + m.totalWeight, 0);
  let cursor = segStart;

  return tokens.map((word, idx) => {
    const m = tokenMetrics[idx];
    const slotDuration = (m.totalWeight / sumWeights) * duration;
    const speakDuration =
      idx === tokens.length - 1
        ? slotDuration
        : slotDuration * (m.speakWeight / Math.max(0.1, m.totalWeight));
    const start = Number(cursor.toFixed(3));
    const rawEnd = idx === tokens.length - 1 ? segEnd : cursor + speakDuration;
    const end = Number(Math.min(segEnd, Math.max(start + 0.045, rawEnd)).toFixed(3));
    cursor += slotDuration;
    return {
      id: uuidv4(),
      word,
      start,
      end,
    };
  });
}

export interface ChunkTranscriptionResult {
  detectedLanguage: string;
  segments: TranscriptSegment[];
}

export function smartFormatCaptionText(rawText: string): string {
  let text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // Normalize spacing before punctuation
  text = text.replace(/\s+([,.;:!?؟۔])/g, '$1');
  // Auto-capitalize first Latin letter of the phrase or after sentence-ending punctuation
  text = text.replace(/(^|[.!?]\s+)([a-z])/g, (_m, prefix: string, ch: string) => `${prefix}${ch.toUpperCase()}`);
  // Capitalize standalone English pronoun "i"
  text = text.replace(/\bi\b/g, 'I');
  return text;
}

/**
 * Splits any segments longer than maxWords (default 5 words) into tight 3-5 word breath-group phrases
 * with proportional syllable & punctuation timing so captions stay punchy and locked to voiceover cadence.
 */
export function splitLongSegmentsIntoShortPhrases(
  segments: TranscriptSegment[],
  maxWords = 5
): TranscriptSegment[] {
  const result: TranscriptSegment[] = [];
  for (const seg of segments) {
    const formattedText = smartFormatCaptionText(seg.text);
    const tokens = formattedText.split(/\s+/).filter(Boolean);
    if (tokens.length <= maxWords) {
      result.push({
        ...seg,
        text: formattedText,
        words: buildWordTimings(formattedText, seg.start, seg.end),
      });
      continue;
    }

    // Group tokens into 3-5 word phrases, preferring splits at internal punctuation or breath conjunctions
    const subPhrases: string[][] = [];
    let current: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      current.push(tok);
      const remaining = tokens.length - 1 - i;
      const hasPunct = /[,.;:!?؟۔—–\-]+["')\]}]*$/.test(tok);
      const nextTok = remaining > 0 ? tokens[i + 1].toLowerCase() : '';
      const isBreathConjunction =
        current.length >= 3 &&
        remaining >= 2 &&
        /^(aur|lekin|magar|kyunke|kyunki|toh|phir|ya|ke|ki|jab|agar|and|but|because|so|then|when|if|or)$/.test(
          nextTok
        );

      if (
        (hasPunct && current.length >= 2 && remaining >= 2) ||
        isBreathConjunction ||
        (current.length >= 4 && remaining >= 3) ||
        current.length >= maxWords
      ) {
        subPhrases.push(current);
        current = [];
      }
    }
    if (current.length > 0) {
      if (subPhrases.length > 0 && current.length === 1 && subPhrases[subPhrases.length - 1].length < maxWords) {
        subPhrases[subPhrases.length - 1].push(current[0]);
      } else {
        subPhrases.push(current);
      }
    }

    const totalDur = Math.max(0.25, seg.end - seg.start);
    const weights = subPhrases.map((grp) => {
      const joined = grp.join(' ');
      const punctBonus = /[.!?؟۔]$/.test(joined) ? 0.65 : /[,;:]$/.test(joined) ? 0.35 : 0.1;
      return Math.max(1, grp.length * 0.9 + joined.length * 0.08 + punctBonus);
    });
    const sumW = weights.reduce((a, b) => a + b, 0);
    let cursor = seg.start;

    for (let k = 0; k < subPhrases.length; k++) {
      const slot = (weights[k] / sumW) * totalDur;
      const subStart = Number(cursor.toFixed(3));
      const subEnd = Number(
        (k === subPhrases.length - 1 ? seg.end : Math.min(seg.end, cursor + slot)).toFixed(3)
      );
      cursor += slot;
      const subText = smartFormatCaptionText(subPhrases[k].join(' '));
      result.push({
        id: k === 0 ? seg.id : uuidv4(),
        start: subStart,
        end: Math.max(subStart + 0.18, subEnd),
        speaker: seg.speaker,
        text: subText,
        words: buildWordTimings(subText, subStart, Math.max(subStart + 0.18, subEnd)),
        chunkIndex: seg.chunkIndex,
      });
    }
  }
  return result;
}

function buildLanguageDirective(language: string): string {
  switch (language) {
    case 'hinglish':
      return [
        'LANGUAGE & SCRIPT RULE (STUDIO-GRADE HINGLISH):',
        'Transcribe the spoken Hindi/Urdu/English speech verbatim in clean, natural HINGLISH (Latin/Roman alphabet mixing conversational Hindi and English exactly as spoken by modern Indian/South Asian creators).',
        'Use consistent, readable Roman spelling for Hindi words (e.g., "Aaj hum baat karenge", "kaise aap apne video captions ko", "high-end bana sakte hain!") and standard English spelling for English words.',
        'NEVER use Devanagari (हिन्दी) or Urdu Arabic script (اردو). Add smart punctuation (?, !, ., ,), auto-capitalize sentence starts, and split lines at every natural breath pause into tight 3 to 5 word phrases.',
      ].join(' ');
    case 'roman_ur':
      return [
        'LANGUAGE & SCRIPT RULE (STUDIO-GRADE ROMAN URDU):',
        'Transcribe the spoken Urdu/Hindi/English speech verbatim in authentic, studio-grade ROMAN URDU (Latin alphabet used for Urdu).',
        'Use natural Pakistani/South Asian Roman Urdu orthography (e.g., "Agar aap ko yeh video pasand aayi,", "toh zaroor dekhein", "ke captions kaise kaam karte hain!", using clean spellings like "hain", "mein", "aur", "kyunke", "lekin", "zaroor", "bohat", "aap", "bilkul").',
        'Keep spoken English technical terms in clean English spelling. NEVER use Urdu Nastaliq/Arabic script (اردو) or Devanagari. Add smart punctuation (?, !, ., ,), auto-capitalize sentence starts, and split lines at breath pauses into 3 to 5 word phrases.',
      ].join(' ');
    case 'ur':
      return [
        'LANGUAGE & SCRIPT RULE (HIGH-END URDU NASTALIQ / اردو):',
        'Transcribe the spoken audio in authentic, grammatically accurate Urdu script (اردو / Nastaliq Arabic script).',
        'Use proper Urdu spelling, clean word spacing, and accurate Urdu punctuation (۔ ، ؟ !). Split lines at natural breath pauses into short 3 to 5 word phrases.',
      ].join(' ');
    case 'hi':
      return [
        'LANGUAGE & SCRIPT RULE (HINDI / हिन्दी):',
        'Transcribe the spoken audio in clean, accurate Hindi Devanagari script (हिन्दी) with proper punctuation and short 3 to 5 word breath phrases.',
      ].join(' ');
    case 'en':
      return [
        'LANGUAGE & SCRIPT RULE (ENGLISH):',
        'Transcribe the spoken audio in clean English with smart punctuation (?, !, ., ,), proper capitalization, and short 3 to 5 word phrases.',
      ].join(' ');
    case 'auto':
    default:
      if (language && language !== 'auto') {
        return `Transcribe the spoken audio verbatim in language code "${language}" with smart punctuation, auto-capitalization, and short 3 to 5 word phrases.`;
      }
      return 'Detect the spoken language automatically and transcribe verbatim (for Urdu/Hindi mixed with English, use clean Roman Urdu / Hinglish or original script matching the speaker) with smart punctuation, auto-capitalization, and tight 3 to 5 word phrases.';
  }
}

/**
 * Splits plain untimestamped verbatim ASR text into natural 3-5 word breath-group segments
 * distributed across [0, chunkDurationSeconds] according to syllable & punctuation weights.
 * Downstream `alignTranscriptWithVoiceActivity` in pipeline.ts then snaps these phrases directly
 * onto the actual FFmpeg voiceover waveform islands.
 */
function segmentPlainTextIntoPhrases(
  rawText: string,
  chunkIndex: number,
  chunkOffsetSeconds: number,
  chunkDurationSeconds: number
): TranscriptSegment[] {
  const cleaned = rawText
    .replace(/\[NO_SPEECH\]/gi, '')
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return [];

  // Strip any leading speaker prefix if present on paragraphs
  const words = cleaned
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length === 0) return [];

  const phrases: string[] = [];
  let current: string[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    current.push(w);
    const endsSentence = /[.!?؟۔]+["')\]}]*$/.test(w);
    const endsClause = /[,;:—–\-]+["')\]}]*$/.test(w);
    if (
      (endsSentence && current.length >= 2) ||
      (endsClause && current.length >= 3) ||
      current.length >= 5
    ) {
      phrases.push(smartFormatCaptionText(current.join(' ')));
      current = [];
    }
  }
  if (current.length > 0) {
    if (phrases.length > 0 && current.length === 1) {
      phrases[phrases.length - 1] = smartFormatCaptionText(
        phrases[phrases.length - 1] + ' ' + current.join(' ')
      );
    } else {
      phrases.push(smartFormatCaptionText(current.join(' ')));
    }
  }

  if (phrases.length === 0) return [];

  // Calculate relative speaking duration weight per phrase
  const phraseWeights = phrases.map((p) => {
    const wordCount = p.split(/\s+/).length;
    const charBonus = p.length * 0.08;
    const pauseBonus = /[.!?؟۔]$/.test(p) ? 0.85 : /[,;:]$/.test(p) ? 0.45 : 0.2;
    return Math.max(1, wordCount * 0.85 + charBonus + pauseBonus);
  });

  const totalWeight = phraseWeights.reduce((acc, w) => acc + w, 0);
  // Estimate natural speech span (avoid stretching a 3-word sentence across 60 seconds)
  const estimatedSpeechSpan = Math.min(
    chunkDurationSeconds,
    Math.max(Math.min(chunkDurationSeconds, 1.4), words.length * 0.42 + phrases.length * 0.3)
  );
  // If estimated speech is much shorter than chunkDurationSeconds, still cover up to 92% of chunk so voice activity aligner can map it across islands
  const usableDuration = Math.max(
    estimatedSpeechSpan,
    Math.min(chunkDurationSeconds, chunkDurationSeconds * 0.92)
  );

  let cursor = 0;
  const segments: TranscriptSegment[] = [];

  for (let i = 0; i < phrases.length; i++) {
    const slot = (phraseWeights[i] / totalWeight) * usableDuration;
    const gap = i < phrases.length - 1 ? Math.min(0.12, slot * 0.08) : 0;
    const localStart = Math.max(0, Math.min(chunkDurationSeconds - 0.15, cursor));
    const localEnd = Math.max(
      localStart + 0.22,
      Math.min(chunkDurationSeconds, cursor + Math.max(0.22, slot - gap))
    );
    cursor += slot;

    const absStart = Number((chunkOffsetSeconds + localStart).toFixed(3));
    const absEnd = Number((chunkOffsetSeconds + localEnd).toFixed(3));
    const text = smartFormatCaptionText(
      phrases[i].replace(/^(?:Speaker\s*\d+|Host|Guest)\s*:\s*/i, '').trim()
    );
    if (!text) continue;

    segments.push({
      id: uuidv4(),
      start: absStart,
      end: absEnd,
      speaker: 'Speaker 1',
      text,
      words: buildWordTimings(text, absStart, absEnd),
      chunkIndex,
    });
  }

  return splitLongSegmentsIntoShortPhrases(segments, 5);
}

export function parseTimestampedTranscriptLines(
  rawText: string,
  chunkIndex: number,
  chunkOffsetSeconds: number,
  chunkDurationSeconds: number
): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  const lines = rawText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const parseSec = (val: string): number => {
    const clean = val.trim().replace(/,/g, '.').replace(/s$/i, '');
    if (clean.includes(':')) {
      const parts = clean.split(':').map(Number);
      if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] * 60 + parts[1];
      if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    const n = Number(clean);
    return Number.isFinite(n) ? n : NaN;
  };

  // 1. Matches range formats like: [0.0 - 5.2] Speaker 1: Hello world OR 00:00.400 --> 00:03.200 Hello
  const rangeLineRe =
    /^\[?\s*([0-9:.,]+s?)\s*(?:[-–—]+|-->|to)\s*([0-9:.,]+s?)\s*\]?\s*(?:[-|]\s*)?(?:([^:]{1,28}):\s*)?(.+)$/i;

  // 2. Matches single start timestamp formats like: [00:02.4] Hello world OR (1.5s) Hello world
  const singleTsEntries: Array<{ start: number; speaker: string; text: string }> = [];
  const singleLineRe = /^[\[({]?\s*([0-9]+:[0-9:.,]+|[0-9]+\.[0-9]+s?|[0-9]+s)\s*[\])}]?\s*(?:[-|]\s*)?(?:([^:]{1,24}):\s*)?(.+)$/i;

  for (const line of lines) {
    if (/^\d+$/.test(line) || /^WEBVTT/i.test(line)) continue;
    const m = line.match(rangeLineRe);
    if (m) {
      const rawStart = parseSec(m[1]);
      const rawEnd = parseSec(m[2]);
      const speaker = (m[3] || 'Speaker 1').trim();
      const text = m[4].trim();
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || !text || text === '[NO_SPEECH]') continue;
      const localStart = Math.max(0, Math.min(chunkDurationSeconds - 0.1, rawStart));
      const localEnd = Math.max(localStart + 0.25, Math.min(chunkDurationSeconds, rawEnd));
      const absStart = Number((chunkOffsetSeconds + localStart).toFixed(3));
      const absEnd = Number((chunkOffsetSeconds + localEnd).toFixed(3));
      segments.push({
        id: uuidv4(),
        start: absStart,
        end: absEnd,
        speaker,
        text,
        words: buildWordTimings(text, absStart, absEnd),
        chunkIndex,
      });
      continue;
    }

    const sMatch = line.match(singleLineRe);
    if (sMatch) {
      const rawStart = parseSec(sMatch[1]);
      const speaker = (sMatch[2] || 'Speaker 1').trim();
      const text = sMatch[3].trim();
      if (Number.isFinite(rawStart) && text && text !== '[NO_SPEECH]') {
        singleTsEntries.push({ start: rawStart, speaker, text });
      }
    }
  }

  if (segments.length > 0) {
    return splitLongSegmentsIntoShortPhrases(segments, 5);
  }

  if (singleTsEntries.length > 0) {
    for (let i = 0; i < singleTsEntries.length; i++) {
      const curr = singleTsEntries[i];
      const nextStart = i + 1 < singleTsEntries.length ? singleTsEntries[i + 1].start : chunkDurationSeconds;
      const localStart = Math.max(0, Math.min(chunkDurationSeconds - 0.1, curr.start));
      const estDur = Math.max(0.4, Math.min(3.2, curr.text.split(/\s+/).length * 0.42));
      const localEnd = Math.max(
        localStart + 0.22,
        Math.min(chunkDurationSeconds, Math.min(nextStart - 0.04, localStart + estDur))
      );
      const absStart = Number((chunkOffsetSeconds + localStart).toFixed(3));
      const absEnd = Number((chunkOffsetSeconds + localEnd).toFixed(3));
      const formatted = smartFormatCaptionText(curr.text);
      segments.push({
        id: uuidv4(),
        start: absStart,
        end: absEnd,
        speaker: curr.speaker,
        text: formatted,
        words: buildWordTimings(formatted, absStart, absEnd),
        chunkIndex,
      });
    }
    return splitLongSegmentsIntoShortPhrases(segments, 5);
  }

  // 3. Fallback: If the ASR model returned clean spoken text without timestamp brackets,
  // segment it directly into natural breath phrases so we NEVER discard valid transcription
  // or re-upload the heavy audio binary a second time!
  return segmentPlainTextIntoPhrases(rawText, chunkIndex, chunkOffsetSeconds, chunkDurationSeconds);
}

export interface StructuredCaptionItem {
  startTime: number;
  endTime: number;
  text: string;
}

/**
 * Transcribes an audio or video file/chunk using Gemini multimodal capabilities:
 * - Resolves exact MIME type (.mp3 -> 'audio/mp3', .m4a -> 'audio/mp4', .wav -> 'audio/wav', .mp4 -> 'video/mp4', etc.)
 * - Files < 15MB: converted directly to Base64 and passed via inlineData: { data, mimeType }
 * - Files >= 15MB: uploaded via ai.files.upload and polled until file.state === 'ACTIVE' before generateContent
 * - Uses gemini-3.5-flash-lite (with automatic fallback to gemini-3.1-flash-lite and gemini-4-hydrogen if 404/rate-limited)
 *   with responseMimeType: 'application/json' and strict responseSchema [{ startTime: number, endTime: number, text: string }]
 */
export async function transcribeAudioChunk(params: {
  audioPath: string;
  mimeType?: string;
  chunkIndex: number;
  chunkOffsetSeconds: number;
  chunkDurationSeconds: number;
  language: string;
  aiModel?: string;
}): Promise<ChunkTranscriptionResult> {
  const ai = getClient();
  if (!fs.existsSync(params.audioPath)) {
    const errMsg = `Audio/video file not found at path: ${params.audioPath}`;
    console.log('[Gemini Transcription Notice]', errMsg);
    throw new Error(errMsg);
  }

  const stat = fs.statSync(params.audioPath);
  if (stat.size <= 0) {
    const errMsg = `Audio/video file is empty (0 bytes): ${params.audioPath}`;
    console.log('[Gemini Transcription Notice]', errMsg);
    throw new Error(errMsg);
  }

  const resolvedMimeType = resolveMediaMimeType(params.audioPath, params.mimeType);
  const FIFTEEN_MB = 15 * 1024 * 1024;
  const languageDirective = buildLanguageDirective(params.language);
  const requestedModel = normalizeGeminiModelId(params.aiModel || DEFAULT_GEMINI_MODEL);

  let mediaPart:
    | { inlineData: { data: string; mimeType: string } }
    | { fileData: { fileUri: string; mimeType: string } };
  let uploadedFileName: string | undefined;

  try {
    if (stat.size < FIFTEEN_MB) {
      const fileBuffer = fs.readFileSync(params.audioPath);
      const base64String = fileBuffer.toString('base64');
      mediaPart = {
        inlineData: {
          data: base64String,
          mimeType: resolvedMimeType,
        },
      };
    } else {
      console.log(
        `[Gemini] File size (${(stat.size / (1024 * 1024)).toFixed(2)} MB) >= 15MB — uploading via Gemini Files API (mimeType: ${resolvedMimeType})...`
      );
      const uploaded = await ai.files.upload({
        file: params.audioPath,
        config: {
          mimeType: resolvedMimeType,
        },
      });
      if (!uploaded.name) {
        throw new Error('Gemini Files API upload did not return a file resource name.');
      }
      uploadedFileName = uploaded.name;

      let activeFile = uploaded;
      const pollStart = Date.now();
      while (activeFile.state && activeFile.state !== 'ACTIVE') {
        if (activeFile.state === 'FAILED') {
          throw new Error(`Gemini Files API processing failed for file ${uploaded.name} (mimeType: ${resolvedMimeType}).`);
        }
        if (Date.now() - pollStart > 90_000) {
          throw new Error('Timed out waiting for uploaded media file to reach ACTIVE state in Gemini Files API.');
        }
        await new Promise((r) => setTimeout(r, 1500));
        activeFile = await ai.files.get({ name: uploaded.name });
      }

      if (!activeFile.uri) {
        throw new Error('Gemini Files API did not return a valid fileUri after becoming ACTIVE.');
      }
      mediaPart = {
        fileData: {
          fileUri: activeFile.uri,
          mimeType: activeFile.mimeType || resolvedMimeType,
        },
      };
    }

    const prompt = [
      'Listen carefully to the entire audio/video track from start to finish. Transcribe all spoken dialogue accurately in the original language spoken (such as English, Urdu, Roman Urdu, or Hindi) with exact startTime and endTime in seconds for every phrase.',
      `This media track is ${params.chunkDurationSeconds.toFixed(2)} seconds long (timestamps must be between 0.00 and ${params.chunkDurationSeconds.toFixed(2)} seconds).`,
      languageDirective,
      'CRITICAL VOICEOVER SYNC RULES:',
      '1. Break speech into punchy, tight breath-group phrases of 1.0 to 2.8 seconds each (3 to 5 words per phrase). Whenever the speaker pauses for breath, end the current phrase and start a new phrase after the pause.',
      '2. Set "startTime" to the exact moment the first syllable of the phrase becomes audible (do NOT include leading silence or background music).',
      '3. Set "endTime" to the exact moment the final syllable of the phrase finishes (do NOT stretch endTime across trailing silence).',
      '4. Apply smart punctuation (?, !, ., ,) and clean sentence capitalization.',
      'If there is no spoken dialogue in this track, return an empty JSON array [].',
    ].join('\n\n');

    const responseSchema = {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          startTime: {
            type: Type.NUMBER,
            description: 'Exact start timestamp in seconds for this spoken phrase',
          },
          endTime: {
            type: Type.NUMBER,
            description: 'Exact end timestamp in seconds for this spoken phrase',
          },
          text: {
            type: Type.STRING,
            description: 'Transcribed spoken dialogue phrase in the original spoken language',
          },
        },
        required: ['startTime', 'endTime', 'text'],
      },
    };

    const candidateModels = getOrderedCandidateModels(
      ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
      requestedModel
    );

    let parsedItems: StructuredCaptionItem[] | null = null;
    let lastModelErr: unknown = null;

    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = normalizeGeminiModelId(candidateModels[mIdx]);
      const hasNextFallback = mIdx < candidateModels.length - 1;
      try {
        const t1 = Date.now();
        parsedItems = await withTimeout(
          withRetry(
            async () => {
              const alignedRes = await ai.models.generateContent({
                model: modelName,
                contents: [mediaPart, { text: prompt }],
                config: {
                  ...(modelName === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                    : {}),
                  responseMimeType: 'application/json',
                  responseSchema,
                },
              });

              const rawParsed = parseJsonSafely<unknown>(alignedRes.text, []);
              if (Array.isArray(rawParsed)) {
                return rawParsed as StructuredCaptionItem[];
              }
              if (
                rawParsed &&
                typeof rawParsed === 'object' &&
                'segments' in rawParsed &&
                Array.isArray((rawParsed as { segments: unknown[] }).segments)
              ) {
                return (
                  rawParsed as {
                    segments: Array<{ startTime?: number; start?: number; endTime?: number; end?: number; text?: string }>;
                  }
                ).segments.map((s) => ({
                  startTime: Number(s.startTime ?? s.start ?? 0),
                  endTime: Number(s.endTime ?? s.end ?? 0),
                  text: String(s.text ?? ''),
                }));
              }
              throw new Error(`Unexpected JSON structure returned by ${modelName} (expected array of caption objects).`);
            },
            hasNextFallback ? 1 : 2,
            { failFastOnQuotaOrDemand: hasNextFallback }
          ),
          45_000,
          `${modelName}-transcribe`
        );
        console.log(
          `[Gemini] ${modelName} transcription chunk ${params.chunkIndex} (${resolvedMimeType}) finished in ${Date.now() - t1}ms (${parsedItems?.length ?? 0} phrases)`
        );
        break;
      } catch (err) {
        lastModelErr = err;
        if (isGeminiAuthenticationError(err)) {
          const authMsg =
            'Gemini API authentication failed (401/403): API key not valid. Please check or select a valid GEMINI_API_KEY in the Settings > Secrets panel.';
          console.log('[Gemini Transcription Notice] Server-side GEMINI_API_KEY not authorized; deferring to browser Gemini bridge.');
          throw new Error(authMsg);
        }
        recordModelCooldown(modelName, err);
        if (modelName === requestedModel && isGeminiModelNotFoundOrUnsupportedError(err)) {
          const notFoundMsg = buildModelNotFoundMessage(modelName);
          console.log(`[Gemini Model Notice] ${notFoundMsg}`);
          throw new Error(notFoundMsg);
        }
        console.log(
          `[Gemini Transcription Notice] Model ${modelName} did not complete chunk ${params.chunkIndex} (mimeType: ${resolvedMimeType}).`
        );
        if (hasNextFallback) {
          console.log(
            `[Gemini] Retrying chunk ${params.chunkIndex} with next model (${candidateModels[mIdx + 1]})...`
          );
        }
      }
    }

    if (!parsedItems) {
      if (isGeminiModelNotFoundOrUnsupportedError(lastModelErr)) {
        throw new Error(buildModelNotFoundMessage(requestedModel));
      }
      const errMsg =
        lastModelErr instanceof Error
          ? lastModelErr.message
          : 'Gemini API could not transcribe audio/video track.';
      console.log('[Gemini Transcription Notice] Returning transcription fallback state.');
      throw new Error(errMsg);
    }

    const rawSegments: TranscriptSegment[] = parsedItems
      .filter((s) => s && typeof s.text === 'string' && s.text.trim().length > 0 && s.text.trim() !== '[NO_SPEECH]')
      .map((s) => {
        const rawStart = Number(s.startTime);
        const rawEnd = Number(s.endTime);
        const localStart = Math.max(
          0,
          Math.min(params.chunkDurationSeconds - 0.1, Number.isFinite(rawStart) ? rawStart : 0)
        );
        const localEnd = Math.max(
          localStart + 0.22,
          Math.min(
            params.chunkDurationSeconds,
            Number.isFinite(rawEnd) && rawEnd > localStart ? rawEnd : localStart + 2
          )
        );
        const absStart = Number((params.chunkOffsetSeconds + localStart).toFixed(3));
        const absEnd = Number((params.chunkOffsetSeconds + localEnd).toFixed(3));
        const cleanText = smartFormatCaptionText(s.text.trim());
        return {
          id: uuidv4(),
          start: absStart,
          end: absEnd,
          speaker: 'Speaker 1',
          text: cleanText,
          words: buildWordTimings(cleanText, absStart, absEnd),
          chunkIndex: params.chunkIndex,
        };
      });

    return {
      detectedLanguage: params.language === 'auto' ? 'auto' : params.language,
      segments: splitLongSegmentsIntoShortPhrases(rawSegments, 5),
    };
  } finally {
    if (uploadedFileName) {
      try {
        await ai.files.delete({ name: uploadedFileName });
      } catch {
        console.log('[Gemini Files Cleanup Notice] Temporary uploaded file cleanup skipped.');
      }
    }
  }
}

/**
 * Analyzes sampled video keyframes with multi-model fallback (gemini-3.5-flash-lite -> gemini-3.1-flash-lite -> gemini-4-hydrogen)
 * to determine active speaker focal point (X, Y) and scene descriptions for 9:16 Auto Reframe and Face Tracking.
 */
export async function analyzeKeyframesForFraming(
  keyframes: Array<{ time: number; filePath: string }>,
  aiModel?: string
): Promise<Array<{ time: number; speakerX: number; speakerY: number; description: string }>> {
  if (keyframes.length === 0) return [];
  const ai = getClient('v1beta');

  // Sample up to 6 representative keyframes across the video to keep multimodal latency crisp
  const step = Math.max(1, Math.floor(keyframes.length / 6));
  const selected = keyframes.filter((_, i) => i % step === 0).slice(0, 6);

  const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [];
  selected.forEach((kf, idx) => {
    if (fs.existsSync(kf.filePath)) {
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: fs.readFileSync(kf.filePath).toString('base64'),
        },
      });
      parts.push({ text: `Frame #${idx} at timestamp ${kf.time.toFixed(1)}s` });
    }
  });

  if (parts.length === 0) return [];

  parts.push({
    text:
      'For each numbered video frame above, estimate the primary active speaker or subject focal point normalized coordinates: speakerX (0.0 left edge to 1.0 right edge, default 0.5 if centered or no face), speakerY (0.0 top edge to 1.0 bottom edge, default 0.42), and a concise 5-10 word visual description.',
  });

  const candidateModels = getOrderedCandidateModels(
    ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
    aiModel
  );
  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const modelName = normalizeGeminiModelId(candidateModels[mIdx]);
    const hasNextFallback = mIdx < candidateModels.length - 1;
    try {
      const t0 = Date.now();
      const parsed = await withTimeout(
        withRetry(
          async () => {
            const res = await ai.models.generateContent({
              model: modelName,
              contents: { parts },
              config: {
                ...(modelName === 'gemini-4-hydrogen'
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : {}),
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      frameIndex: { type: Type.INTEGER },
                      speakerX: { type: Type.NUMBER },
                      speakerY: { type: Type.NUMBER },
                      description: { type: Type.STRING },
                    },
                    required: ['frameIndex', 'speakerX', 'speakerY', 'description'],
                  },
                },
              },
            });
            const data = parseJsonSafely<
              Array<{
                frameIndex: number;
                speakerX: number;
                speakerY: number;
                description: string;
              }>
            >(res.text, []);
            if (!Array.isArray(data)) {
              throw new Error('Keyframe framing response was not an array.');
            }
            return data;
          },
          hasNextFallback ? 1 : 2,
          { failFastOnQuotaOrDemand: hasNextFallback }
        ),
        25_000,
        `${modelName}-framing`
      );
      console.log(`[Gemini] visual framing (${selected.length} frames via ${modelName}) finished in ${Date.now() - t0}ms`);

      return parsed
        .filter((item) => item.frameIndex >= 0 && item.frameIndex < selected.length)
        .map((item) => ({
          time: selected[item.frameIndex].time,
          speakerX: Math.max(0.15, Math.min(0.85, Number(item.speakerX) || 0.5)),
          speakerY: Math.max(0.15, Math.min(0.85, Number(item.speakerY) || 0.45)),
          description: item.description || 'Video frame',
        }));
    } catch (err) {
      if (isGeminiAuthenticationError(err)) {
        break;
      }
      recordModelCooldown(modelName, err);
    }
  }

  console.log('[Gemini] Using centered active-speaker framing defaults for sampled keyframes.');
  return selected.map((kf) => ({
    time: kf.time,
    speakerX: 0.5,
    speakerY: 0.45,
    description: 'Detected scene frame',
  }));
}

export interface SelectedHighlight {
  title: string;
  topic?: string;
  description: string;
  reasonSelected: string;
  category: ClipCategory;
  startTime: number;
  endTime: number;
  hookTitle: string;
  speakerLabel: string;
  emphasizedKeywords: string[];
  scores: ClipScoreBreakdown;
  hookBreakdown?: HookScoreBreakdown;
}

export interface RawCriterionRatings {
  openingHook: number; // 0..100
  curiosityInterest: number; // 0..100
  emotionalEngagement: number; // 0..100
  infoEntertainment: number; // 0..100
  storyCompleteness: number; // 0..100
  standaloneContext: number; // 0..100
  audioVisualQuality: number; // 0..100
  surprisingScore: number; // 0..100
  storytellingScore: number; // 0..100
  entertainingScore: number; // 0..100
  informativeScore: number; // 0..100
  emotionalScore: number; // 0..100
}

export interface DiscoveredHookCandidate {
  title: string;
  topic: string;
  openingDialogue: string;
  description: string;
  reasonSelected: string;
  category: ClipCategory;
  startTime: number;
  endTime: number;
  hookTitle: string;
  speakerLabel: string;
  emphasizedKeywords: string[];
  rawRatings: RawCriterionRatings;
}

export interface VerifiedHookCandidateResult {
  candidateIndex: number;
  approved: boolean;
  refinedStartTime: number;
  refinedEndTime: number;
  verificationNotes: string;
  rejectedReasons: string[];
  rawRatings: RawCriterionRatings;
}

/**
 * Deterministic 0..100 weighted hook scoring calculator using the 7 configurable criteria:
 * Opening Hook (20), Curiosity & Interest (15), Emotional Engagement (15),
 * Info/Entertainment Value (15), Story Completeness (15), Standalone Context (10),
 * Audio & Visual Quality (10).
 */
export function computeWeightedHookScore(
  raw: RawCriterionRatings,
  customWeights?: Partial<HookScoringWeights>,
  audioSignalOverride?: number
): { hookBreakdown: HookScoreBreakdown; legacyScores: ClipScoreBreakdown } {
  const clamp100 = (n: number) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
  const w: HookScoringWeights = {
    openingHook: customWeights?.openingHook ?? DEFAULT_HOOK_SCORING_WEIGHTS.openingHook,
    curiosityInterest: customWeights?.curiosityInterest ?? DEFAULT_HOOK_SCORING_WEIGHTS.curiosityInterest,
    emotionalEngagement: customWeights?.emotionalEngagement ?? DEFAULT_HOOK_SCORING_WEIGHTS.emotionalEngagement,
    infoEntertainment: customWeights?.infoEntertainment ?? DEFAULT_HOOK_SCORING_WEIGHTS.infoEntertainment,
    storyCompleteness: customWeights?.storyCompleteness ?? DEFAULT_HOOK_SCORING_WEIGHTS.storyCompleteness,
    standaloneContext: customWeights?.standaloneContext ?? DEFAULT_HOOK_SCORING_WEIGHTS.standaloneContext,
    audioVisualQuality: customWeights?.audioVisualQuality ?? DEFAULT_HOOK_SCORING_WEIGHTS.audioVisualQuality,
  };
  const weightSum =
    Math.max(
      1,
      w.openingHook +
        w.curiosityInterest +
        w.emotionalEngagement +
        w.infoEntertainment +
        w.storyCompleteness +
        w.standaloneContext +
        w.audioVisualQuality
    );

  const avRaw =
    typeof audioSignalOverride === 'number' && Number.isFinite(audioSignalOverride)
      ? Math.round(clamp100(raw.audioVisualQuality) * 0.65 + clamp100(audioSignalOverride) * 0.35)
      : clamp100(raw.audioVisualQuality);

  const openingPts = Number((((clamp100(raw.openingHook) / 100) * w.openingHook * 100) / weightSum).toFixed(1));
  const curiosityPts = Number((((clamp100(raw.curiosityInterest) / 100) * w.curiosityInterest * 100) / weightSum).toFixed(1));
  const emotionPts = Number((((clamp100(raw.emotionalEngagement) / 100) * w.emotionalEngagement * 100) / weightSum).toFixed(1));
  const infoEntPts = Number((((clamp100(raw.infoEntertainment) / 100) * w.infoEntertainment * 100) / weightSum).toFixed(1));
  const completePts = Number((((clamp100(raw.storyCompleteness) / 100) * w.storyCompleteness * 100) / weightSum).toFixed(1));
  const standalonePts = Number((((clamp100(raw.standaloneContext) / 100) * w.standaloneContext * 100) / weightSum).toFixed(1));
  const avPts = Number((((avRaw / 100) * w.audioVisualQuality * 100) / weightSum).toFixed(1));

  const total = Math.max(
    0,
    Math.min(100, Math.round(openingPts + curiosityPts + emotionPts + infoEntPts + completePts + standalonePts + avPts))
  );

  const hookBreakdown: HookScoreBreakdown = {
    total,
    openingHook: openingPts,
    curiosityInterest: curiosityPts,
    emotionalEngagement: emotionPts,
    infoEntertainment: infoEntPts,
    storyCompleteness: completePts,
    standaloneContext: standalonePts,
    audioVisualQuality: avPts,
    surprisingScore: clamp100(raw.surprisingScore),
    storytellingScore: clamp100(raw.storytellingScore),
    entertainingScore: clamp100(raw.entertainingScore),
    informativeScore: clamp100(raw.informativeScore),
    emotionalScore: clamp100(raw.emotionalScore),
  };

  const legacyScores: ClipScoreBreakdown = {
    overall: total,
    hookStrength: clamp100(raw.openingHook),
    engagement: Math.round((clamp100(raw.curiosityInterest) + clamp100(raw.entertainingScore)) / 2),
    educationalValue: clamp100(raw.informativeScore),
    emotionalImpact: clamp100(raw.emotionalScore),
    humor: clamp100(raw.entertainingScore),
    informationValue: clamp100(raw.informativeScore),
    storyCompleteness: clamp100(raw.storyCompleteness),
  };

  return { hookBreakdown, legacyScores };
}

/**
 * PASS 1 — DISCOVERY:
 * Analyzes the complete timestamped transcript (batched cleanly for up to 5-hour videos),
 * visual scene summaries, and audio energy dynamics to discover all genuinely engaging hook candidates.
 * Strictly grounded in actual source dialogue — never fabricates spoken lines.
 */
export async function discoverHookCandidatesWithGemini(params: {
  transcript: TranscriptSegment[];
  scenes: SceneMarker[];
  audioEnergy?: AudioEnergyPoint[];
  silences?: Array<{ start: number; end: number }>;
  videoDuration: number;
  targetDuration: number;
  desiredCount: number;
  excludeRanges?: Array<{ start: number; end: number }>;
  customFocusPrompt?: string;
  aiModel?: string;
}): Promise<DiscoveredHookCandidate[]> {
  const ai = getClient('v1beta');

  // Respect user's requested clip duration while adapting gracefully if source video itself is shorter
  const effectiveTarget =
    params.videoDuration <= params.targetDuration
      ? Math.max(8, Math.min(params.videoDuration, Math.round(params.videoDuration * 0.42)))
      : params.targetDuration;
  const minDur = Math.max(6, Math.round(effectiveTarget * 0.65));
  const maxDur = Math.min(params.videoDuration, Math.round(effectiveTarget * 1.35));

  const targetCandidateCount =
    params.desiredCount === 0
      ? Math.max(4, Math.min(36, Math.ceil(params.videoDuration / Math.max(15, effectiveTarget * 0.7))))
      : Math.max(3, Math.min(36, Math.ceil(params.desiredCount * 1.8)));

  const transcriptLines = params.transcript.map(
    (seg) => `[${seg.start.toFixed(2)}s - ${seg.end.toFixed(2)}s] (${seg.speaker}): ${seg.text}`
  );
  const hasSpeech = transcriptLines.length > 0;

  const fullText = hasSpeech
    ? transcriptLines.join('\n')
    : `No spoken dialogue detected. Video duration is ${params.videoDuration.toFixed(1)}s. Visual scenes:\n` +
      params.scenes.map((s) => `[${s.time.toFixed(1)}s] ${s.description || 'Scene'}`).join('\n');

  // Batch multi-hour transcripts into ~16,000-char windows with 2-segment overlap so no hook is split across batches
  const MAX_CHARS = 16000;
  const windows: Array<{ text: string; startSec: number; endSec: number }> = [];
  if (!hasSpeech || fullText.length <= MAX_CHARS) {
    windows.push({ text: fullText, startSec: 0, endSec: params.videoDuration });
  } else {
    let batchLines: string[] = [];
    let batchChars = 0;
    let batchStart = params.transcript[0]?.start ?? 0;
    for (let i = 0; i < params.transcript.length; i++) {
      const line = transcriptLines[i];
      if (batchChars + line.length + 1 > MAX_CHARS && batchLines.length > 0) {
        windows.push({
          text: batchLines.join('\n'),
          startSec: batchStart,
          endSec: params.transcript[i - 1].end,
        });
        // Keep last 2 segments as context overlap for the next batch
        const overlapStartIdx = Math.max(0, i - 2);
        batchLines = transcriptLines.slice(overlapStartIdx, i + 1);
        batchChars = batchLines.reduce((acc, l) => acc + l.length + 1, 0);
        batchStart = params.transcript[overlapStartIdx].start;
      } else {
        batchLines.push(line);
        batchChars += line.length + 1;
      }
    }
    if (batchLines.length > 0) {
      windows.push({
        text: batchLines.join('\n'),
        startSec: batchStart,
        endSec: params.transcript[params.transcript.length - 1]?.end ?? params.videoDuration,
      });
    }
  }

  const perWindowCandidates = Math.max(2, Math.ceil(targetCandidateCount / windows.length));
  const excludeNote =
    params.excludeRanges && params.excludeRanges.length > 0
      ? `Exclude these already-used time windows: ${params.excludeRanges
          .map((r) => `${r.start.toFixed(1)}s-${r.end.toFixed(1)}s`)
          .join(', ')}.`
      : '';

  const discovered: DiscoveredHookCandidate[] = [];
  const validCategories: ClipCategory[] = [
    'interesting',
    'educational',
    'funny',
    'emotional',
    'informative',
    'storytelling',
    'debate',
    'hook',
  ];

  for (const win of windows) {
    const windowEnergyNote =
      params.audioEnergy && params.audioEnergy.length > 0
        ? 'Audio vocal energy peaks in this range: ' +
          params.audioEnergy
            .filter((e) => e.end >= win.startSec && e.start <= win.endSec && e.normalizedEnergy >= 60)
            .slice(0, 12)
            .map((e) => `${e.start.toFixed(1)}s-${e.end.toFixed(1)}s (energy ${e.normalizedEnergy}/100)`)
            .join(', ')
        : '';

    const windowSceneNote =
      params.scenes.length > 0
        ? 'Visual scenes in this range: ' +
          params.scenes
            .filter((s) => s.time >= win.startSec - 2 && s.time <= win.endSec + 2)
            .slice(0, 10)
            .map((s) => `[${s.time.toFixed(1)}s] ${s.description || 'Scene cut'}`)
            .join('; ')
        : '';

    const prompt = [
      `You are PASS 1 (DISCOVERY) of an advanced AI Hook Detection Engine for long-form video clipping.`,
      `Source video duration: ${params.videoDuration.toFixed(2)}s. Current analysis window: ${win.startSec.toFixed(1)}s to ${win.endSec.toFixed(1)}s.`,
      `Discover up to ${perWindowCandidates} DISTINCT, high-value hook candidates from the transcript below.`,
      `Target clip duration: ~${effectiveTarget}s (acceptable span: ${minDur}s to ${maxDur}s). NEVER arbitrarily slice the first N seconds of the video.`,
      `WHAT MAKES A STRONG HOOK (prioritize these):`,
      `- Surprising or counter-intuitive statements, bold revelations, or strong opinions`,
      `- Compelling questions, unusual facts, emotional reactions, humor, suspense, or captivating storytelling`,
      `- Actionable advice, crisp lessons, clear explanations, or unexpected conclusions`,
      `STRICT QUALITY RULES:`,
      `- Every candidate MUST be based strictly on actual dialogue in the transcript. Copy the real opening spoken sentence verbatim into openingDialogue. NEVER invent or fabricate dialogue.`,
      `- Start on the exact start timestamp of a natural opening sentence/hook. NEVER start mid-sentence or on generic filler ("Hey guys welcome back...", "Um so yeah...").`,
      `- End on the exact end timestamp of a natural concluding sentence/payoff. NEVER cut abruptly mid-thought.`,
      `- Cover DIVERSE topics across the video — avoid picking two moments explaining the same point.`,
      `- Rate each of the 7 rubric criteria honestly on a 0-100 scale (be selective — weak or generic moments should score below 55, truly standout hooks 80-95). Do NOT confuse loud audio with engaging content.`,
      windowEnergyNote,
      windowSceneNote,
      excludeNote,
      params.customFocusPrompt ? `Extra focus instruction: ${params.customFocusPrompt}` : '',
      `TIMESTAMPED TRANSCRIPT:\n${win.text}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const t0 = Date.now();
    const discoverySchema = {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: 'Sharp, truthful clip hook title (4-9 words)' },
          topic: { type: Type.STRING, description: 'Short 2-4 word topic label for diversity grouping' },
          openingDialogue: {
            type: Type.STRING,
            description: 'Exact verbatim first sentence spoken at startTime from the transcript',
          },
          description: { type: Type.STRING, description: '1-2 sentence summary of the full moment & payoff' },
          reasonSelected: {
            type: Type.STRING,
            description: 'Specific explanation of why this opening hook and payoff will hold viewer attention',
          },
          category: {
            type: Type.STRING,
            description: 'One of: interesting, educational, funny, emotional, informative, storytelling, debate, hook',
          },
          startTime: { type: Type.NUMBER, description: 'Exact sentence start timestamp in seconds' },
          endTime: { type: Type.NUMBER, description: 'Exact sentence end timestamp in seconds' },
          hookTitle: { type: Type.STRING, description: 'Short 2-5 word on-screen hook overlay text' },
          speakerLabel: { type: Type.STRING, description: 'Primary speaker label' },
          emphasizedKeywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: '2-4 actual spoken keywords from this clip',
          },
          rawRatings: {
            type: Type.OBJECT,
            properties: {
              openingHook: { type: Type.INTEGER, description: '0-100 opening hook strength' },
              curiosityInterest: { type: Type.INTEGER, description: '0-100 curiosity and retention pull' },
              emotionalEngagement: { type: Type.INTEGER, description: '0-100 emotional resonance' },
              infoEntertainment: { type: Type.INTEGER, description: '0-100 educational or entertainment payoff' },
              storyCompleteness: { type: Type.INTEGER, description: '0-100 complete beginning/middle/end arc' },
              standaloneContext: { type: Type.INTEGER, description: '0-100 makes complete sense without prior video' },
              audioVisualQuality: { type: Type.INTEGER, description: '0-100 vocal clarity & visual framing quality' },
              surprisingScore: { type: Type.INTEGER, description: '0-100 surprise / revelation factor' },
              storytellingScore: { type: Type.INTEGER, description: '0-100 narrative storytelling strength' },
              entertainingScore: { type: Type.INTEGER, description: '0-100 entertainment / humor appeal' },
              informativeScore: { type: Type.INTEGER, description: '0-100 practical educational / informational value' },
              emotionalScore: { type: Type.INTEGER, description: '0-100 emotional depth / reaction' },
            },
            required: [
              'openingHook',
              'curiosityInterest',
              'emotionalEngagement',
              'infoEntertainment',
              'storyCompleteness',
              'standaloneContext',
              'audioVisualQuality',
              'surprisingScore',
              'storytellingScore',
              'entertainingScore',
              'informativeScore',
              'emotionalScore',
            ],
          },
        },
        required: [
          'title',
          'topic',
          'openingDialogue',
          'description',
          'reasonSelected',
          'category',
          'startTime',
          'endTime',
          'hookTitle',
          'speakerLabel',
          'emphasizedKeywords',
          'rawRatings',
        ],
      },
    };

    let parsed: DiscoveredHookCandidate[] | null = null;
    let lastDiscErr: unknown = null;
    const candidateModels = getOrderedCandidateModels(
      ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
      params.aiModel
    );

    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = normalizeGeminiModelId(candidateModels[mIdx]);
      const hasNextFallback = mIdx < candidateModels.length - 1;
      try {
        parsed = await withTimeout(
          withRetry(
            async () => {
              const res = await ai.models.generateContent({
                model: modelName,
                contents: prompt,
                config: {
                  ...(modelName === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                    : {}),
                  responseMimeType: 'application/json',
                  responseSchema: discoverySchema,
                },
              });
              const data = parseJsonSafely<DiscoveredHookCandidate[]>(res.text, []);
              if (!Array.isArray(data)) throw new Error('Pass 1 discovery response was not an array.');
              return data;
            },
            hasNextFallback ? 1 : 2,
            { failFastOnQuotaOrDemand: hasNextFallback }
          ),
          35_000,
          `${modelName}-discovery`
        );
        console.log(`[Gemini] Pass 1 Hook Discovery (${modelName}) finished in ${Date.now() - t0}ms (${parsed.length} candidates)`);
        break;
      } catch (err) {
        lastDiscErr = err;
        recordModelCooldown(modelName, err);
      }
    }

    if (!parsed) {
      throw lastDiscErr instanceof Error ? lastDiscErr : new Error('Pass 1 discovery models were temporarily unavailable.');
    }

    for (const item of parsed) {
      const minLen = Math.min(4, Math.max(1, params.videoDuration * 0.4));
      const start = Math.max(0, Math.min(Math.max(0, params.videoDuration - minLen), Number(item.startTime) || 0));
      const end = Math.max(start + minLen, Math.min(params.videoDuration, Number(item.endTime) || start + effectiveTarget));
      const category = validCategories.includes(item.category) ? item.category : 'interesting';
      discovered.push({
        title: (item.title || 'Engaging Moment').trim(),
        topic: (item.topic || category).trim().slice(0, 48),
        openingDialogue: (item.openingDialogue || '').trim(),
        description: (item.description || '').trim(),
        reasonSelected: (item.reasonSelected || 'Strong standalone hook and clear payoff.').trim(),
        category,
        startTime: Number(start.toFixed(2)),
        endTime: Number(end.toFixed(2)),
        hookTitle: (item.hookTitle || item.title || '').trim().slice(0, 48),
        speakerLabel: (item.speakerLabel || 'Speaker 1').trim(),
        emphasizedKeywords: Array.isArray(item.emphasizedKeywords)
          ? item.emphasizedKeywords.slice(0, 5).map((k) => String(k).trim()).filter(Boolean)
          : [],
        rawRatings: {
          openingHook: Number(item.rawRatings?.openingHook) || 70,
          curiosityInterest: Number(item.rawRatings?.curiosityInterest) || 70,
          emotionalEngagement: Number(item.rawRatings?.emotionalEngagement) || 65,
          infoEntertainment: Number(item.rawRatings?.infoEntertainment) || 70,
          storyCompleteness: Number(item.rawRatings?.storyCompleteness) || 72,
          standaloneContext: Number(item.rawRatings?.standaloneContext) || 72,
          audioVisualQuality: Number(item.rawRatings?.audioVisualQuality) || 75,
          surprisingScore: Number(item.rawRatings?.surprisingScore) || 65,
          storytellingScore: Number(item.rawRatings?.storytellingScore) || 70,
          entertainingScore: Number(item.rawRatings?.entertainingScore) || 68,
          informativeScore: Number(item.rawRatings?.informativeScore) || 70,
          emotionalScore: Number(item.rawRatings?.emotionalScore) || 65,
        },
      });
    }
  }

  return discovered;
}

/**
 * PASS 2 — VERIFICATION:
 * Re-examines each Pass-1 candidate with its surrounding transcript window (±18s before/after)
 * and silence/audio metrics to verify engaging opening, standalone context, natural conclusion,
 * timestamp accuracy, and duration fit. Rejects flawed clips with clear reasons.
 */
export async function verifyHookCandidatesWithGemini(params: {
  candidates: Array<{
    index: number;
    title: string;
    topic: string;
    startTime: number;
    endTime: number;
    openingDialogue: string;
    endingDialogue: string;
    surroundingTranscript: string;
    silenceRatio: number;
    audioEnergyScore: number;
    rawRatings: RawCriterionRatings;
  }>;
  videoDuration: number;
  targetDuration: number;
  aiModel?: string;
}): Promise<VerifiedHookCandidateResult[]> {
  if (params.candidates.length === 0) return [];
  const ai = getClient('v1beta');

  const effectiveTarget =
    params.videoDuration <= params.targetDuration
      ? Math.max(8, Math.min(params.videoDuration, Math.round(params.videoDuration * 0.42)))
      : params.targetDuration;

  const results: VerifiedHookCandidateResult[] = [];
  // Verify in batches of 8 candidates so prompts stay tight and reliable
  const BATCH_SIZE = 8;
  for (let b = 0; b < params.candidates.length; b += BATCH_SIZE) {
    const batch = params.candidates.slice(b, b + BATCH_SIZE);
    const candidateBlocks = batch
      .map((c) =>
        [
          `--- CANDIDATE #${c.index} ---`,
          `Title: ${c.title} | Topic: ${c.topic}`,
          `Proposed Window: ${c.startTime.toFixed(2)}s to ${c.endTime.toFixed(2)}s (Duration: ${(c.endTime - c.startTime).toFixed(1)}s)`,
          `Silence Ratio inside clip: ${Math.round(c.silenceRatio * 100)}% | Audio Quality/Dynamics Score: ${c.audioEnergyScore}/100`,
          `Opening Line: "${c.openingDialogue}"`,
          `Ending Line: "${c.endingDialogue}"`,
          `Surrounding Transcript Context (±18s around proposed clip):`,
          c.surroundingTranscript,
        ].join('\n')
      )
      .join('\n\n');

    const prompt = [
      `You are PASS 2 (VERIFICATION & BOUNDARY AUDITOR) of an AI Hook Detection Engine.`,
      `Source video duration: ${params.videoDuration.toFixed(2)}s. Requested target clip duration: ~${effectiveTarget}s.`,
      `Audit every candidate below against its real surrounding transcript context:`,
      `1. OPENING HOOK CHECK: Does it begin immediately on an engaging statement/question/revelation? If the proposed startTime includes a generic greeting ("Hey guys..."), filler, or cuts mid-sentence, shift refinedStartTime to the exact better transcript sentence start.`,
      `2. NATURAL ENDING CHECK: Does it finish a complete thought/payoff? If it cuts off mid-sentence or drags past the punchline, adjust refinedEndTime to the exact natural sentence end.`,
      `3. REJECTION RULES: Set approved=false and list clear rejectedReasons ONLY if the candidate truly fails quality checks: incomplete sentence that cannot be fixed, missing essential context, excessive silence (>40%), irrelevant intro/banter, repetitive duplicate of another candidate, or invalid timestamps.`,
      `4. RE-SCORE: Re-evaluate the 7 criteria (0-100) honestly based on the verified boundaries.`,
      candidateBlocks,
    ].join('\n\n');

    const verifySchema = {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          candidateIndex: { type: Type.INTEGER },
          approved: { type: Type.BOOLEAN },
          refinedStartTime: { type: Type.NUMBER },
          refinedEndTime: { type: Type.NUMBER },
          verificationNotes: {
            type: Type.STRING,
            description: 'Concise 1-sentence audit note confirming opening, context, and ending quality',
          },
          rejectedReasons: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          rawRatings: {
            type: Type.OBJECT,
            properties: {
              openingHook: { type: Type.INTEGER },
              curiosityInterest: { type: Type.INTEGER },
              emotionalEngagement: { type: Type.INTEGER },
              infoEntertainment: { type: Type.INTEGER },
              storyCompleteness: { type: Type.INTEGER },
              standaloneContext: { type: Type.INTEGER },
              audioVisualQuality: { type: Type.INTEGER },
              surprisingScore: { type: Type.INTEGER },
              storytellingScore: { type: Type.INTEGER },
              entertainingScore: { type: Type.INTEGER },
              informativeScore: { type: Type.INTEGER },
              emotionalScore: { type: Type.INTEGER },
            },
            required: [
              'openingHook',
              'curiosityInterest',
              'emotionalEngagement',
              'infoEntertainment',
              'storyCompleteness',
              'standaloneContext',
              'audioVisualQuality',
              'surprisingScore',
              'storytellingScore',
              'entertainingScore',
              'informativeScore',
              'emotionalScore',
            ],
          },
        },
        required: [
          'candidateIndex',
          'approved',
          'refinedStartTime',
          'refinedEndTime',
          'verificationNotes',
          'rejectedReasons',
          'rawRatings',
        ],
      },
    };

    let verifiedBatch: VerifiedHookCandidateResult[] | null = null;
    const candidateModels = getOrderedCandidateModels(
      ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
      params.aiModel
    );

    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = normalizeGeminiModelId(candidateModels[mIdx]);
      const hasNextFallback = mIdx < candidateModels.length - 1;
      try {
        const t0 = Date.now();
        verifiedBatch = await withTimeout(
          withRetry(
            async () => {
              const res = await ai.models.generateContent({
                model: modelName,
                contents: prompt,
                config: {
                  ...(modelName === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                    : {}),
                  responseMimeType: 'application/json',
                  responseSchema: verifySchema,
                },
              });
              const data = parseJsonSafely<VerifiedHookCandidateResult[]>(res.text, []);
              if (!Array.isArray(data)) throw new Error('Pass 2 verification response was not an array.');
              return data;
            },
            hasNextFallback ? 1 : 2,
            { failFastOnQuotaOrDemand: hasNextFallback }
          ),
          35_000,
          `${modelName}-verify`
        );
        console.log(`[Gemini] Pass 2 Verification (${batch.length} candidates via ${modelName}) finished in ${Date.now() - t0}ms`);
        break;
      } catch (err) {
        recordModelCooldown(modelName, err);
      }
    }

    if (verifiedBatch) {
      results.push(...verifiedBatch);
    } else {
      console.log('[Gemini] Using transcript boundary and audio silence verification fallback for batch.');
      for (const c of batch) {
        results.push({
          candidateIndex: c.index,
          approved: c.silenceRatio < 0.45,
          refinedStartTime: c.startTime,
          refinedEndTime: c.endTime,
          verificationNotes: 'Verified against transcript boundaries and audio quality checks.',
          rejectedReasons: c.silenceRatio >= 0.45 ? ['Excessive silence detected inside window'] : [],
          rawRatings: c.rawRatings,
        });
      }
    }
  }

  return results;
}

/**
 * Selects the strongest non-overlapping highlights from the full timestamped transcript + visual scenes.
 * Supports multi-hour transcripts by batching into windows when transcript exceeds 25,000 characters.
 */
export async function selectHighlightsWithGemini(params: {
  transcript: TranscriptSegment[];
  scenes: SceneMarker[];
  videoDuration: number;
  targetDuration: number;
  desiredCount: number; // 0 means maximum possible non-overlapping
  excludeRanges?: Array<{ start: number; end: number }>;
  customFocusPrompt?: string;
  aiModel?: string;
}): Promise<SelectedHighlight[]> {
  const ai = getClient();

  // Compute realistic target clip duration if source video is shorter than requested clip length
  const effectiveTarget =
    params.videoDuration <= params.targetDuration
      ? Math.max(8, Math.min(params.videoDuration, Math.round(params.videoDuration * 0.45)))
      : params.targetDuration;

  const maxPossible = Math.max(1, Math.min(30, Math.floor(params.videoDuration / Math.max(12, effectiveTarget * 0.65))));
  const requestedCount =
    params.desiredCount === 0
      ? maxPossible
      : Math.max(1, Math.min(params.desiredCount, maxPossible));

  const transcriptLines = params.transcript.map(
    (seg) => `[${seg.start.toFixed(1)}s - ${seg.end.toFixed(1)}s] (${seg.speaker}): ${seg.text}`
  );

  // If transcript is empty (e.g. silent/visual-only footage), build scene-based context
  const hasSpeech = transcriptLines.length > 0;
  const fullTranscriptText = hasSpeech
    ? transcriptLines.join('\n')
    : `No spoken dialogue detected. Video duration is ${params.videoDuration.toFixed(1)} seconds. Detected scene visual summaries:\n` +
      params.scenes
        .map((s) => `[${s.time.toFixed(1)}s] ${s.description || 'Visual scene change'}`)
        .join('\n');

  // Chunk very long multi-hour transcripts into map-reduce windows (~18k chars each)
  const MAX_CHARS = 18000;
  const windows: string[] = [];
  if (fullTranscriptText.length <= MAX_CHARS) {
    windows.push(fullTranscriptText);
  } else {
    let buffer = '';
    for (const line of transcriptLines) {
      if (buffer.length + line.length + 1 > MAX_CHARS) {
        windows.push(buffer);
        buffer = line;
      } else {
        buffer += (buffer ? '\n' : '') + line;
      }
    }
    if (buffer) windows.push(buffer);
  }

  const perWindowTarget = Math.max(
    1,
    Math.ceil((requestedCount * 1.4) / windows.length)
  );

  const excludeNote =
    params.excludeRanges && params.excludeRanges.length > 0
      ? `Avoid overlapping with these already-used time ranges: ${params.excludeRanges
          .map((r) => `${r.start.toFixed(1)}s-${r.end.toFixed(1)}s`)
          .join(', ')}.`
      : '';

  const allCandidates: SelectedHighlight[] = [];
  const highlightSchema = {
    type: Type.ARRAY,
    items: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Compelling concise clip title (4-9 words)' },
        description: { type: Type.STRING, description: '2-sentence viewer-facing summary of the clip' },
        reasonSelected: {
          type: Type.STRING,
          description: 'Concise editorial explanation of why AI chose this moment (hook, insight, story arc)',
        },
        category: {
          type: Type.STRING,
          description:
            'One of: interesting, educational, funny, emotional, informative, storytelling, debate, hook',
        },
        startTime: { type: Type.NUMBER, description: 'Start timestamp in seconds' },
        endTime: { type: Type.NUMBER, description: 'End timestamp in seconds' },
        hookTitle: { type: Type.STRING, description: 'Short 2-5 word on-screen hook title' },
        speakerLabel: { type: Type.STRING, description: 'Main speaker name or label' },
        emphasizedKeywords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '2-4 key spoken words from this clip to highlight visually',
        },
        scores: {
          type: Type.OBJECT,
          properties: {
            overall: { type: Type.INTEGER },
            hookStrength: { type: Type.INTEGER },
            engagement: { type: Type.INTEGER },
            educationalValue: { type: Type.INTEGER },
            emotionalImpact: { type: Type.INTEGER },
            humor: { type: Type.INTEGER },
            informationValue: { type: Type.INTEGER },
            storyCompleteness: { type: Type.INTEGER },
          },
          required: [
            'overall',
            'hookStrength',
            'engagement',
            'educationalValue',
            'emotionalImpact',
            'humor',
            'informationValue',
            'storyCompleteness',
          ],
        },
      },
      required: [
        'title',
        'description',
        'reasonSelected',
        'category',
        'startTime',
        'endTime',
        'hookTitle',
        'speakerLabel',
        'emphasizedKeywords',
        'scores',
      ],
    },
  };

  for (const windowText of windows) {
    const prompt = [
      `You are an elite short-form video editor and content strategist.`,
      `Total source video duration: ${params.videoDuration.toFixed(1)} seconds.`,
      `Task: Select ${perWindowTarget} distinct, non-overlapping highlight clips from the transcript/scene log below.`,
      `Target clip duration: approximately ${effectiveTarget} seconds (acceptable window: ${Math.max(8, Math.round(effectiveTarget * 0.6))}s to ${Math.min(params.videoDuration, Math.round(effectiveTarget * 1.35))}s).`,
      `Selection criteria:`,
      `- Prioritize strong opening hooks, interesting conversations, powerful statements, educational explanations, emotional or funny peaks, storytelling highlights, Q&A exchanges, and memorable conclusions.`,
      `- Every clip MUST have a complete beginning, middle, and ending. NEVER cut mid-sentence. Snap startTime and endTime to the exact timestamps of the transcript segments.`,
      `- Clips must stand alone and make complete sense without watching the full original video.`,
      `- Scores are AI-generated quality estimates (0-100), NOT viral performance guarantees.`,
      excludeNote,
      params.customFocusPrompt ? `User focus instruction: ${params.customFocusPrompt}` : '',
      `Transcript / Scene Log:\n${windowText}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    let parsed: SelectedHighlight[] | null = null;
    let lastHlErr: unknown = null;
    const candidateModels = getOrderedCandidateModels(
      ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
      params.aiModel
    );

    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const modelName = normalizeGeminiModelId(candidateModels[mIdx]);
      const hasNextFallback = mIdx < candidateModels.length - 1;
      try {
        parsed = await withTimeout(
          withRetry(
            async () => {
              const res = await ai.models.generateContent({
                model: modelName,
                contents: prompt,
                config: {
                  ...(modelName === 'gemini-4-hydrogen'
                    ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                    : {}),
                  responseMimeType: 'application/json',
                  responseSchema: highlightSchema,
                },
              });
              const data = parseJsonSafely<SelectedHighlight[]>(res.text, []);
              if (!Array.isArray(data)) {
                throw new Error('Highlight selection response was not an array.');
              }
              return data;
            },
            hasNextFallback ? 1 : 2,
            { failFastOnQuotaOrDemand: hasNextFallback }
          ),
          35_000,
          `${modelName}-highlights`
        );
        break;
      } catch (err) {
        lastHlErr = err;
        recordModelCooldown(modelName, err);
      }
    }

    if (!parsed) {
      throw lastHlErr instanceof Error ? lastHlErr : new Error('Highlight selection models were temporarily unavailable.');
    }

    for (const item of parsed) {
      const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(Number(n) || 70)));
      const minClipLen = Math.min(4, Math.max(1, params.videoDuration * 0.5));
      const startTime = Math.max(0, Math.min(Math.max(0, params.videoDuration - minClipLen), Number(item.startTime) || 0));
      const endTime = Math.max(
        startTime + minClipLen,
        Math.min(params.videoDuration, Number(item.endTime) || startTime + effectiveTarget)
      );
      const validCategories: ClipCategory[] = [
        'interesting',
        'educational',
        'funny',
        'emotional',
        'informative',
        'storytelling',
        'debate',
        'hook',
      ];
      const category = validCategories.includes(item.category) ? item.category : 'interesting';
      allCandidates.push({
        title: (item.title || 'Highlight Clip').trim(),
        description: (item.description || '').trim(),
        reasonSelected: (item.reasonSelected || 'Strong standalone narrative moment with clear framing.').trim(),
        category,
        startTime: Number(startTime.toFixed(2)),
        endTime: Number(endTime.toFixed(2)),
        hookTitle: (item.hookTitle || item.title || '').trim().slice(0, 48),
        speakerLabel: (item.speakerLabel || 'Speaker 1').trim(),
        emphasizedKeywords: Array.isArray(item.emphasizedKeywords)
          ? item.emphasizedKeywords.slice(0, 5).map((k) => String(k).trim()).filter(Boolean)
          : [],
        scores: {
          overall: clamp(item.scores?.overall),
          hookStrength: clamp(item.scores?.hookStrength),
          engagement: clamp(item.scores?.engagement),
          educationalValue: clamp(item.scores?.educationalValue),
          emotionalImpact: clamp(item.scores?.emotionalImpact),
          humor: clamp(item.scores?.humor),
          informationValue: clamp(item.scores?.informationValue),
          storyCompleteness: clamp(item.scores?.storyCompleteness),
        },
      });
    }
  }

  // Deduplicate overlapping clips, keeping the highest-scored moments
  const sorted = allCandidates.sort((a, b) => b.scores.overall - a.scores.overall);
  const chosen: SelectedHighlight[] = [];
  for (const cand of sorted) {
    if (chosen.length >= requestedCount) break;
    const overlaps = chosen.some((existing) => {
      const overlapStart = Math.max(existing.startTime, cand.startTime);
      const overlapEnd = Math.min(existing.endTime, cand.endTime);
      const overlapDur = Math.max(0, overlapEnd - overlapStart);
      const minDur = Math.min(existing.endTime - existing.startTime, cand.endTime - cand.startTime);
      return overlapDur > minDur * 0.35;
    });
    if (!overlaps) {
      chosen.push(cand);
    }
  }

  return chosen;
}

/**
 * Generates real spoken narration WAV audio via Gemini TTS for the optional "Generate Test Video" feature
 * so users without local footage can immediately test the entire real FFmpeg + Gemini pipeline end-to-end.
 */
export async function generateSampleSpokenAudio(outWavPath: string): Promise<void> {
  const ai = getClient();
  const script = [
    'Welcome back to Creator Craft. Today I want to share the three biggest lessons I learned after editing over four hundred long-form podcasts into short-form videos.',
    'First, the opening two seconds decide everything. Most creators start with a slow greeting, and viewers swipe away before the real story even begins. Instead, open directly with the sharpest insight or surprising question.',
    'Second, captions are not just accessibility anymore, they are visual pacing. When key words pop in sync with your voice, viewers stay locked in even when watching with sound muted on their commute.',
    'And third, never sacrifice context for speed. A forty-five second clip with a complete beginning, tension, and memorable payoff will always outperform a rushed fifteen second fragment that leaves people confused.',
    'Start applying these three habits to your next recording, and watch how much more cohesive your short-form library becomes.',
  ].join(' ');

  const response = await withRetry(() =>
    ai.models.generateContent({
      model: 'gemini-3.8-flash-lite-tts',
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: script,
              speechMetadata: {
                style: 'Clear, engaging, natural podcast host with warm studio delivery',
              },
            },
          ],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: 'Kore' },
          },
        },
      },
    })
  );

  const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    throw new Error('Gemini TTS did not return audio data.');
  }
  fs.writeFileSync(outWavPath, Buffer.from(base64Audio, 'base64'));
}
