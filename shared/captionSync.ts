import type {
  CaptionStyleConfig,
  ClipRecord,
  ProjectRecord,
  TranscriptSegment,
  WordTiming,
} from './types.ts';
import { CAPTION_PRESETS, isAudioProject } from './presets.ts';

/**
 * Ensures every word's `[start, end]` inside a segment is strictly clamped to `[seg.start, seg.end]`,
 * monotonically non-decreasing, free of overlaps, and has valid minimum duration.
 */
export function clampSegmentWords(
  seg: TranscriptSegment,
  minWordDur = 0.04
): TranscriptSegment {
  const segStart = Number(Math.max(0, Number.isFinite(seg.start) ? seg.start : 0).toFixed(3));
  const segEnd = Number(
    Math.max(segStart + 0.12, Number.isFinite(seg.end) ? seg.end : segStart + 1).toFixed(3)
  );
  const cleanText = (seg.text || '').replace(/\s+/g, ' ').trim();

  if (!seg.words || seg.words.length === 0) {
    return {
      ...seg,
      start: segStart,
      end: segEnd,
      text: cleanText,
      words: cleanText
        ? [
            {
              id: `${seg.id}_w0`,
              word: cleanText,
              start: segStart,
              end: segEnd,
            },
          ]
        : [],
    };
  }

  const count = seg.words.length;
  const totalSpan = Math.max(0.12, segEnd - segStart);
  const safeMinDur = Math.min(minWordDur, totalSpan / Math.max(1, count));
  const result: WordTiming[] = [];
  let cursor = segStart;

  for (let i = 0; i < count; i++) {
    const raw = seg.words[i];
    const remainingWords = count - 1 - i;
    const maxStartForWord = Math.max(cursor, segEnd - remainingWords * safeMinDur - safeMinDur);
    let wStart = Number.isFinite(raw.start) ? raw.start : cursor;
    wStart = Math.max(cursor, Math.min(maxStartForWord, wStart));
    // Collapse tiny gaps > 0.25s only if desired? Keep tiny micro-gaps if inside segment, clamp below cursor
    wStart = Number(wStart.toFixed(3));

    const maxEndForWord = Math.max(wStart + safeMinDur, segEnd - remainingWords * safeMinDur);
    let wEnd = Number.isFinite(raw.end) ? raw.end : wStart + safeMinDur;
    if (i === count - 1) {
      wEnd = Math.max(wStart + safeMinDur, Math.min(segEnd, Math.max(wEnd, segEnd - 0.02)));
    } else {
      wEnd = Math.max(wStart + safeMinDur, Math.min(maxEndForWord, wEnd));
    }
    wEnd = Number(Math.min(segEnd, wEnd).toFixed(3));

    result.push({
      id: raw.id || `${seg.id}_w${i}`,
      word: raw.word,
      start: wStart,
      end: Math.max(wStart, wEnd),
      ...(raw.emphasis ? { emphasis: raw.emphasis } : {}),
    });
    cursor = wEnd;
  }

  return {
    ...seg,
    start: segStart,
    end: segEnd,
    text: cleanText || result.map((w) => w.word).join(' '),
    words: result,
  };
}

/**
 * Rebuilds word timings weighted by syllable count and trailing punctuation pauses,
 * strictly clamped inside `[seg.start, seg.end]`.
 */
export function rebuildSegmentWordsWeighted(
  seg: TranscriptSegment,
  nextText?: string
): TranscriptSegment {
  const start = Number(Math.max(0, Number.isFinite(seg.start) ? seg.start : 0).toFixed(3));
  const end = Number(
    Math.max(start + 0.16, Number.isFinite(seg.end) ? seg.end : start + 1).toFixed(3)
  );
  const cleaned = (nextText !== undefined ? nextText : seg.text).replace(/\s+/g, ' ').trim();
  const tokens = cleaned ? cleaned.split(' ') : [];
  if (tokens.length === 0) {
    return { ...seg, start, end, text: '', words: [] };
  }

  const totalDur = Math.max(0.16, end - start);
  const metrics = tokens.map((tok, idx) => {
    const cleanAlpha = tok.replace(/[^a-zA-Z0-9\u0600-\u06FF\u0900-\u097F]/g, '');
    const vowels = cleanAlpha.match(/[aeiouyAEIOUY]+/g);
    const syl = vowels
      ? Math.max(1, vowels.length)
      : Math.max(1, Math.ceil(Math.max(1, cleanAlpha.length) / 3));
    const speakW = Math.max(1.2, syl * 1.12 + cleanAlpha.length * 0.22);
    let pauseW = 0;
    if (idx < tokens.length - 1) {
      if (/[.!?؟۔]+["')\]}]*$/.test(tok)) pauseW = 1.5;
      else if (/[,;:—–\-]+["')\]}]*$/.test(tok)) pauseW = 0.9;
    }
    return { speakW, totalW: speakW + pauseW };
  });

  const sumW = metrics.reduce((a, b) => a + b.totalW, 0);
  let cursor = start;
  const minDur = Math.min(0.04, totalDur / tokens.length);

  const words: WordTiming[] = tokens.map((word, idx) => {
    const m = metrics[idx];
    const slotDur = (m.totalW / sumW) * totalDur;
    const speakDur =
      idx === tokens.length - 1
        ? end - cursor
        : slotDur * (m.speakW / Math.max(0.1, m.totalW));
    const wStart = Number(cursor.toFixed(3));
    const rawEnd = idx === tokens.length - 1 ? end : cursor + speakDur;
    const wEnd = Number(Math.min(end, Math.max(wStart + minDur, rawEnd)).toFixed(3));
    cursor += slotDur;
    return {
      id: seg.words[idx]?.id || `${seg.id}_w${idx}`,
      word,
      start: wStart,
      end: wEnd,
    };
  });

  return clampSegmentWords({
    ...seg,
    start,
    end,
    text: cleaned,
    words,
  });
}

/**
 * Splits a caption segment cleanly at `splitTimeSec` (absolute project seconds),
 * preserving existing word boundaries if possible or splitting proportionally.
 */
export function splitSegmentAtTime(
  segments: TranscriptSegment[],
  segId: string,
  splitTimeSec: number
): { nextSegments: TranscriptSegment[]; createdSegId: string | null } {
  const idx = segments.findIndex((s) => s.id === segId);
  if (idx < 0) return { nextSegments: segments, createdSegId: null };
  const target = clampSegmentWords(segments[idx]);
  const tokens = target.text.split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || target.end - target.start < 0.32) {
    return { nextSegments: segments, createdSegId: null };
  }

  const clampedSplit = Number(
    Math.max(target.start + 0.14, Math.min(target.end - 0.14, splitTimeSec)).toFixed(3)
  );

  // Pick split index based on word timing near clampedSplit
  let splitWordIdx = -1;
  if (target.words.length === tokens.length) {
    for (let i = 1; i < target.words.length; i++) {
      if (target.words[i].start >= clampedSplit - 0.03) {
        splitWordIdx = i;
        break;
      }
    }
  }
  if (splitWordIdx <= 0 || splitWordIdx >= tokens.length) {
    const ratio = (clampedSplit - target.start) / Math.max(0.2, target.end - target.start);
    splitWordIdx = Math.max(1, Math.min(tokens.length - 1, Math.round(ratio * tokens.length)));
  }

  const leftTokens = tokens.slice(0, splitWordIdx);
  const rightTokens = tokens.slice(splitWordIdx);
  const leftText = leftTokens.join(' ');
  const rightText = rightTokens.join(' ');
  const createdSegId = `${target.id}_sp_${Date.now().toString(36)}`;

  const leftWordsRaw = target.words.slice(0, splitWordIdx).map((w, i) => ({
    ...w,
    id: `${target.id}_w${i}`,
  }));
  const rightWordsRaw = target.words.slice(splitWordIdx).map((w, i) => ({
    ...w,
    id: `${createdSegId}_w${i}`,
  }));

  const leftSeg =
    leftWordsRaw.length === leftTokens.length
      ? clampSegmentWords({
          ...target,
          end: clampedSplit,
          text: leftText,
          words: leftWordsRaw,
        })
      : rebuildSegmentWordsWeighted(
          { ...target, end: clampedSplit, text: leftText, words: [] },
          leftText
        );

  const rightSeg =
    rightWordsRaw.length === rightTokens.length
      ? clampSegmentWords({
          ...target,
          id: createdSegId,
          start: clampedSplit,
          text: rightText,
          words: rightWordsRaw,
        })
      : rebuildSegmentWordsWeighted(
          { ...target, id: createdSegId, start: clampedSplit, text: rightText, words: [] },
          rightText
        );

  const nextSegments = [
    ...segments.slice(0, idx),
    leftSeg,
    rightSeg,
    ...segments.slice(idx + 1),
  ].sort((a, b) => a.start - b.start);

  return { nextSegments, createdSegId };
}

/**
 * Merges the given segment with the immediately following segment in chronological order.
 */
export function mergeSegmentWithNext(
  segments: TranscriptSegment[],
  segId: string
): TranscriptSegment[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const idx = sorted.findIndex((s) => s.id === segId);
  if (idx < 0 || idx >= sorted.length - 1) return sorted;

  const first = clampSegmentWords(sorted[idx]);
  const second = clampSegmentWords(sorted[idx + 1]);
  const mergedText = `${first.text} ${second.text}`.replace(/\s+/g, ' ').trim();
  const mergedWords: WordTiming[] = [
    ...first.words.map((w, i) => ({ ...w, id: `${first.id}_w${i}` })),
    ...second.words.map((w, i) => ({
      ...w,
      id: `${first.id}_w${first.words.length + i}`,
    })),
  ];

  const mergedSeg = clampSegmentWords({
    ...first,
    start: Math.min(first.start, second.start),
    end: Math.max(first.end, second.end),
    text: mergedText,
    words: mergedWords,
  });

  return [...sorted.slice(0, idx), mergedSeg, ...sorted.slice(idx + 2)];
}

/**
 * Nudges segments by `deltaMs` cleanly clamped inside `[minBoundSec, maxBoundSec]`
 * for `'active' | 'ripple' | 'all'`.
 */
export function nudgeSegments(
  segments: TranscriptSegment[],
  minBoundSec: number,
  maxBoundSec: number,
  opts: {
    deltaMs: number;
    scope: 'active' | 'ripple' | 'all';
    targetSegId?: string | null;
  }
): TranscriptSegment[] {
  if (segments.length === 0) return segments;
  const deltaSec = opts.deltaMs / 1000;
  const anchor =
    (opts.targetSegId ? segments.find((s) => s.id === opts.targetSegId) : null) ?? segments[0];

  return segments
    .map((seg) => {
      const shouldShift =
        opts.scope === 'all' ||
        (opts.scope === 'active' && seg.id === anchor.id) ||
        (opts.scope === 'ripple' && seg.start >= anchor.start - 0.02);
      if (!shouldShift) return seg;

      const dur = Math.max(0.18, seg.end - seg.start);
      const maxStart = Math.max(minBoundSec, maxBoundSec - dur);
      const nextStart = Number(
        Math.max(minBoundSec, Math.min(maxStart, seg.start + deltaSec)).toFixed(3)
      );
      const nextEnd = Number(
        Math.min(maxBoundSec, Math.max(nextStart + 0.18, nextStart + dur)).toFixed(3)
      );
      const actualDelta = nextStart - seg.start;
      return clampSegmentWords({
        ...seg,
        start: nextStart,
        end: nextEnd,
        words: (seg.words || []).map((w) => ({
          ...w,
          start: Number((w.start + actualDelta).toFixed(3)),
          end: Number((w.end + actualDelta).toFixed(3)),
        })),
      });
    })
    .sort((a, b) => a.start - b.start);
}

/**
 * Single Source of Truth: resolves the normalized, clamped caption segments for a clip.
 */
export function getCanonicalClipSegments(
  project?: ProjectRecord | null,
  clip?: ClipRecord | null
): TranscriptSegment[] {
  if (!clip) {
    return (project?.transcript || []).map((s) => clampSegmentWords(s));
  }
  if (clip.customSegments && clip.customSegments.length > 0) {
    return clip.customSegments.map((s) => clampSegmentWords(s));
  }
  const transcript = project?.transcript || [];
  const overlapping = transcript.filter(
    (s) => s.end > clip.startTime && s.start < clip.endTime
  );
  if (overlapping.length > 0) {
    return overlapping.map((s) => clampSegmentWords(s));
  }
  if (transcript.length > 0) {
    const clipDur = Math.max(1, (clip.endTime || 30) - (clip.startTime || 0));
    const firstSeg = transcript[0];
    const lastSeg = transcript[transcript.length - 1];
    const totalSpan = Math.max(1, lastSeg.end - firstSeg.start);
    return transcript.map((seg) => {
      const relStart = clip.startTime + ((seg.start - firstSeg.start) / totalSpan) * clipDur;
      const relEnd = clip.startTime + ((seg.end - firstSeg.start) / totalSpan) * clipDur;
      const ratio = clipDur / totalSpan;
      return clampSegmentWords({
        ...seg,
        start: Number(relStart.toFixed(3)),
        end: Number(Math.max(relStart + 0.25, relEnd).toFixed(3)),
        words: (seg.words || []).map((w) => ({
          ...w,
          start: Number((clip.startTime + (w.start - firstSeg.start) * ratio).toFixed(3)),
          end: Number((clip.startTime + (w.end - firstSeg.start) * ratio).toFixed(3)),
        })),
      });
    });
  }
  if (clip.openingDialogue && clip.openingDialogue.trim()) {
    return [
      rebuildSegmentWordsWeighted({
        id: `${clip.id}_fallback_seg`,
        start: clip.startTime,
        end: Math.max(clip.startTime + 1, clip.endTime),
        speaker: 'Speaker 1',
        text: clip.openingDialogue.trim(),
        words: [],
        chunkIndex: 0,
      }),
    ];
  }
  return [];
}

/**
 * Single Source of Truth: resolves effective CaptionStyleConfig for a project or clip.
 */
export function getCanonicalCaptionStyle(
  project?: ProjectRecord | null,
  clip?: ClipRecord | null,
  fallbackPresetId?: string
): CaptionStyleConfig {
  const basePreset =
    CAPTION_PRESETS.find(
      (p) =>
        p.id ===
        (clip?.captionStyle?.presetId ||
          fallbackPresetId ||
          project?.analysisConfig?.captionPresetId ||
          'hormozi-bold')
    )?.config ?? CAPTION_PRESETS[0].config;

  if (!clip?.captionStyle) {
    return { ...basePreset };
  }
  return {
    ...basePreset,
    ...clip.captionStyle,
  };
}

export function formatWordCase(raw: string, style: CaptionStyleConfig): string {
  const mode = style.textTransform || (style.uppercase ? 'uppercase' : 'none');
  if (mode === 'uppercase' || style.uppercase) return raw.toUpperCase();
  if (mode === 'lowercase') return raw.toLowerCase();
  if (mode === 'capitalize') {
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  }
  return raw;
}

export interface ActiveWordGroupMatch {
  group: WordTiming[];
  activeIdx: number;
  speaker: string;
  segmentId: string;
  segment: TranscriptSegment;
  groupStart: number;
  groupEnd: number;
}

/**
 * Exact 1:1 chunk + active-word resolver used by live video previews, Canvas burn-in, and subtitles.
 */
export function getActiveWordGroupAtTime(
  segments: TranscriptSegment[],
  style: CaptionStyleConfig,
  clipStartSec: number,
  relTimeSec: number
): ActiveWordGroupMatch | null {
  if (!style.enabled || segments.length === 0) return null;
  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;
  const absTime = clipStartSec + relTimeSec - offsetSec;
  const wordsPerLine = Math.max(1, Math.min(12, style.wordsPerLine || 4));
  const wordsPerGroup = Math.max(1, Math.min(18, wordsPerLine * (style.maxLines || 2)));

  for (const rawSeg of segments) {
    if (absTime < rawSeg.start - 0.04 || absTime > rawSeg.end + 0.06) continue;
    const seg = clampSegmentWords(rawSeg);
    const words: WordTiming[] = seg.words.length
      ? seg.words
      : [{ id: seg.id, word: seg.text, start: seg.start, end: seg.end }];

    for (let i = 0; i < words.length; i += wordsPerGroup) {
      const group = words.slice(i, i + wordsPerGroup);
      if (group.length === 0) continue;
      const gStart = group[0].start;
      const gEnd = group[group.length - 1].end;
      const nextGroupStart =
        i + wordsPerGroup < words.length ? words[i + wordsPerGroup].start : gEnd + 0.06;
      if (absTime >= gStart - 0.04 && absTime <= Math.max(gEnd + 0.04, nextGroupStart)) {
        let activeIdx = 0;
        for (let wIdx = 0; wIdx < group.length; wIdx++) {
          if (absTime >= group[wIdx].start - 0.01) {
            activeIdx = wIdx;
          } else {
            break;
          }
        }
        return {
          group,
          activeIdx,
          speaker: seg.speaker,
          segmentId: seg.id,
          segment: seg,
          groupStart: gStart,
          groupEnd: gEnd,
        };
      }
    }
  }
  return null;
}

function formatSrtTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.min(999, Math.floor((s - Math.floor(s)) * 1000));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatVttTime(seconds: number): string {
  return formatSrtTime(seconds).replace(',', '.');
}

function formatAssTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const cs = Math.min(99, Math.floor((s - Math.floor(s)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function formatReadableTimestamp(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const secs = (safe % 60).toFixed(2).padStart(5, '0');
  return `${String(mins).padStart(2, '0')}:${secs}`;
}

function hexToAssColor(hex: string, opacity = 1): string {
  const clean = (hex || '#FFFFFF').replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, 'F').slice(0, 6);
  const r = full.slice(0, 2).toUpperCase();
  const g = full.slice(2, 4).toUpperCase();
  const b = full.slice(4, 6).toUpperCase();
  const alphaByte = Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  return `&H${alphaByte}${b}${g}${r}`;
}

function hexToAssBgrOnly(hex: string): string {
  const clean = (hex || '#FFFFFF').replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const r = full.slice(0, 2).toUpperCase();
  const g = full.slice(2, 4).toUpperCase();
  const b = full.slice(4, 6).toUpperCase();
  return `&H${b}${g}${r}&`;
}

function opacityToAssAlphaHex(opacity = 1): string {
  const byte = Math.round((1 - Math.max(0, Math.min(1, opacity))) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  return `&H${byte}&`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function resolveCanonicalInput(
  project: ProjectRecord | undefined | null,
  clip: ClipRecord | undefined | null,
  segmentsOverride?: TranscriptSegment[],
  styleOverride?: CaptionStyleConfig
) {
  const style = styleOverride ?? getCanonicalCaptionStyle(project, clip);
  const segments = (
    segmentsOverride && segmentsOverride.length > 0
      ? segmentsOverride
      : getCanonicalClipSegments(project, clip)
  ).map((s) => clampSegmentWords(s));
  const clipStart = clip?.startTime ?? 0;
  const maxSegEnd = segments.reduce((acc, s) => Math.max(acc, s.end), 0);
  const clipDur = Math.max(
    1,
    clip ? clip.endTime - clip.startTime : project?.metadata?.duration || maxSegEnd || 30
  );
  return { style, segments, clipStart, clipDur };
}

export function formatSrtCanonical(params: {
  project?: ProjectRecord | null;
  clip?: ClipRecord | null;
  segments?: TranscriptSegment[];
  style?: CaptionStyleConfig;
}): string {
  const { style, segments, clipStart, clipDur } = resolveCanonicalInput(
    params.project,
    params.clip,
    params.segments,
    params.style
  );
  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;
  const effectiveWordsPerLine = Math.max(1, Math.min(12, style.wordsPerLine || 4));
  const wordsPerGroup = Math.max(1, Math.min(18, effectiveWordsPerLine * (style.maxLines || 2)));

  const blocks: string[] = [];
  let index = 1;

  for (const seg of segments) {
    if (seg.words && seg.words.length > 0) {
      for (let i = 0; i < seg.words.length; i += wordsPerGroup) {
        const group = seg.words.slice(i, i + wordsPerGroup);
        if (group.length === 0) continue;
        const start = Math.max(0, group[0].start - clipStart + offsetSec);
        const end = Math.min(
          clipDur,
          Math.max(start + 0.18, group[group.length - 1].end - clipStart + offsetSec)
        );
        if (end <= 0 || start >= clipDur) continue;
        const lines: string[] = [];
        for (let k = 0; k < group.length; k += effectiveWordsPerLine) {
          const lineTokens = group
            .slice(k, k + effectiveWordsPerLine)
            .map((w) => formatWordCase(w.word, style));
          lines.push(lineTokens.join(' '));
        }
        blocks.push(`${index}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${lines.join('\n')}\n`);
        index++;
      }
    } else {
      const start = Math.max(0, seg.start - clipStart + offsetSec);
      const end = Math.min(clipDur, Math.max(start + 0.2, seg.end - clipStart + offsetSec));
      if (end <= 0 || start >= clipDur) continue;
      const formattedText = seg.text
        .trim()
        .split(/\s+/)
        .map((w) => formatWordCase(w, style))
        .join(' ');
      blocks.push(`${index}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${formattedText}\n`);
      index++;
    }
  }
  return blocks.join('\n');
}

export function formatVttCanonical(params: {
  project?: ProjectRecord | null;
  clip?: ClipRecord | null;
  segments?: TranscriptSegment[];
  style?: CaptionStyleConfig;
}): string {
  const { style, segments, clipStart, clipDur } = resolveCanonicalInput(
    params.project,
    params.clip,
    params.segments,
    params.style
  );
  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;
  const effectiveWordsPerLine = Math.max(1, Math.min(12, style.wordsPerLine || 4));
  const wordsPerGroup = Math.max(1, Math.min(18, effectiveWordsPerLine * (style.maxLines || 2)));

  const blocks: string[] = ['WEBVTT\n'];

  for (const seg of segments) {
    if (seg.words && seg.words.length > 0) {
      for (let i = 0; i < seg.words.length; i += wordsPerGroup) {
        const group = seg.words.slice(i, i + wordsPerGroup);
        if (group.length === 0) continue;
        const start = Math.max(0, group[0].start - clipStart + offsetSec);
        const end = Math.min(
          clipDur,
          Math.max(start + 0.18, group[group.length - 1].end - clipStart + offsetSec)
        );
        if (end <= 0 || start >= clipDur) continue;
        const lines: string[] = [];
        for (let k = 0; k < group.length; k += effectiveWordsPerLine) {
          const lineTokens = group
            .slice(k, k + effectiveWordsPerLine)
            .map((w) => formatWordCase(w.word, style));
          lines.push(lineTokens.join(' '));
        }
        blocks.push(`${formatVttTime(start)} --> ${formatVttTime(end)}\n${lines.join('\n')}\n`);
      }
    } else {
      const start = Math.max(0, seg.start - clipStart + offsetSec);
      const end = Math.min(clipDur, Math.max(start + 0.2, seg.end - clipStart + offsetSec));
      if (end <= 0 || start >= clipDur) continue;
      const formattedText = seg.text
        .trim()
        .split(/\s+/)
        .map((w) => formatWordCase(w, style))
        .join(' ');
      blocks.push(`${formatVttTime(start)} --> ${formatVttTime(end)}\n${formattedText}\n`);
    }
  }
  return blocks.join('\n');
}

export function formatTxtCanonical(params: {
  project?: ProjectRecord | null;
  clip?: ClipRecord | null;
  segments?: TranscriptSegment[];
  style?: CaptionStyleConfig;
  includeTimestamps?: boolean;
}): string {
  const { style, segments, clipStart, clipDur } = resolveCanonicalInput(
    params.project,
    params.clip,
    params.segments,
    params.style
  );
  const includeTimestamps = params.includeTimestamps ?? true;
  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;

  const lines: string[] = [];
  for (const seg of segments) {
    const start = Math.max(0, seg.start - clipStart + offsetSec);
    const end = Math.min(clipDur, Math.max(start + 0.15, seg.end - clipStart + offsetSec));
    if (end <= 0 || start >= clipDur) continue;
    const text = seg.text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => formatWordCase(w, style))
      .join(' ');
    if (!text) continue;
    if (includeTimestamps) {
      lines.push(`[${formatReadableTimestamp(start)} - ${formatReadableTimestamp(end)}] ${text}`);
    } else {
      lines.push(text);
    }
  }
  return lines.join('\n') + (lines.length > 0 ? '\n' : '');
}

export function formatJsonCanonical(params: {
  project?: ProjectRecord | null;
  clip?: ClipRecord | null;
  segments?: TranscriptSegment[];
  style?: CaptionStyleConfig;
}): string {
  const { style, segments, clipStart, clipDur } = resolveCanonicalInput(
    params.project,
    params.clip,
    params.segments,
    params.style
  );
  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;

  const exportedSegments = segments
    .map((seg, idx) => {
      const startTime = Number(Math.max(0, seg.start - clipStart + offsetSec).toFixed(3));
      const endTime = Number(
        Math.min(clipDur, Math.max(startTime + 0.1, seg.end - clipStart + offsetSec)).toFixed(3)
      );
      const words = (seg.words || []).map((w) => ({
        word: formatWordCase(w.word, style),
        startTime: Number(Math.max(0, w.start - clipStart + offsetSec).toFixed(3)),
        endTime: Number(
          Math.min(clipDur, Math.max(0, w.end - clipStart + offsetSec)).toFixed(3)
        ),
      }));
      return {
        index: idx + 1,
        id: seg.id,
        startTime,
        endTime,
        duration: Number(Math.max(0.05, endTime - startTime).toFixed(3)),
        text: seg.text
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((w) => formatWordCase(w, style))
          .join(' '),
        speaker: seg.speaker || 'Speaker 1',
        words,
      };
    })
    .filter((s) => s.text.length > 0 && s.endTime > 0 && s.startTime < clipDur);

  const payload = {
    projectId: params.project?.id || params.clip?.projectId || 'project',
    projectName: params.project?.name || params.clip?.title || 'Captions',
    mediaType: params.project?.mediaType || (isAudioProject(params.project) ? 'audio' : 'video'),
    language: params.project?.detectedLanguage || params.project?.analysisConfig?.language || 'auto',
    clipId: params.clip?.id || params.project?.id || 'clip',
    clipTitle: params.clip?.title || params.project?.name || 'Captions',
    clipStartTime: Number(clipStart.toFixed(3)),
    clipEndTime: Number((clipStart + clipDur).toFixed(3)),
    clipDuration: Number(clipDur.toFixed(3)),
    timingOffsetMs: style.timingOffsetMs || 0,
    captionStyle: style,
    segmentCount: exportedSegments.length,
    wordCount: exportedSegments.reduce((sum, s) => sum + s.words.length, 0),
    exportedAt: new Date().toISOString(),
    captions: exportedSegments,
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Generates an Advanced SubStation Alpha (.ass) subtitle file directly from canonical style & segments.
 * Shares exact geometry, font, colors, opacity, and animation math with server/renderer.ts.
 */
export function formatAssCanonical(params: {
  project?: ProjectRecord | null;
  clip?: ClipRecord | null;
  segments?: TranscriptSegment[];
  style?: CaptionStyleConfig;
  outWidth?: number;
  outHeight?: number;
  resolvedFontName?: string;
}): string {
  const { style, segments, clipStart, clipDur } = resolveCanonicalInput(
    params.project,
    params.clip,
    params.segments,
    params.style
  );

  const aspect = params.clip?.framing?.aspectRatio || params.project?.analysisConfig?.aspectRatio || '9:16';
  const outWidth =
    params.outWidth ||
    (aspect === '16:9' ? 1920 : aspect === '4:3' ? 1440 : 1080);
  const outHeight =
    params.outHeight ||
    (aspect === '16:9' ? 1080 : aspect === '1:1' ? 1080 : aspect === '4:5' ? 1350 : aspect === '4:3' ? 1080 : 1920);

  const assFont = params.resolvedFontName || style.fontFamily || 'Plus Jakarta Sans';
  const isLandscape = outWidth > outHeight;
  const scaleFactor = Math.min(outWidth, outHeight) / 720;
  const orientationMultiplier = isLandscape ? 1.02 : 1.18;
  const assFontSize = Math.max(18, Math.round(style.fontSize * scaleFactor * orientationMultiplier));

  const rowBase = style.position === 'top' ? 7 : style.position === 'middle' ? 4 : 1;
  const colOffset = style.alignment === 'left' ? 0 : style.alignment === 'right' ? 2 : 1;
  const alignment = rowBase + colOffset;

  const textAlpha = Math.max(0, Math.min(1, style.textOpacity ?? 1));
  const highlightAlpha = Math.max(0, Math.min(1, style.highlightOpacity ?? 1));
  const strokeAlpha = Math.max(0, Math.min(1, style.strokeOpacity ?? 1));
  const shadowAlpha = Math.max(0, Math.min(1, style.shadowOpacity ?? 0.85));
  const glowAlpha = Math.max(0, Math.min(1, style.glowOpacity ?? 0.9));

  const primaryCol = hexToAssColor(style.textColor, textAlpha);
  const highlightCol = hexToAssColor(style.highlightColor, highlightAlpha);
  const glowCol = hexToAssColor(style.highlightColor, glowAlpha);
  const hasBox = (style.backgroundOpacity ?? 0) > 0.03;
  const boxCol = hexToAssColor(style.backgroundColor || '#000000', style.backgroundOpacity ?? 0.65);

  const hasStroke = (style.strokeWidth ?? 0) > 0 && strokeAlpha > 0.01;
  const strokeCol = hexToAssColor(style.strokeColor || '#000000', hasStroke ? strokeAlpha : 0);
  const shadowHex = style.shadowColor || '#000000';
  const shadowCol = hexToAssColor(shadowHex, style.shadow && shadowAlpha > 0.01 ? shadowAlpha : 0);

  const strokeWidthAss = hasStroke
    ? Number(Math.max(0.6, style.strokeWidth * scaleFactor * 0.85).toFixed(1))
    : 0;
  const boxOutlineAss = Number(
    Math.max(5, ((style.backgroundPadding ?? 10) * 0.85 + (style.strokeWidth ?? 0) * 0.35) * scaleFactor).toFixed(1)
  );
  const shadowBase = style.shadowBlur !== undefined ? Math.max(0.8, style.shadowBlur * 0.22) : 2.2;
  const shadowDepth = style.shadow && shadowAlpha > 0.01 ? Number((shadowBase * scaleFactor).toFixed(1)) : 0;
  const boldFlag = style.fontWeight >= 600 ? -1 : 0;
  const italicFlag = style.italic ? -1 : 0;
  const rawSpacing = style.letterSpacing !== undefined ? style.letterSpacing : style.uppercase ? 0.8 : 0;
  const letterSpacing = Number((rawSpacing * scaleFactor).toFixed(1));

  const marginHPercent = isLandscape ? 0.075 : 0.06;
  const marginH = Math.round(outWidth * marginHPercent);

  const horizPct = Math.max(8, Math.min(92, style.horizontalOffset ?? 50));
  const isCustomHoriz = Math.abs(horizPct - 50) > 0.5;
  const posX =
    style.alignment === 'left' && !isCustomHoriz
      ? marginH
      : style.alignment === 'right' && !isCustomHoriz
        ? outWidth - marginH
        : Math.round((horizPct / 100) * outWidth);

  let posY: number;
  let marginV: number;
  if (style.position === 'top') {
    const topPct = Math.max(3, Math.min(85, style.verticalOffset));
    posY = Math.round((topPct / 100) * outHeight);
    marginV = posY;
  } else if (style.position === 'middle') {
    const midPct = Math.max(10, Math.min(90, style.verticalOffset));
    posY = Math.round((midPct / 100) * outHeight);
    marginV = 20;
  } else {
    const bottomPct = Math.max(3, Math.min(85, 100 - style.verticalOffset));
    posY = Math.round(((100 - bottomPct) / 100) * outHeight);
    marginV = Math.round((bottomPct / 100) * outHeight);
  }

  const posTag = `\\an${alignment}\\pos(${posX},${posY})`;

  const header = [
    '[Script Info]',
    `Title: ${params.clip?.title || params.project?.name || 'Captions'}`,
    'ScriptType: v4.00+',
    `PlayResX: ${outWidth}`,
    `PlayResY: ${outHeight}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: BoxBg,${assFont},${assFontSize},&HFF000000,&HFF000000,${boxCol},${boxCol},${boldFlag},${italicFlag},0,0,100,100,${letterSpacing},0,3,${boxOutlineAss},0,${alignment},${marginH},${marginH},${marginV},1`,
    `Style: Default,${assFont},${assFontSize},${primaryCol},${highlightCol},${strokeCol},${shadowCol},${boldFlag},${italicFlag},0,0,100,100,${letterSpacing},0,1,${strokeWidthAss},${shadowDepth},${alignment},${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const leadInSec = (style.wordLeadInMs ?? 35) / 1000;
  const offsetSec = (style.timingOffsetMs || 0) / 1000 - leadInSec;
  const effectiveWordsPerLine = Math.max(1, Math.min(12, style.wordsPerLine || 4));
  const wordsPerGroup = Math.max(1, Math.min(18, effectiveWordsPerLine * (style.maxLines || 2)));
  const speed = Math.max(0.4, Math.min(2.5, style.animationSpeed ?? 1.0));
  const waveAmp = Math.max(2, Math.min(20, style.waveAmplitude ?? 7));
  const activeScalePct = Math.round(Math.max(100, Math.min(140, (style.activeWordScale ?? 1.1) * 100)));
  const glowBlur = Number(
    Math.max(1.2, Math.min(7.5, ((style.glowIntensity ?? 14) / 6) * scaleFactor * Math.max(0.2, glowAlpha))).toFixed(1)
  );
  const hasActivePill = (style.activeWordBgOpacity ?? 0) > 0.04 && Boolean(style.activeWordBgColor);
  const activePillBgr = hexToAssBgrOnly(style.activeWordBgColor || '#10B981');
  const activePillAlphaHex = opacityToAssAlphaHex(style.activeWordBgOpacity ?? 0.9);
  const activePillBord = Number(Math.max(4.5, (5.5 + (style.strokeWidth ?? 0) * 0.35) * scaleFactor).toFixed(1));
  const extraWordSpaces = (style.wordSpacing ?? 4) >= 9 ? '  ' : ' ';

  const lines: string[] = [];

  for (const seg of segments) {
    const words: WordTiming[] = seg.words.length
      ? seg.words
      : [{ id: seg.id, word: seg.text, start: seg.start, end: seg.end }];

    for (let i = 0; i < words.length; i += wordsPerGroup) {
      const group = words.slice(i, i + wordsPerGroup);
      if (group.length === 0) continue;

      const grpStart = Math.max(0, group[0].start - clipStart + offsetSec);
      const grpEnd = Math.min(
        clipDur,
        Math.max(grpStart + 0.14, group[group.length - 1].end - clipStart + offsetSec)
      );
      if (grpEnd <= 0 || grpStart >= clipDur) continue;

      if (style.wordLevelHighlight) {
        for (let activeIdx = 0; activeIdx < group.length; activeIdx++) {
          const w = group[activeIdx];
          const wStart = Math.max(0, w.start - clipStart + offsetSec);
          const wEnd = Math.min(
            clipDur,
            Math.max(
              wStart + 0.05,
              (activeIdx === group.length - 1 ? group[activeIdx].end : group[activeIdx + 1].start) -
                clipStart +
                offsetSec
            )
          );
          if (wEnd <= 0 || wStart >= clipDur) continue;

          const baseBlur = '\\blur0.4';
          const fadeMs = Math.round(90 / speed);
          const fadeTag =
            style.animation === 'fade' || style.animation === 'slide'
              ? activeIdx === 0
                ? `\\fad(${fadeMs},0)`
                : activeIdx === group.length - 1
                  ? `\\fad(0,${fadeMs})`
                  : ''
              : '';
          const linePrefix = `{${posTag}${fadeTag}${baseBlur}}`;

          const animDur1 = Math.max(40, Math.round(110 / speed));
          const animDur2 = Math.max(80, Math.round(220 / speed));
          const waveTilt = Math.max(2, Math.min(9, Math.round(waveAmp * 0.55)));
          const waveScaleHi = Math.min(138, activeScalePct + Math.round(waveAmp * 0.9));

          let activeGeom = '';
          if (style.animation === 'wave') {
            activeGeom = `\\fscx${activeScalePct}\\fscy${waveScaleHi}\\frz${waveTilt}\\t(0,${animDur1},\\fscy${Math.max(96, activeScalePct - 4)}\\frz-${waveTilt})\\t(${animDur1},${animDur2},\\fscy${activeScalePct}\\frz0)`;
          } else if (style.animation === 'bounce') {
            const bounceY = Math.min(142, activeScalePct + Math.round(waveAmp * 1.4));
            activeGeom = `\\fscx${activeScalePct}\\fscy${bounceY}\\t(0,${animDur1},\\fscx${Math.max(102, activeScalePct - 4)}\\fscy${Math.max(102, activeScalePct - 4)})`;
          } else if (style.animation === 'shake') {
            const shakeDeg = Math.max(2, Math.min(8, Math.round(waveAmp * 0.5)));
            const s1 = Math.max(25, Math.round(45 / speed));
            const s2 = s1 * 2;
            const s3 = s1 * 3;
            activeGeom = `\\fscx${activeScalePct}\\fscy${activeScalePct}\\frz${shakeDeg}\\t(0,${s1},\\frz-${shakeDeg})\\t(${s1},${s2},\\frz${Math.round(shakeDeg * 0.6)})\\t(${s2},${s3},\\frz0)`;
          } else if (style.animation === 'neon_pulse' || style.animation === 'glow') {
            const pulseScale = style.animation === 'neon_pulse' ? Math.max(108, activeScalePct) : activeScalePct;
            activeGeom = `\\fscx${pulseScale}\\fscy${pulseScale}\\t(0,${animDur1},\\fscx104\\fscy104)`;
          } else if (style.animation === 'flip') {
            activeGeom = `\\frx70\\fscx${activeScalePct}\\fscy${activeScalePct}\\t(0,${animDur1},\\frx0)`;
          } else if (style.animation === 'pop') {
            const popPeak = Math.min(140, activeScalePct + 6);
            activeGeom = `\\fscx${popPeak}\\fscy${popPeak}\\t(0,${animDur1},\\fscx${activeScalePct}\\fscy${activeScalePct})`;
          } else if (style.animation === 'karaoke' || style.animation === 'typewriter') {
            activeGeom = `\\fscx${activeScalePct}\\fscy${activeScalePct}`;
          }

          if (hasBox) {
            const boxTokens = group.map((token, idx) => {
              const safeWord = escapeAssText(formatWordCase(token.word, style));
              const lineBreak =
                idx > 0 && idx % effectiveWordsPerLine === 0 ? '\\N' : idx > 0 ? extraWordSpaces : '';
              if (style.animation === 'typewriter' && idx > activeIdx) {
                return `${lineBreak}{\\alpha&HFF&}${safeWord}{\\1a&HFF&\\3a${opacityToAssAlphaHex(style.backgroundOpacity ?? 0.65)}\\4a${opacityToAssAlphaHex(style.backgroundOpacity ?? 0.65)}}`;
              }
              return `${lineBreak}${safeWord}`;
            });
            lines.push(
              `Dialogue: 0,${formatAssTime(wStart)},${formatAssTime(wEnd)},BoxBg,,0,0,0,,{${posTag}${fadeTag}}${boxTokens.join('')}`
            );
          }

          if (hasActivePill) {
            const pillTokens = group.map((token, idx) => {
              const safeWord = escapeAssText(formatWordCase(token.word, style));
              const lineBreak =
                idx > 0 && idx % effectiveWordsPerLine === 0 ? '\\N' : idx > 0 ? extraWordSpaces : '';
              if (idx === activeIdx) {
                return `${lineBreak}{\\1a${activePillAlphaHex}\\3a${activePillAlphaHex}\\4a&HFF&\\c${activePillBgr}\\3c${activePillBgr}\\bord${activePillBord}\\shad0\\blur0.6${activeGeom}}${safeWord}{\\1a&HFF&\\3a&HFF&\\4a&HFF&\\bord${strokeWidthAss}\\fscx100\\fscy100\\frz0\\frx0}`;
              }
              return `${lineBreak}{\\1a&HFF&\\3a&HFF&\\4a&HFF&}${safeWord}`;
            });
            lines.push(
              `Dialogue: 1,${formatAssTime(wStart)},${formatAssTime(wEnd)},Default,,0,0,0,,{${posTag}${fadeTag}\\1a&HFF&\\3a&HFF&\\4a&HFF&}${pillTokens.join('')}`
            );
          }

          const formattedTokens = group.map((token, idx) => {
            const safeWord = escapeAssText(formatWordCase(token.word, style));
            const lineBreak =
              idx > 0 && idx % effectiveWordsPerLine === 0 ? '\\N' : idx > 0 ? extraWordSpaces : '';

            if (style.animation === 'typewriter' && idx > activeIdx) {
              return `${lineBreak}{\\alpha&HFF&}${safeWord}{\\1a${opacityToAssAlphaHex(textAlpha)}\\3a${opacityToAssAlphaHex(hasStroke ? strokeAlpha : 0)}\\4a${opacityToAssAlphaHex(style.shadow ? shadowAlpha : 0)}}`;
            }

            if (idx === activeIdx) {
              if (style.animation === 'neon_pulse' || style.animation === 'glow') {
                return `${lineBreak}{\\c${highlightCol}\\3c${glowCol}\\blur${glowBlur}${activeGeom}}${safeWord}{\\c${primaryCol}\\3c${strokeCol}\\blur0.4\\fscx100\\fscy100\\frz0\\frx0}`;
              }
              return `${lineBreak}{\\c${highlightCol}${activeGeom}}${safeWord}{\\c${primaryCol}\\fscx100\\fscy100\\frz0\\frx0}`;
            }

            if (style.animation === 'wave') {
              const phaseTilt =
                (idx + activeIdx) % 2 === 0
                  ? Math.max(1, Math.round(waveTilt * 0.45))
                  : -Math.max(1, Math.round(waveTilt * 0.45));
              return `${lineBreak}{\\frz${phaseTilt}\\t(0,${animDur2},\\frz${-phaseTilt})}${safeWord}{\\frz0}`;
            }

            if (style.animation === 'karaoke' && idx < activeIdx) {
              return `${lineBreak}{\\c${highlightCol}}${safeWord}{\\c${primaryCol}}`;
            }

            return `${lineBreak}${safeWord}`;
          });

          lines.push(
            `Dialogue: 2,${formatAssTime(wStart)},${formatAssTime(wEnd)},Default,,0,0,0,,${linePrefix}${formattedTokens.join('')}`
          );
        }
      } else {
        const formattedTokens = group.map((token, idx) => {
          const safeWord = escapeAssText(formatWordCase(token.word, style));
          const lineBreak =
            idx > 0 && idx % effectiveWordsPerLine === 0 ? '\\N' : idx > 0 ? extraWordSpaces : '';
          return `${lineBreak}${safeWord}`;
        });
        if (hasBox) {
          lines.push(
            `Dialogue: 0,${formatAssTime(grpStart)},${formatAssTime(grpEnd)},BoxBg,,0,0,0,,{${posTag}}${formattedTokens.join('')}`
          );
        }
        const animTag =
          style.animation === 'fade' || style.animation === 'slide'
            ? `{${posTag}\\fad(120,120)\\blur0.4}`
            : style.animation === 'pop' || style.animation === 'bounce'
              ? `{${posTag}\\fscx95\\fscy95\\t(0,110,\\fscx100\\fscy100)\\blur0.4}`
              : style.animation === 'wave'
                ? `{${posTag}\\frz2\\t(0,180,\\frz-2)\\t(180,360,\\frz0)\\blur0.4}`
                : `{${posTag}\\blur0.4}`;
        lines.push(
          `Dialogue: 2,${formatAssTime(grpStart)},${formatAssTime(grpEnd)},Default,,0,0,0,,${animTag}${formattedTokens.join('')}`
        );
      }
    }
  }

  return [...header, ...lines, ''].join('\n');
}
