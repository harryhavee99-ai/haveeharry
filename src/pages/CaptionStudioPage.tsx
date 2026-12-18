import React, { useEffect, useMemo, useState } from 'react';
import {
  Save,
  Layers,
  CheckCircle2,
  Loader2,
  UploadCloud,
  Download,
  FileText,
  Sparkles,
  ShieldCheck,
  Film,
  AlertCircle,
  Edit3,
  Waves,
  AudioWaveform,
  Type as TypeIcon,
  Layout,
  Play,
  RotateCcw,
  Plus,
  Trash2,
  Wand2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type {
  AspectRatio,
  CaptionAlignment,
  CaptionAnimation,
  CaptionPosition,
  CaptionStyleConfig,
  ClipRecord,
  ExportJob,
  ExportOptions,
  NavPage,
  ProjectRecord,
  TranscriptSegment,
} from '../../shared/types.ts';
import {
  CAPTION_FONTS,
  CAPTION_FONT_GROUPS,
  CAPTION_PRESETS,
  SUPPORTED_LANGUAGES,
  getCanvasFontStack,
} from '../../shared/presets.ts';
import { rebuildSegmentWordsWeighted } from '../../shared/captionSync.ts';
import { ClipPreviewPlayer } from '../components/ClipPreviewPlayer.tsx';
import { api, isStaticBrowserMode } from '../lib/api.ts';
import { formatBytes, formatTimecode, isRtlText } from '../lib/format.ts';

interface CaptionStudioPageProps {
  project: ProjectRecord | null;
  clipId: string | null;
  exportJobs: ExportJob[];
  onSelectClip: (clipId: string) => void;
  onSaveClip: (projectId: string, clip: ClipRecord) => Promise<ClipRecord>;
  onApplyToAll: (
    projectId: string,
    clipId: string,
    style: CaptionStyleConfig
  ) => Promise<void>;
  onCreateFullVideoCaptions: (
    projectId: string,
    payload?: { captionPresetId?: string; autoRender?: boolean }
  ) => Promise<void>;
  onResyncAudioCaptions?: (projectId: string, clipId?: string) => Promise<number>;
  onAnalyzeClipAudioCaptions?: (
    projectId: string,
    clipId: string,
    language?: string
  ) => Promise<{ alignedSegments: number; wordCount: number }>;
  onCreateTranscriptProject?: (payload: {
    name?: string;
    content: string;
    filename?: string;
    language?: string;
    aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
    captionPresetId?: string;
    animation?: CaptionAnimation;
    targetDurationSeconds?: number;
  }) => Promise<{
    project: ProjectRecord;
    clip: ClipRecord;
  }>;
  onImportClipTranscript?: (
    projectId: string,
    clipId: string,
    payload: {
      content: string;
      filename?: string;
      syncWithAudio?: boolean;
    }
  ) => Promise<{ segmentsCount: number; wordCount: number }>;
  onExportClip: (
    projectId: string,
    clipId: string,
    options?: Partial<ExportOptions>
  ) => Promise<void>;
  onNavigate: (page: NavPage) => void;
}

type SettingsTab = 'all' | 'presets' | 'animation' | 'typography' | 'layout' | 'sync' | 'words';

const ANIMATION_OPTIONS: Array<{
  id: CaptionAnimation;
  label: string;
  badge: string;
  desc: string;
}> = [
  { id: 'wave', label: 'Waving Flow', badge: 'WAVE', desc: 'Smooth continuous sinusoidal wave motion across words' },
  { id: 'bounce', label: 'Elastic Bounce', badge: 'BOUNCE', desc: 'Active spoken word bounces upward on vocal beat' },
  { id: 'pop', label: 'Pop Spring', badge: 'POP', desc: 'Punchy creator spring scale on active word' },
  { id: 'karaoke', label: 'Karaoke Sweep', badge: 'KARAOKE', desc: 'Progressive word-by-word illumination along line' },
  { id: 'typewriter', label: 'Typewriter Reveal', badge: 'TYPE', desc: 'Words appear live one-by-one as voiceover speaks' },
  { id: 'shake', label: 'Hype Shake', badge: 'SHAKE', desc: 'High-energy micro-shake emphasis on spoken word' },
  { id: 'neon_pulse', label: 'Neon Pulse Halo', badge: 'NEON', desc: 'Radiant multi-layer pulsing aura around active word' },
  { id: 'flip', label: '3D Flip In', badge: '3D FLIP', desc: 'Perspective 3D tilt-in reveal on each spoken word' },
  { id: 'glow', label: 'Radiant Glow', badge: 'GLOW', desc: 'Luminous studio halo highlight on spoken word' },
  { id: 'slide', label: 'Slide Up', badge: 'SLIDE', desc: 'Clean editorial upward entrance transition' },
  { id: 'fade', label: 'Smooth Fade', badge: 'FADE', desc: 'Cinema broadcast cross-fade transition' },
  { id: 'none', label: 'Static Clean', badge: 'STATIC', desc: 'Zero motion distraction with instant word highlight' },
];

function rebuildWordTimings(seg: TranscriptSegment, nextText: string): TranscriptSegment {
  return rebuildSegmentWordsWeighted(seg, nextText);
}

function smartFormatAndSplitClientSegments(
  segments: TranscriptSegment[],
  maxWords = 5
): TranscriptSegment[] {
  const formatLine = (raw: string) => {
    let t = raw.replace(/\s+/g, ' ').trim();
    if (!t) return '';
    t = t.replace(/\s+([,.;:!?؟۔])/g, '$1');
    t = t.replace(/(^|[.!?]\s+)([a-z])/g, (_m, p: string, c: string) => `${p}${c.toUpperCase()}`);
    t = t.replace(/\bi\b/g, 'I');
    return t;
  };

  const out: TranscriptSegment[] = [];
  for (const seg of segments) {
    const clean = formatLine(seg.text);
    const tokens = clean ? clean.split(' ') : [];
    if (tokens.length <= maxWords) {
      out.push(rebuildWordTimings({ ...seg, text: clean }, clean));
      continue;
    }

    const groups: string[][] = [];
    let cur: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      cur.push(tok);
      const rem = tokens.length - 1 - i;
      const hasPunct = /[,.;:!?؟۔—–\-]+["')\]}]*$/.test(tok);
      const nextTok = rem > 0 ? tokens[i + 1].toLowerCase() : '';
      const isBreathConj =
        cur.length >= 3 &&
        rem >= 2 &&
        /^(aur|lekin|magar|kyunke|kyunki|toh|phir|ya|ke|ki|jab|agar|and|but|because|so|then|when|if|or)$/.test(
          nextTok
        );
      if (
        (hasPunct && cur.length >= 2 && rem >= 2) ||
        isBreathConj ||
        (cur.length >= 4 && rem >= 3) ||
        cur.length >= maxWords
      ) {
        groups.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) {
      if (groups.length > 0 && cur.length === 1 && groups[groups.length - 1].length < maxWords) {
        groups[groups.length - 1].push(cur[0]);
      } else {
        groups.push(cur);
      }
    }

    const totalDur = Math.max(0.25, seg.end - seg.start);
    const weights = groups.map((g) => {
      const joined = g.join(' ');
      const pBonus = /[.!?؟۔]$/.test(joined) ? 0.65 : /[,;:]$/.test(joined) ? 0.35 : 0.1;
      return Math.max(1, g.length * 0.9 + joined.length * 0.08 + pBonus);
    });
    const sumW = weights.reduce((a, b) => a + b, 0);
    let cursor = seg.start;

    groups.forEach((g, gIdx) => {
      const slot = (weights[gIdx] / sumW) * totalDur;
      const subStart = Number(cursor.toFixed(3));
      const subEnd = Number(
        (gIdx === groups.length - 1 ? seg.end : Math.min(seg.end, cursor + slot)).toFixed(3)
      );
      cursor += slot;
      const phraseText = formatLine(g.join(' '));
      const baseSeg: TranscriptSegment = {
        ...seg,
        id: gIdx === 0 ? seg.id : `${seg.id}_sub${gIdx}_${Date.now()}`,
        start: subStart,
        end: Math.max(subStart + 0.18, subEnd),
        text: phraseText,
        words: [],
      };
      out.push(rebuildWordTimings(baseSeg, phraseText));
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

export function CaptionStudioPage({
  project,
  clipId,
  exportJobs,
  onSelectClip,
  onSaveClip,
  onApplyToAll,
  onCreateFullVideoCaptions,
  onResyncAudioCaptions,
  onAnalyzeClipAudioCaptions,
  onCreateTranscriptProject,
  onImportClipTranscript,
  onExportClip,
  onNavigate,
}: CaptionStudioPageProps) {
  const sourceClip = useMemo(() => {
    if (!project || project.clips.length === 0) return null;
    return (
      project.clips.find((c) => c.id === clipId) ??
      project.clips.find((c) => c.isFullVideoCaption) ??
      project.clips[0]
    );
  }, [project, clipId]);

  const hasFullVideoTrack = useMemo(
    () => Boolean(project?.clips.some((c) => c.isFullVideoCaption)),
    [project?.clips]
  );

  const [style, setStyle] = useState<CaptionStyleConfig>(
    sourceClip ? { ...sourceClip.captionStyle } : { ...CAPTION_PRESETS[0].config }
  );
  const [editedSegments, setEditedSegments] = useState<TranscriptSegment[] | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>('all');
  const [seekTime, setSeekTime] = useState<number | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [applyingAll, setApplyingAll] = useState(false);
  const [creatingFull, setCreatingFull] = useState(false);
  const [resyncingAudio, setResyncingAudio] = useState(false);
  const [analyzingClipAudio, setAnalyzingClipAudio] = useState(false);
  const [analysisLanguage, setAnalysisLanguage] = useState<string>(
    project?.analysisConfig?.language || 'auto'
  );
  const [showImportTranscriptDrawer, setShowImportTranscriptDrawer] = useState(false);
  const [importTranscriptText, setImportTranscriptText] = useState('');
  const [importTranscriptFilename, setImportTranscriptFilename] = useState<string | null>(null);
  const [importingTranscript, setImportingTranscript] = useState(false);
  const [renderingMp4, setRenderingMp4] = useState(false);
  const [downloadingMp4, setDownloadingMp4] = useState(false);
  const [downloadingRawClip, setDownloadingRawClip] = useState(false);
  const [downloadRenderProgress, setDownloadRenderProgress] = useState<number | null>(null);
  const [downloadingSoftSub, setDownloadingSoftSub] = useState(false);
  const [downloadingChroma, setDownloadingChroma] = useState(false);
  const [downloadingSubtitleFormat, setDownloadingSubtitleFormat] = useState<'srt' | 'vtt' | 'txt' | 'json' | 'ass' | null>(null);
  const [chromaColor, setChromaColor] = useState<'#00FF00' | '#00B140' | '#0047AB' | '#000000'>('#00FF00');
  const [chromaIncludeAudio, setChromaIncludeAudio] = useState(true);
  const [chromaPreviewEnabled, setChromaPreviewEnabled] = useState(false);
  const [trimStartSec, setTrimStartSec] = useState<number>(sourceClip?.startTime ?? 0);
  const [trimEndSec, setTrimEndSec] = useState<number>(sourceClip?.endTime ?? 30);
  const [framingOverride, setFramingOverride] = useState<{
    aspectRatio: AspectRatio;
    backgroundBlur: boolean;
    preserveOriginalVideo: boolean;
  } | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Manual Caption Line & Word Authoring State
  const [newSegStartSec, setNewSegStartSec] = useState<number>(0);
  const [newSegEndSec, setNewSegEndSec] = useState<number>(2.2);
  const [newSegSpeaker, setNewSegSpeaker] = useState<string>('Speaker 1');
  const [newSegText, setNewSegText] = useState<string>('');
  const [expandedWordSegIds, setExpandedWordSegIds] = useState<Record<string, boolean>>({});
  const [newWordDrafts, setNewWordDrafts] = useState<
    Record<string, { word: string; start: number; end: number }>
  >({});

  const [fontCategoryTab, setFontCategoryTab] = useState<string>('all');
  const lastClipIdRef = React.useRef<string | null>(null);

  useEffect(() => {
    if (!sourceClip) return;
    const isClipSwitch = lastClipIdRef.current !== sourceClip.id;
    lastClipIdRef.current = sourceClip.id;
    if (isClipSwitch) {
      setStyle({ ...sourceClip.captionStyle });
      setEditedSegments(sourceClip.customSegments ?? null);
      setTrimStartSec(sourceClip.startTime);
      setTrimEndSec(sourceClip.endTime);
      setFramingOverride(null);
      setNewSegStartSec(0);
      setNewSegEndSec(Math.min(2.2, Math.max(0.5, sourceClip.duration)));
    } else if (!hasLocalUnsavedEdits) {
      setStyle({ ...sourceClip.captionStyle });
      setEditedSegments(sourceClip.customSegments ?? null);
      setTrimStartSec(sourceClip.startTime);
      setTrimEndSec(sourceClip.endTime);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceClip?.id, sourceClip?.updatedAt]);

  useEffect(() => {
    if (project?.analysisConfig?.language) {
      setAnalysisLanguage(project.analysisConfig.language);
    }
  }, [project?.id, project?.analysisConfig?.language]);

  const baseSegments = useMemo(() => {
    if (!project || !sourceClip) return [];
    if (editedSegments && editedSegments.length > 0) return editedSegments;
    if (sourceClip.customSegments && sourceClip.customSegments.length > 0) {
      return sourceClip.customSegments;
    }
    return project.transcript.filter(
      (s) => s.end > sourceClip.startTime && s.start < sourceClip.endTime
    );
  }, [editedSegments, sourceClip, project]);

  const latestJob = useMemo(() => {
    if (!project || !sourceClip) return null;
    return exportJobs.find((j) => j.projectId === project.id && j.clipId === sourceClip.id) ?? null;
  }, [exportJobs, project, sourceClip]);

  const hasLocalUnsavedEdits = useMemo(() => {
    if (!sourceClip) return false;
    const styleDiff = JSON.stringify(style) !== JSON.stringify(sourceClip.captionStyle);
    const segDiff =
      editedSegments !== null &&
      JSON.stringify(editedSegments) !== JSON.stringify(sourceClip.customSegments ?? null);
    const trimDiff =
      Math.abs(trimStartSec - sourceClip.startTime) > 0.05 ||
      Math.abs(trimEndSec - sourceClip.endTime) > 0.05;
    return styleDiff || segDiff || trimDiff || framingOverride !== null;
  }, [style, sourceClip, editedSegments, trimStartSec, trimEndSec, framingOverride]);

  const handleTranscriptFileRead = async (file: File) => {
    try {
      const content = await file.text();
      setImportTranscriptText(content);
      setImportTranscriptFilename(file.name);
      setErrorMsg(null);
    } catch {
      setErrorMsg('Could not read transcript file. Please upload a valid .srt, .vtt, .txt, .ass, or .json file.');
    }
  };

  if (!project) {
    return (
      <div className="space-y-6 max-w-4xl mx-auto">
        <div className="p-8 sm:p-10 rounded-2xl studio-panel text-center">
          <h2 className="font-display text-xl font-semibold text-white">Caption Studio</h2>
          <p className="mt-1.5 text-sm text-zinc-400">
            Upload a video to generate synchronized captions, or upload a transcript file below (.SRT / .VTT / .TXT) in Hinglish, Roman Urdu, Urdu, or English to generate &amp; download animated Chroma Green Screen MP4 captions right away.
          </p>
          <button
            onClick={() => onNavigate('upload')}
            className="mt-5 studio-btn-primary inline-flex items-center gap-2 h-10 px-5 rounded-lg text-sm font-medium text-white"
          >
            <UploadCloud className="w-4 h-4" /> Upload Video or Transcript File
          </button>
        </div>

        {/* Standalone Transcript-to-Animated-Captions Generator directly inside Caption Studio */}
        {onCreateTranscriptProject && (
          <div className="p-6 sm:p-7 rounded-2xl studio-panel border border-[#10B981]/35 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-[#059669]/20 border border-[#10B981]/40 text-[11px] font-semibold text-emerald-300">
                  <Sparkles className="w-3.5 h-3.5 text-[#F5C451]" />
                  No Video Needed · Direct Transcript → Animated Captions MP4
                </span>
                <h3 className="mt-1.5 font-display text-lg font-bold text-white">
                  Generate Animated Captions from Transcript File (.SRT / .VTT / .TXT)
                </h3>
                <p className="text-xs text-zinc-400">
                  Upload or paste your transcript in <strong className="text-emerald-300">Hinglish</strong>, <strong className="text-emerald-300">Roman Urdu</strong>, <strong className="text-emerald-300">Urdu (اردو)</strong>, or English to preview 60fps animations and download Chroma Green Screen MP4.
                </p>
              </div>
              <label className="cursor-pointer inline-flex items-center gap-2 h-9 px-3.5 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/30 text-xs font-semibold text-[#F5C451]">
                <FileText className="w-3.5 h-3.5" />
                {importTranscriptFilename ? `Loaded: ${importTranscriptFilename}` : 'Choose .SRT / .VTT / .TXT'}
                <input
                  type="file"
                  accept=".srt,.vtt,.txt,.ass,.ssa,.json,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleTranscriptFileRead(f);
                  }}
                />
              </label>
            </div>

            {errorMsg && (
              <div className="flex items-center gap-2 px-3.5 py-2 rounded-lg bg-red-500/12 border border-red-500/30 text-xs text-red-200">
                <AlertCircle className="w-4 h-4 shrink-0" />
                {errorMsg}
              </div>
            )}

            <textarea
              rows={5}
              value={importTranscriptText}
              onChange={(e) => setImportTranscriptText(e.target.value)}
              placeholder={`Paste .SRT timestamps or plain text in Hinglish, Roman Urdu, Urdu (اردو), or English...\nExample:\n1\n00:00:00,000 --> 00:00:02,600\nBhai ye captions animation bilkul high end sync ke sath kaam karti hai!\n\n2\n00:00:02,600 --> 00:00:05,400\nAap isko Chroma Green Screen MP4 mein download kar ke kisi bhi editor mein use karein.`}
              className="w-full rounded-xl bg-[#07110C] border border-[#10B981]/25 focus:border-[#F5C451]/60 p-3.5 text-xs text-zinc-100 font-mono leading-relaxed focus:outline-none"
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={analysisLanguage}
                  onChange={(e) => setAnalysisLanguage(e.target.value)}
                  className="h-9 px-3 rounded-lg bg-[#0C1510] border border-[#D4AF37]/25 text-xs text-white"
                >
                  {SUPPORTED_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code} className="bg-[#0C1510]">
                      {lang.label}
                    </option>
                  ))}
                </select>
                <select
                  value={style.animation}
                  onChange={(e) => setStyle((s) => ({ ...s, animation: e.target.value as CaptionAnimation }))}
                  className="h-9 px-3 rounded-lg bg-[#0C1510] border border-[#D4AF37]/25 text-xs text-white"
                >
                  {ANIMATION_OPTIONS.map((anim) => (
                    <option key={anim.id} value={anim.id} className="bg-[#0C1510]">
                      Animation: {anim.label}
                    </option>
                  ))}
                </select>
              </div>

              <button
                disabled={importingTranscript || !importTranscriptText.trim()}
                onClick={async () => {
                  setErrorMsg(null);
                  setImportingTranscript(true);
                  try {
                    await onCreateTranscriptProject({
                      name: importTranscriptFilename
                        ? importTranscriptFilename.replace(/\.[^.]+$/, '')
                        : 'Transcript Animated Captions',
                      content: importTranscriptText,
                      filename: importTranscriptFilename || 'transcript.srt',
                      language: analysisLanguage,
                      captionPresetId: style.presetId || 'loki-emerald-gold',
                      animation: style.animation,
                      aspectRatio: '9:16',
                    });
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : 'Failed to create animated captions from transcript.');
                  } finally {
                    setImportingTranscript(false);
                  }
                }}
                className="studio-btn-primary inline-flex items-center gap-2 h-10 px-5 rounded-xl text-xs font-semibold text-white disabled:opacity-50"
              >
                {importingTranscript ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Sparkles className="w-4 h-4 text-[#FEF3C7]" />
                )}
                {importingTranscript ? 'Generating Animated Captions...' : 'Generate Animated Captions & Open Studio'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (!sourceClip) {
    return (
      <div className="p-10 rounded-2xl studio-panel max-w-2xl mx-auto text-center space-y-4">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-md bg-[#059669]/18 border border-[#10B981]/35 text-xs font-medium text-emerald-300">
          <ShieldCheck className="w-4 h-4 text-[#F5C451]" />
          Original Video Preserved · Zero Video Changes
        </div>
        <h2 className="font-display text-xl font-bold text-white">
          Generate High-End Captions for &ldquo;{project.name}&rdquo;
        </h2>
        <p className="text-sm text-zinc-400 leading-relaxed">
          Create studio-grade voiceover-synced captions across your entire original video without cutting, cropping, or altering colors, and download in the exact same original quality.
        </p>
        {errorMsg && (
          <div className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-red-500/12 border border-red-500/30 text-xs text-red-200">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {errorMsg}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          <button
            disabled={creatingFull}
            onClick={async () => {
              setErrorMsg(null);
              setCreatingFull(true);
              try {
                await onCreateFullVideoCaptions(project.id, {
                  captionPresetId: style.presetId || 'loki-emerald-gold',
                  autoRender: true,
                });
              } catch (err) {
                setErrorMsg(err instanceof Error ? err.message : 'Failed to start full-video captioning.');
              } finally {
                setCreatingFull(false);
              }
            }}
            className="studio-btn-primary inline-flex items-center gap-2 h-11 px-6 rounded-xl text-sm font-semibold text-white disabled:opacity-50"
          >
            {creatingFull ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Sparkles className="w-4 h-4 text-[#FEF3C7]" />
            )}
            {creatingFull ? 'Generating High-End Captions...' : 'Caption Full Original Video (Same Quality)'}
          </button>
          <button
            onClick={() => onNavigate('upload')}
            className="inline-flex items-center gap-2 h-11 px-4 rounded-xl bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-xs font-medium text-zinc-200"
          >
            <UploadCloud className="w-4 h-4 text-[#F5C451]" /> Upload Different Video
          </button>
        </div>
      </div>
    );
  }

  const maxMediaDur = Math.max(2, project.metadata?.duration ?? Math.max(sourceClip.endTime, 60));
  const safeTrimStart = Math.max(0, Math.min(maxMediaDur - 2, trimStartSec));
  const safeTrimEnd = Math.max(safeTrimStart + 2, Math.min(maxMediaDur, trimEndSec));
  const previewClip: ClipRecord = {
    ...sourceClip,
    startTime: Number(safeTrimStart.toFixed(2)),
    endTime: Number(safeTrimEnd.toFixed(2)),
    duration: Number((safeTrimEnd - safeTrimStart).toFixed(2)),
    captionStyle: style,
    customSegments: editedSegments ?? sourceClip.customSegments,
    ...(framingOverride
      ? {
          preserveOriginalVideo: framingOverride.preserveOriginalVideo,
          framing: {
            ...sourceClip.framing,
            aspectRatio: framingOverride.aspectRatio,
          },
          motionGraphics: {
            ...sourceClip.motionGraphics,
            backgroundBlur: framingOverride.backgroundBlur,
          },
        }
      : {}),
  };

  const isFullOriginal = Boolean(
    previewClip.framing.aspectRatio === 'original' &&
      (previewClip.isFullVideoCaption || previewClip.preserveOriginalVideo)
  );
  const isLandscapePreview =
    isFullOriginal &&
    Boolean(project.metadata && project.metadata.width >= project.metadata.height);

  const isRenderingNow = Boolean(
    renderingMp4 ||
      (latestJob && (latestJob.status === 'queued' || latestJob.status === 'rendering')) ||
      sourceClip.renderStatus === 'queued' ||
      sourceClip.renderStatus === 'rendering' ||
      sourceClip.renderStatus === 'validating' ||
      sourceClip.renderStatus === 'saving'
  );

  const isMp4Ready = Boolean(
    !isRenderingNow && (sourceClip.renderStatus === 'export_ready' || sourceClip.renderedVideoUrl)
  );

  const hasUnrenderedChanges = Boolean(
    hasLocalUnsavedEdits || sourceClip.editingStatus === 'edited' || !isMp4Ready
  );

  const handleSaveCurrent = async () => {
    setErrorMsg(null);
    setSaving(true);
    try {
      await onSaveClip(project.id, previewClip);
      setFramingOverride(null);
      setFeedback('High-end caption style, animation & sync settings saved.');
      setTimeout(() => setFeedback(null), 2400);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save caption style.');
    } finally {
      setSaving(false);
    }
  };

  const handleApplyAll = async () => {
    setErrorMsg(null);
    setApplyingAll(true);
    try {
      await onApplyToAll(project.id, sourceClip.id, style);
      setFeedback(`Applied style to all ${project.clips.length} items in this project.`);
      setTimeout(() => setFeedback(null), 2600);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to apply style.');
    } finally {
      setApplyingAll(false);
    }
  };

  const handleResyncWithVoiceover = async () => {
    setErrorMsg(null);
    setResyncingAudio(true);
    try {
      let count = 0;
      if (onResyncAudioCaptions) {
        count = await onResyncAudioCaptions(project.id, sourceClip.id);
      } else {
        const res = await api.resyncAudioCaptions(project.id, sourceClip.id);
        count = res.alignedSegments;
      }
      setEditedSegments(null);
      setFeedback(
        `Voiceover Audio Sync complete: snapped ${count} caption segments & word timestamps to exact speech waveform onsets.`
      );
      setTimeout(() => setFeedback(null), 3600);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Voiceover audio re-sync failed.');
    } finally {
      setResyncingAudio(false);
    }
  };

  const handleAnalyzeClipAudioAndGenerateCaptions = async () => {
    setErrorMsg(null);
    setAnalyzingClipAudio(true);
    try {
      let alignedSegments = 0;
      let wordCount = 0;
      if (onAnalyzeClipAudioCaptions) {
        const res = await onAnalyzeClipAudioCaptions(project.id, sourceClip.id, analysisLanguage);
        alignedSegments = res.alignedSegments;
        wordCount = res.wordCount;
      } else {
        const res = await api.analyzeClipAudioCaptions(project.id, sourceClip.id, analysisLanguage);
        alignedSegments = res.alignedSegments;
        wordCount = res.wordCount;
      }
      setEditedSegments(null);
      const langLabel =
        SUPPORTED_LANGUAGES.find((l) => l.code === analysisLanguage)?.label || analysisLanguage;
      setFeedback(
        `High-End Clip Audio Analysis (${langLabel}) complete: generated ${alignedSegments} voiceover-locked caption lines (${wordCount} words).`
      );
      setTimeout(() => setFeedback(null), 3800);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Clip audio caption analysis failed.');
    } finally {
      setAnalyzingClipAudio(false);
    }
  };

  const handleImportTranscriptOntoClip = async () => {
    if (!importTranscriptText.trim()) {
      setErrorMsg('Please upload a transcript file (.srt, .vtt, .txt) or paste your transcript text first.');
      return;
    }
    setErrorMsg(null);
    setImportingTranscript(true);
    try {
      let segmentsCount = 0;
      let wordCount = 0;
      if (onImportClipTranscript) {
        const res = await onImportClipTranscript(project.id, sourceClip.id, {
          content: importTranscriptText,
          filename: importTranscriptFilename || 'transcript.srt',
          syncWithAudio: true,
        });
        segmentsCount = res.segmentsCount;
        wordCount = res.wordCount;
      } else {
        const res = await api.importClipTranscript(project.id, sourceClip.id, {
          content: importTranscriptText,
          filename: importTranscriptFilename || 'transcript.srt',
          syncWithAudio: true,
        });
        segmentsCount = res.segmentsCount;
        wordCount = res.wordCount;
      }
      setEditedSegments(null);
      setShowImportTranscriptDrawer(false);
      setFeedback(
        `Imported transcript & synced ${segmentsCount} animated caption segments (${wordCount} words) to clip timeline!`
      );
      setTimeout(() => setFeedback(null), 4000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import transcript onto clip.');
    } finally {
      setImportingTranscript(false);
    }
  };

  const handleDownloadChromaGreenCaptions = async () => {
    setErrorMsg(null);
    setDownloadingChroma(true);
    try {
      await onSaveClip(project.id, previewClip);
      const res = await api.downloadClipChromaCaptionsMp4(project.id, sourceClip.id, sourceClip.title, {
        chromaColor,
        includeAudio: chromaIncludeAudio,
        resolution: isFullOriginal ? 'original' : '1080p',
      });
      setFeedback(
        `Downloaded Only-Captions MP4 (${res.filename}, ${formatBytes(res.fileSize)}) on ${chromaColor} Chroma Screen — import into CapCut, Premiere Pro, After Effects, or DaVinci Resolve!`
      );
      setTimeout(() => setFeedback(null), 4000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Only-Captions Chroma Green Screen MP4 export failed.');
    } finally {
      setDownloadingChroma(false);
    }
  };

  const handleDownloadSubtitleFile = async (
    format: 'srt' | 'vtt' | 'txt' | 'json' | 'ass',
    options?: { includeTimestamps?: boolean }
  ) => {
    setErrorMsg(null);
    setDownloadingSubtitleFormat(format);
    try {
      await onSaveClip(project.id, previewClip);
      const res = await api.downloadClipSubtitleFile(project.id, sourceClip.id, format, sourceClip.title, options);
      setFeedback(`Downloaded ${res.filename} (${formatBytes(res.fileSize)}) with voiceover-synced timestamps.`);
      setTimeout(() => setFeedback(null), 3500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to download .${format.toUpperCase()} subtitle file.`);
    } finally {
      setDownloadingSubtitleFormat(null);
    }
  };

  const handleSaveAndRenderSameQuality = async () => {
    setErrorMsg(null);
    setRenderingMp4(true);
    try {
      await onSaveClip(project.id, previewClip);
      setFramingOverride(null);
      await onExportClip(project.id, sourceClip.id, {
        resolution: isFullOriginal ? 'original' : '1080p',
        codec: 'h264',
        fps: isFullOriginal ? 'original' : 30,
        quality: isFullOriginal ? 'master' : 'excellent',
        embedCaptions: true,
        includeMusic: !isFullOriginal,
      });
      setFeedback(
        isFullOriginal
          ? 'Rendering full original video with voice-synced captions at original quality...'
          : 'Rendering clip with updated high-end captions...'
      );
      setTimeout(() => setFeedback(null), 3500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not start captioned MP4 render.');
    } finally {
      setRenderingMp4(false);
    }
  };

  const handleDownloadBurnedMp4 = async () => {
    setErrorMsg(null);
    setDownloadingMp4(true);
    setDownloadRenderProgress(null);
    try {
      // If the user has ANY unsaved or unrendered caption changes (or if an MP4 hasn't been rendered yet),
      // automatically save the latest caption state and render a fresh 1:1 MP4 before downloading!
      if (hasUnrenderedChanges || isRenderingNow) {
        setDownloadRenderProgress(5);
        await onSaveClip(project.id, previewClip);
        setFramingOverride(null);

        if (!isRenderingNow) {
          await onExportClip(project.id, sourceClip.id, {
            resolution: isFullOriginal ? 'original' : '1080p',
            codec: 'h264',
            fps: isFullOriginal ? 'original' : 30,
            quality: isFullOriginal ? 'master' : 'excellent',
            embedCaptions: true,
            includeMusic: !isFullOriginal,
          });
        }

        // Wait for the fresh render to finish while displaying live progress
        const startedAt = Date.now();
        while (Date.now() - startedAt < 240_000) {
          await new Promise((r) => setTimeout(r, 950));
          const [freshProj, exportsList] = await Promise.all([
            api.getProject(project.id),
            api.getExports(project.id),
          ]);
          const freshClip = freshProj.clips.find((c) => c.id === sourceClip.id);
          const job = exportsList.find((j) => j.clipId === sourceClip.id);
          if (job && typeof job.progress === 'number') {
            setDownloadRenderProgress(Math.max(8, Math.min(99, job.progress)));
          }
          if (freshClip?.renderStatus === 'failed' || job?.status === 'failed') {
            throw new Error(
              freshClip?.renderError || job?.error || 'Failed to render updated captions into MP4.'
            );
          }
          if (
            freshClip &&
            freshClip.renderStatus === 'export_ready' &&
            freshClip.editingStatus !== 'edited' &&
            freshClip.renderedVideoUrl &&
            (!job || job.status === 'completed')
          ) {
            break;
          }
        }
      }

      setDownloadRenderProgress(100);
      const res = await api.downloadClipMp4(project.id, sourceClip.id);
      setFeedback(
        `Downloaded 1:1 Preview-Matched Captioned MP4 (${res.filename}, ${formatBytes(res.fileSize)}).`
      );
      setTimeout(() => setFeedback(null), 3500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'MP4 download failed.');
    } finally {
      setDownloadingMp4(false);
      setDownloadRenderProgress(null);
    }
  };

  const handleDownloadSoftSubMp4 = async () => {
    setErrorMsg(null);
    setDownloadingSoftSub(true);
    try {
      await onSaveClip(project.id, previewClip);
      await api.downloadClipSoftSubMp4(project.id, sourceClip.id, sourceClip.title);
      setFeedback('Downloaded original video with embedded selectable captions.');
      setTimeout(() => setFeedback(null), 3200);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Lossless soft-sub download failed.');
    } finally {
      setDownloadingSoftSub(false);
    }
  };

  const handleDownloadRawClip = async () => {
    setErrorMsg(null);
    setDownloadingRawClip(true);
    try {
      await onSaveClip(project.id, previewClip);
      const res = await api.downloadClipRawClip(project.id, sourceClip.id, sourceClip.title);
      setFeedback(`Downloaded Raw Trimmed Clip (${res.filename}, ${formatBytes(res.fileSize)}) without captions.`);
      setTimeout(() => setFeedback(null), 3200);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Raw trimmed clip download failed.');
    } finally {
      setDownloadingRawClip(false);
    }
  };

  const handleCreateFullVideoTrack = async () => {
    setErrorMsg(null);
    setCreatingFull(true);
    try {
      await onCreateFullVideoCaptions(project.id, {
        captionPresetId: style.presetId || 'loki-emerald-gold',
        autoRender: false,
      });
      setFeedback('Full original video caption track created — zero video changes applied.');
      setTimeout(() => setFeedback(null), 2800);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not create full-video caption track.');
    } finally {
      setCreatingFull(false);
    }
  };

  const showSection = (sec: Exclude<SettingsTab, 'all'>) => activeTab === 'all' || activeTab === sec;

  return (
    <div className="space-y-4">
      {/* Compact Studio Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-white">Caption Studio</h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            60fps voiceover-locked captions · Hinglish, Roman Urdu &amp; Urdu (اردو) support · 12 animations · Transcript-to-Chroma MP4 export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={analysisLanguage}
            onChange={(e) => setAnalysisLanguage(e.target.value)}
            title="Select caption language & script (Hinglish, Roman Urdu, Urdu Nastaliq, Hindi, English, Auto)"
            className="h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#10B981]/40 text-xs font-medium text-emerald-200 max-w-[205px] truncate"
          >
            {SUPPORTED_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code} className="bg-[#0C1510] text-white">
                {lang.label}
              </option>
            ))}
          </select>

          <button
            onClick={() => void handleAnalyzeClipAudioAndGenerateCaptions()}
            disabled={analyzingClipAudio}
            title="Re-transcribe ONLY this clip's audio window ([startTime, endTime]) without resetting sibling clips"
            className="studio-btn-primary inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-xs font-semibold text-white whitespace-nowrap"
          >
            {analyzingClipAudio ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FEF3C7]" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-[#FEF3C7]" />
            )}
            {analyzingClipAudio ? 'Re-Transcribing Clip...' : 'Re-Transcribe This Clip'}
          </button>

          <button
            onClick={() => setShowImportTranscriptDrawer((v) => !v)}
            title="Upload or paste a transcript file (.SRT, .VTT, .TXT, .ASS) to generate animated captions"
            className={`inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg border text-xs font-semibold whitespace-nowrap transition-colors ${
              showImportTranscriptDrawer
                ? 'bg-[#D4AF37]/20 border-[#F5C451]/60 text-[#FEF3C7]'
                : 'bg-[#0E1913] hover:bg-[#14241B] border-[#D4AF37]/30 text-[#F5C451]'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            Import Transcript (.SRT/.TXT)
          </button>

          <button
            onClick={() => void handleResyncWithVoiceover()}
            disabled={resyncingAudio}
            title="Analyze audio waveform pauses & snap caption words to exact voiceover onsets"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-[#059669]/22 hover:bg-[#059669]/35 border border-[#10B981]/45 text-xs font-semibold text-emerald-200 whitespace-nowrap transition-colors"
          >
            {resyncingAudio ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#F5C451]" />
            ) : (
              <AudioWaveform className="w-3.5 h-3.5 text-[#F5C451]" />
            )}
            {resyncingAudio ? 'Syncing Voiceover...' : 'Auto-Sync Voiceover'}
          </button>

          {!hasFullVideoTrack && (
            <button
              onClick={() => void handleCreateFullVideoTrack()}
              disabled={creatingFull}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#10B981]/35 text-xs font-semibold text-emerald-200 whitespace-nowrap"
            >
              {creatingFull ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Film className="w-3.5 h-3.5 text-[#F5C451]" />
              )}
              Caption Full Original Video
            </button>
          )}

          <select
            value={sourceClip.id}
            onChange={(e) => onSelectClip(e.target.value)}
            className="h-9 px-3 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white max-w-[230px] truncate"
          >
            {project.clips.map((c, idx) => (
              <option key={c.id} value={c.id} className="bg-[#0C1510]">
                {c.isFullVideoCaption ? `★ Full Original: ${project.name}` : `Clip ${idx + 1}: ${c.title}`}
              </option>
            ))}
          </select>

          <button
            onClick={() => void handleSaveCurrent()}
            disabled={saving}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/25 text-xs font-semibold text-white whitespace-nowrap"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5 text-[#F5C451]" />}
            Save
          </button>

          {project.clips.length > 1 && (
            <button
              onClick={() => void handleApplyAll()}
              disabled={applyingAll}
              className="studio-btn-primary inline-flex items-center gap-1.5 h-9 px-4 rounded-lg text-xs font-semibold text-white whitespace-nowrap"
            >
              {applyingAll ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Layers className="w-3.5 h-3.5 text-[#FEF3C7]" />
              )}
              Apply to All
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Transcript Import & Standalone Animated Captions Drawer */}
      {showImportTranscriptDrawer && (
        <div className="p-4 sm:p-5 rounded-xl studio-panel border border-[#F5C451]/35 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <FileText className="w-4 h-4 text-[#F5C451]" />
                Transcript File → Animated Captions Generator (.SRT / .VTT / .TXT / .ASS)
              </h3>
              <p className="text-[11px] text-zinc-400">
                Upload a transcript file or paste Hinglish, Roman Urdu, Urdu (اردو), or English lines. Apply to this clip or generate a standalone Only-Captions Chroma Green Screen MP4.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="cursor-pointer inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/35 text-xs font-semibold text-[#F5C451]">
                <UploadCloud className="w-3.5 h-3.5" />
                {importTranscriptFilename ? importTranscriptFilename : 'Upload .SRT / .VTT / .TXT'}
                <input
                  type="file"
                  accept=".srt,.vtt,.txt,.ass,.ssa,.json,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleTranscriptFileRead(f);
                  }}
                />
              </label>
              <button
                type="button"
                onClick={() => setShowImportTranscriptDrawer(false)}
                className="h-8 px-2.5 rounded-lg bg-zinc-900/80 hover:bg-zinc-800 text-xs text-zinc-400"
              >
                Close
              </button>
            </div>
          </div>

          <textarea
            rows={4}
            value={importTranscriptText}
            onChange={(e) => setImportTranscriptText(e.target.value)}
            placeholder="Paste .SRT / .VTT timestamps or plain text lines in Hinglish, Roman Urdu, Urdu (اردو), or English..."
            className="w-full rounded-lg bg-[#07110C] border border-[#10B981]/25 focus:border-[#F5C451]/60 p-3 text-xs text-zinc-100 font-mono leading-relaxed focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-zinc-400">
              Supports timestamped <code className="text-emerald-300">.srt / .vtt</code> or plain text (auto-timed &amp; snapped to voiceover waveform).
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={importingTranscript || !importTranscriptText.trim()}
                onClick={() => void handleImportTranscriptOntoClip()}
                className="studio-btn-primary inline-flex items-center gap-1.5 h-9 px-4 rounded-lg text-xs font-semibold text-white disabled:opacity-50"
              >
                {importingTranscript ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 text-[#FEF3C7]" />
                )}
                {importingTranscript ? 'Syncing Transcript...' : 'Apply Transcript to Current Clip'}
              </button>

              {onCreateTranscriptProject && (
                <button
                  type="button"
                  disabled={importingTranscript || !importTranscriptText.trim()}
                  onClick={async () => {
                    setErrorMsg(null);
                    setImportingTranscript(true);
                    try {
                      await onCreateTranscriptProject({
                        name: importTranscriptFilename
                          ? importTranscriptFilename.replace(/\.[^.]+$/, '')
                          : 'Transcript Animated Captions',
                        content: importTranscriptText,
                        filename: importTranscriptFilename || 'transcript.srt',
                        language: analysisLanguage,
                        captionPresetId: style.presetId || 'loki-emerald-gold',
                        animation: style.animation,
                        aspectRatio: '9:16',
                      });
                      setShowImportTranscriptDrawer(false);
                      setFeedback('Created standalone Transcript-to-Animated-Captions project ready for Chroma Green Screen MP4 export!');
                      setTimeout(() => setFeedback(null), 4000);
                    } catch (err) {
                      setErrorMsg(err instanceof Error ? err.message : 'Could not create standalone transcript project.');
                    } finally {
                      setImportingTranscript(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-[#00FF00]/15 hover:bg-[#00FF00]/25 border border-[#00FF00]/45 text-xs font-semibold text-[#4ADE80] disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  Create Standalone Captions-Only Project
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {feedback && (
        <div className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-xs text-emerald-300">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-red-500/12 border border-red-500/30 text-xs text-red-200">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
          {errorMsg}
        </div>
      )}

      {/* Split Studio Workspace:
          Left Column stays stationary/sticky in viewport so the video NEVER scrolls away.
          Right Column has its own independent scroll container (overscroll-contain) so scrolling settings leaves the video fixed in place! */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN: Stationary Pinned Video Preview + Same-Quality Export Dock */}
        <div className="lg:col-span-5 sticky top-16 lg:top-20 z-20 space-y-3.5 self-start">
          <div className="p-4 sm:p-5 rounded-xl studio-panel flex flex-col items-center shadow-2xl">
            <div className="w-full mb-2.5 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-[#071811] border border-[#10B981]/30 text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
                <ShieldCheck className="w-3.5 h-3.5 text-[#F5C451]" />
                {isFullOriginal ? 'Original Video Unchanged · Pinned Preview' : 'Pinned Live Preview (60fps Audio Sync)'}
              </span>
              <span className="font-mono text-zinc-300 tabular-nums">
                {project.metadata
                  ? `${project.metadata.width}×${project.metadata.height} · ${project.metadata.fps} FPS`
                  : 'Live Canvas'}
              </span>
            </div>

            <div className="w-full">
              <ClipPreviewPlayer
                project={project}
                clip={previewClip}
                currentTime={seekTime}
                maxHeightClass="max-h-[430px]"
                chromaPreviewColor={chromaPreviewEnabled ? chromaColor : null}
                onQuickRenderH264Preview={handleSaveAndRenderSameQuality}
                enableLiveCaptionAdjust={true}
                onAspectRatioChange={(nextAspectRatio, fitMode) => {
                  setFramingOverride({
                    aspectRatio: nextAspectRatio,
                    backgroundBlur: fitMode === 'contain',
                    preserveOriginalVideo: nextAspectRatio === 'original',
                  });
                }}
                onCaptionPositionChange={(horizontalOffset, verticalOffset, position) => {
                  setStyle((prev) => ({
                    ...prev,
                    horizontalOffset,
                    verticalOffset,
                    position,
                  }));
                }}
                onSegmentsChange={(nextSegments) => {
                  setEditedSegments(nextSegments);
                }}
                onResyncAudio={handleResyncWithVoiceover}
              />
            </div>

            <div className="mt-3 w-full pt-2.5 border-t border-[#D4AF37]/12 flex items-center justify-between text-[11px] text-zinc-400">
              <span>
                Active Animation:{' '}
                <strong className="text-[#F5C451] uppercase">{style.animation.replace('_', ' ')}</strong>
              </span>
              <button
                type="button"
                onClick={() => setChromaPreviewEnabled((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-medium transition-colors ${
                  chromaPreviewEnabled
                    ? 'bg-[#00FF00]/20 text-[#4ADE80] border border-[#00FF00]/50'
                    : 'bg-[#0C1510] hover:bg-[#132219] text-zinc-300 border border-[#D4AF37]/20'
                }`}
              >
                <span
                  style={{ backgroundColor: chromaColor }}
                  className="w-2.5 h-2.5 rounded-full border border-white/40 inline-block"
                />
                {chromaPreviewEnabled ? 'Exit Green Screen Preview' : 'Preview on Green Screen'}
              </button>
            </div>
            {!isFullOriginal && (
              <div className="mt-3 w-full pt-2.5 border-t border-[#D4AF37]/12 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="text-zinc-400 font-medium">
                  Clip Trim Range ({formatTimecode(safeTrimStart)} – {formatTimecode(safeTrimEnd)})
                </span>
                <div className="flex items-center gap-1.5">
                  <label className="inline-flex items-center gap-1 text-zinc-400">
                    In
                    <input
                      type="number"
                      step="0.5"
                      min={0}
                      max={Math.max(0, safeTrimEnd - 2)}
                      value={safeTrimStart}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val)) {
                          setTrimStartSec(Math.max(0, Math.min(safeTrimEnd - 2, val)));
                        }
                      }}
                      className="w-16 h-7 px-1.5 rounded bg-[#0C1510] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1 text-zinc-400">
                    Out
                    <input
                      type="number"
                      step="0.5"
                      min={safeTrimStart + 2}
                      max={maxMediaDur}
                      value={safeTrimEnd}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val)) {
                          setTrimEndSec(Math.min(maxMediaDur, Math.max(safeTrimStart + 2, val)));
                        }
                      }}
                      className="w-16 h-7 px-1.5 rounded bg-[#0C1510] border border-[#D4AF37]/25 font-mono text-[11px] text-emerald-300 text-right tabular-nums"
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* Direct Same-Quality Download & Chroma Green Screen Captions Export Panel */}
          <div className="p-4 rounded-xl studio-panel space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-xs sm:text-sm font-semibold text-white">
                  Export &amp; Download Captioned Video (1:1 Preview Match)
                </h2>
                <p className="text-[11px] text-zinc-400">
                  {hasUnrenderedChanges
                    ? 'Caption or trim edits detected — clicking Download will render your latest preview state.'
                    : isStaticBrowserMode()
                      ? 'Browser Canvas + MediaRecorder export (honest .webm / .mp4 container).'
                      : isFullOriginal
                        ? 'Exact original resolution, FPS & audio — 1:1 preview-matched captions.'
                        : 'Burns your exact live preview captions, font & positions into a verified MP4.'}
                </p>
              </div>
            </div>

            {isRenderingNow && (
              <div className="p-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/25 space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 text-[#F5C451] font-medium truncate">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    {latestJob?.stageDetail || sourceClip.renderStageDetail || 'Rendering 1:1 captioned clip...'}
                  </span>
                  <span className="font-mono text-white tabular-nums">{latestJob?.progress ?? 12}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-[#132219] overflow-hidden">
                  <div
                    style={{ width: `${Math.max(6, latestJob?.progress ?? 12)}%` }}
                    className="h-full bg-gradient-to-r from-[#059669] via-[#10B981] to-[#D4AF37] transition-[width] duration-200"
                  />
                </div>
              </div>
            )}

            <div className="space-y-2">
              <button
                onClick={() => void handleDownloadBurnedMp4()}
                disabled={downloadingMp4}
                className="w-full studio-btn-gold h-9 px-3.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {downloadingMp4 ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                {downloadingMp4
                  ? downloadRenderProgress !== null && downloadRenderProgress < 100
                    ? `Rendering Exact 1:1 Preview Captions (${downloadRenderProgress}%)...`
                    : 'Downloading Captioned Clip...'
                  : (() => {
                      const extTag =
                        (sourceClip.renderedMimeType || '').toLowerCase().includes('webm') ||
                        (sourceClip.renderedVideoUrl || '').toLowerCase().includes('.webm')
                          ? 'WebM'
                          : 'MP4';
                      return hasUnrenderedChanges
                        ? `Render & Download 1:1 Captioned ${isStaticBrowserMode() ? 'Clip' : extTag}`
                        : `Download Captioned ${extTag} (${sourceClip.renderedResolution || 'Original'}${sourceClip.renderedFileSize ? ` · ${formatBytes(sourceClip.renderedFileSize)}` : ''})`;
                    })()}
              </button>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  onClick={() => void handleSaveAndRenderSameQuality()}
                  disabled={isRenderingNow || downloadingMp4}
                  className="studio-btn-primary h-9 px-3 rounded-lg text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                  {isRenderingNow ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-[#FEF3C7]" />
                  )}
                  {isRenderingNow
                    ? 'Rendering...'
                    : isMp4Ready
                      ? 'Save & Re-Render'
                      : 'Render Captioned'}
                </button>

                <button
                  type="button"
                  onClick={() => void handleDownloadRawClip()}
                  disabled={downloadingRawClip || isRenderingNow}
                  title="Download clean trimmed clip without burned captions"
                  className="h-9 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/30 text-xs font-medium text-[#FEF3C7] inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {downloadingRawClip ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Film className="w-3.5 h-3.5 text-[#F5C451]" />
                  )}
                  {downloadingRawClip ? 'Trimming...' : 'Raw Clip (No Captions)'}
                </button>

                <button
                  onClick={() => void handleDownloadSoftSubMp4()}
                  disabled={downloadingSoftSub}
                  className="h-9 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#10B981]/30 text-xs font-medium text-emerald-200 inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {downloadingSoftSub ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5 text-[#10B981]" />
                  )}
                  {downloadingSoftSub ? 'Packaging...' : 'Soft-Sub Clip'}
                </button>
              </div>
            </div>

            {/* Chroma Green Screen Animated Captions Export Box (For Premiere Pro / CapCut / After Effects / DaVinci Resolve) */}
            <div className="p-3 rounded-xl bg-[#07150E] border border-[#22C55E]/40 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span
                    style={{ backgroundColor: chromaColor }}
                    className="w-3 h-3 rounded-sm border border-white/40 shrink-0"
                  />
                  <span className="font-display text-xs font-semibold text-white">
                    Chroma Green Screen Animated Captions (.MP4)
                  </span>
                </div>
                <span className="px-1.5 py-0.5 rounded bg-[#22C55E]/20 text-[#4ADE80] font-mono text-[10px] font-bold">
                  CHROMA KEY
                </span>
              </div>

              <p className="text-[11px] text-zinc-300 leading-snug">
                Exports <strong className="text-white">only your animated captions</strong> (Waving, Bounce, Karaoke, Glow) on a Chroma Key background so you can remove the green screen in CapCut, Premiere Pro, After Effects, or DaVinci Resolve.
              </p>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['#00FF00', 'Chroma Green'],
                      ['#00B140', 'Broadcast Green'],
                      ['#0047AB', 'Chroma Blue'],
                      ['#000000', 'Black Matte'],
                    ] as const
                  ).map(([hex, label]) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setChromaColor(hex)}
                      title={label}
                      className={`inline-flex items-center gap-1 h-7 px-2 rounded-md text-[10px] font-medium border transition-all ${
                        chromaColor === hex
                          ? 'bg-[#13281C] border-[#F5C451] text-white'
                          : 'bg-[#0B140F] border-white/10 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <span
                        style={{ backgroundColor: hex }}
                        className="w-2.5 h-2.5 rounded-full border border-white/30"
                      />
                      {label.split(' ')[1]}
                    </button>
                  ))}
                </div>

                <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={chromaIncludeAudio}
                    onChange={(e) => setChromaIncludeAudio(e.target.checked)}
                    className="accent-[#22C55E]"
                  />
                  Sync Audio
                </label>
              </div>

              <button
                type="button"
                onClick={() => void handleDownloadChromaGreenCaptions()}
                disabled={downloadingChroma}
                className="w-full h-9 px-3.5 rounded-lg bg-gradient-to-r from-[#15803D] via-[#16A34A] to-[#059669] hover:brightness-110 border border-[#4ADE80]/50 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 shadow-md disabled:opacity-50 transition-all"
              >
                {downloadingChroma ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5 text-[#FEF3C7]" />
                )}
                {downloadingChroma
                  ? 'Rendering Only-Captions Chroma MP4...'
                  : `Download Only-Captions MP4 (${chromaColor === '#0047AB' ? 'Chroma Blue' : chromaColor === '#000000' ? 'Black Matte' : 'Chroma Green'})`}
              </button>
            </div>

            <div className="pt-2 border-t border-[#D4AF37]/12 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-zinc-400">Export Captions &amp; Transcripts:</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleDownloadSubtitleFile('srt')}
                  disabled={downloadingSubtitleFormat !== null}
                  title="Download SubRip Subtitle (.SRT)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/25 text-[11px] font-medium text-zinc-100 disabled:opacity-50"
                >
                  {downloadingSubtitleFormat === 'srt' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#F5C451]" />
                  ) : (
                    <FileText className="w-3 h-3 text-[#F5C451]" />
                  )}
                  .SRT
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadSubtitleFile('vtt')}
                  disabled={downloadingSubtitleFormat !== null}
                  title="Download WebVTT Subtitle (.VTT)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/18 text-[11px] text-zinc-200 disabled:opacity-50"
                >
                  {downloadingSubtitleFormat === 'vtt' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#F5C451]" />
                  ) : null}
                  .VTT
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadSubtitleFile('txt', { includeTimestamps: true })}
                  disabled={downloadingSubtitleFormat !== null}
                  title="Download Plain Text Transcript (.TXT)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#0C1510] hover:bg-[#132219] border border-[#10B981]/30 text-[11px] text-emerald-200 disabled:opacity-50"
                >
                  {downloadingSubtitleFormat === 'txt' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#10B981]" />
                  ) : null}
                  .TXT
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadSubtitleFile('json')}
                  disabled={downloadingSubtitleFormat !== null}
                  title="Download Structured Timestamp JSON (.JSON)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#0C1510] hover:bg-[#132219] border border-[#10B981]/30 text-[11px] text-emerald-200 disabled:opacity-50"
                >
                  {downloadingSubtitleFormat === 'json' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#10B981]" />
                  ) : null}
                  .JSON
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadSubtitleFile('ass')}
                  disabled={downloadingSubtitleFormat !== null}
                  title="Download Styled Advanced SubStation Alpha (.ASS)"
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/18 text-[11px] text-zinc-200 disabled:opacity-50"
                >
                  {downloadingSubtitleFormat === 'ass' ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#F5C451]" />
                  ) : null}
                  .ASS
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Independently Scrollable Caption Settings Panel (Scrolling here NEVER moves the video!) */}
        <div className="lg:col-span-7 lg:max-h-[calc(100vh-145px)] lg:overflow-y-auto lg:pr-2 overscroll-contain space-y-4 pb-8">
          {/* Sticky Section Filter Bar inside the Settings Panel */}
          <div className="sticky top-0 z-10 p-2 rounded-xl bg-[#07110C]/95 backdrop-blur-md border border-[#D4AF37]/25 flex flex-wrap items-center gap-1.5 shadow-lg">
            {(
              [
                ['all', 'All Settings'],
                ['sync', 'Voiceover Sync'],
                ['animation', 'Waving & Animations'],
                ['presets', `${CAPTION_PRESETS.length} Presets`],
                ['typography', 'Fonts & Colors'],
                ['layout', 'Pill Box & Position'],
                ['words', `Edit Words (${baseSegments.length})`],
              ] as const
            ).map(([tabKey, label]) => (
              <button
                key={tabKey}
                type="button"
                onClick={() => setActiveTab(tabKey)}
                className={`h-8 px-3 rounded-lg text-xs font-medium transition-colors ${
                  activeTab === tabKey
                    ? 'bg-[#059669] text-white border border-[#F5C451]/50 shadow-sm'
                    : 'bg-[#0C1510] hover:bg-[#132219] text-zinc-300 border border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* SECTION 1: Voiceover Audio Synchronization & Timing Lock */}
          {showSection('sync') && (
            <div className="p-5 rounded-xl studio-panel space-y-4 border border-[#10B981]/30">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <AudioWaveform className="w-4 h-4 text-[#10B981]" />
                  <div>
                    <h2 className="font-display text-sm font-semibold text-white">
                      Voiceover Audio Sync &amp; Millisecond Alignment
                    </h2>
                    <p className="text-[11px] text-zinc-400">
                      Lock captions to the exact spoken syllables &amp; breath pauses of your voiceover.
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleResyncWithVoiceover()}
                  disabled={resyncingAudio}
                  className="studio-btn-primary inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg text-xs font-semibold text-white"
                >
                  {resyncingAudio ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <AudioWaveform className="w-3.5 h-3.5 text-[#FEF3C7]" />
                  )}
                  {resyncingAudio ? 'Analyzing Audio Waveform...' : 'Auto-Snap to Voiceover Waveform'}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                <div className="p-3.5 rounded-lg bg-[#0A130E] border border-[#D4AF37]/15 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-zinc-300 font-medium">Global Caption Sync Offset</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={-2000}
                        max={2000}
                        step={10}
                        value={style.timingOffsetMs}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 0 : Math.max(-2000, Math.min(2000, raw));
                          setStyle((s) => ({ ...s, timingOffsetMs: clamped }));
                        }}
                        aria-label="Global caption sync offset in milliseconds"
                        className="w-18 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/30 font-mono text-xs text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">ms</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={-2000}
                    max={2000}
                    step={10}
                    value={style.timingOffsetMs}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, timingOffsetMs: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                    {[-250, -100, -25, 0, 25, 100, 250].map((delta) => (
                      <button
                        key={delta}
                        type="button"
                        onClick={() =>
                          setStyle((s) => ({
                            ...s,
                            timingOffsetMs:
                              delta === 0
                                ? 0
                                : Math.max(-2000, Math.min(2000, (s.timingOffsetMs || 0) + delta)),
                          }))
                        }
                        className={`px-2 py-1 rounded text-[11px] font-mono transition-colors ${
                          delta === 0
                            ? 'bg-[#132219] text-[#F5C451] border border-[#D4AF37]/30'
                            : 'bg-[#0E1913] hover:bg-[#16271E] text-zinc-300 border border-white/5'
                        }`}
                      >
                        {delta === 0 ? 'Reset 0ms' : delta > 0 ? `+${delta}ms` : `${delta}ms`}
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-zinc-400">
                    Use <strong className="text-zinc-200">negative (-)</strong> if captions appear late, or{' '}
                    <strong className="text-zinc-200">positive (+)</strong> if captions appear too early.
                  </p>
                </div>

                <div className="p-3.5 rounded-lg bg-[#0A130E] border border-[#D4AF37]/15 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-zinc-300 font-medium">Vocal Onset Lead-In (Word Lock)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={-150}
                        max={150}
                        step={5}
                        value={style.wordLeadInMs ?? 35}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 35 : Math.max(-150, Math.min(150, raw));
                          setStyle((s) => ({ ...s, wordLeadInMs: clamped }));
                        }}
                        aria-label="Vocal onset lead-in in milliseconds"
                        className="w-16 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/30 font-mono text-xs text-emerald-300 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">ms</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={-150}
                    max={150}
                    step={5}
                    value={style.wordLeadInMs ?? 35}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, wordLeadInMs: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                  <div className="flex items-center justify-between text-[11px] text-zinc-400 pt-1">
                    <span>0ms (Strict)</span>
                    <button
                      type="button"
                      onClick={() => setStyle((s) => ({ ...s, wordLeadInMs: 35 }))}
                      className="text-[#F5C451] hover:underline flex items-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" /> Default +35ms Studio Lock
                    </button>
                    <span>+150ms (Snappy)</span>
                  </div>
                  <p className="text-[11px] text-zinc-400">
                    Triggers active word highlight slightly ahead of vocal plosives so human ears perceive zero lag.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 2: Waving & Studio Caption Animations */}
          {showSection('animation') && (
            <div className="p-5 rounded-xl studio-panel space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Waves className="w-4 h-4 text-[#F5C451]" />
                  <div>
                    <h2 className="font-display text-sm font-semibold text-white">
                      Caption Motion &amp; Waving Animations (12 Styles)
                    </h2>
                    <p className="text-[11px] text-zinc-400">
                      Click any animation to preview live on your video above — fully supported in MP4 burn-in.
                    </p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {ANIMATION_OPTIONS.map((anim) => {
                  const isSelected = style.animation === anim.id;
                  return (
                    <button
                      key={anim.id}
                      type="button"
                      onClick={() => setStyle((s) => ({ ...s, animation: anim.id }))}
                      className={`p-3 rounded-lg border text-left transition-all ${
                        isSelected
                          ? 'bg-[#059669]/22 border-[#F5C451] shadow-[0_0_18px_-6px_rgba(16,185,129,0.5)]'
                          : 'bg-[#0C1510] border-[#D4AF37]/15 hover:border-[#D4AF37]/40'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 mb-1">
                        <span className="text-xs font-semibold text-white">{anim.label}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                            isSelected
                              ? 'bg-[#F5C451] text-[#050A07]'
                              : 'bg-[#132219] text-emerald-300'
                          }`}
                        >
                          {anim.badge}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-400 line-clamp-2 leading-snug">
                        {anim.desc}
                      </p>
                    </button>
                  );
                })}
              </div>

              {/* Animation Dynamics Sliders (Wave Height, Speed, Active Word Scale, Glow Intensity) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-[#D4AF37]/12">
                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-300 mb-1">
                    <span>Wave / Bounce Amplitude (Motion Height)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={32}
                        step={1}
                        value={style.waveAmplitude ?? 7}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 7 : Math.max(0, Math.min(32, raw));
                          setStyle((s) => ({ ...s, waveAmplitude: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={2}
                    max={18}
                    step={1}
                    value={style.waveAmplitude ?? 7}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, waveAmplitude: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-300 mb-1">
                    <span>Animation Speed (Wave &amp; Pop Tempo)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0.2}
                        max={3.0}
                        step={0.05}
                        value={Number((style.animationSpeed ?? 1.0).toFixed(2))}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 1.0 : Math.max(0.2, Math.min(3.0, raw));
                          setStyle((s) => ({ ...s, animationSpeed: clamped }));
                        }}
                        className="w-16 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">×</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={2.0}
                    step={0.05}
                    value={style.animationSpeed ?? 1.0}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, animationSpeed: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-300 mb-1">
                    <span>Active Spoken Word Pop Scale</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={80}
                        max={160}
                        step={1}
                        value={Math.round((style.activeWordScale ?? 1.1) * 100)}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 110 : Math.max(80, Math.min(160, raw));
                          setStyle((s) => ({ ...s, activeWordScale: Number((clamped / 100).toFixed(2)) }));
                        }}
                        className="w-16 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={1.0}
                    max={1.35}
                    step={0.02}
                    value={style.activeWordScale ?? 1.1}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, activeWordScale: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-300 mb-1">
                    <span>Neon / Radiant Glow Halo Intensity</span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={28}
                        step={1}
                        value={style.glowIntensity ?? 14}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(28, raw));
                          setStyle((s) => ({ ...s, glowIntensity: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={28}
                    step={1}
                    value={style.glowIntensity ?? 14}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, glowIntensity: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div className="sm:col-span-2">
                  <div className="flex justify-between items-center text-xs text-zinc-300 mb-1">
                    <span>Neon / Radiant Glow Halo Opacity (Manual % or Slider)</span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={Math.round((style.glowOpacity ?? 0.9) * 100)}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const pct = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(100, raw));
                          setStyle((s) => ({ ...s, glowOpacity: pct / 100 }));
                        }}
                        className="w-16 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round((style.glowOpacity ?? 0.9) * 100)}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, glowOpacity: Number(e.target.value) / 100 }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>
              </div>
            </div>
          )}

          {/* SECTION 3: 18 High-End Studio Caption Presets */}
          {showSection('presets') && (
            <div className="p-5 rounded-xl studio-panel">
              <h2 className="font-display text-sm font-semibold text-white mb-3">
                {CAPTION_PRESETS.length} High-End Studio Caption Presets
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {CAPTION_PRESETS.map((preset) => {
                  const active = style.presetId === preset.id;
                  const c = preset.config;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => setStyle({ ...preset.config })}
                      className={`p-3 rounded-lg border text-left transition-colors ${
                        active
                          ? 'bg-[#059669]/20 border-[#D4AF37]/70'
                          : 'bg-[#0C1510] border-[#D4AF37]/12 hover:border-[#D4AF37]/35'
                      }`}
                    >
                      <div
                        style={{
                          backgroundColor:
                            c.backgroundOpacity > 0.2 ? c.backgroundColor : '#09090D',
                        }}
                        className="h-11 rounded-md flex items-center justify-center px-2 mb-2 overflow-hidden"
                      >
                        <span
                          style={{
                            fontFamily: c.fontFamily,
                            fontWeight: c.fontWeight,
                            color: c.textColor,
                            textShadow: c.shadow ? '0 1px 4px rgba(0,0,0,0.9)' : 'none',
                          }}
                          className="text-xs tracking-tight truncate"
                        >
                          {c.uppercase ? 'MAKE IT ' : 'Make it '}
                          <span
                            style={{
                              color: c.highlightColor,
                              backgroundColor:
                                (c.activeWordBgOpacity ?? 0) > 0.2
                                  ? c.activeWordBgColor
                                  : undefined,
                              padding:
                                (c.activeWordBgOpacity ?? 0) > 0.2 ? '1px 5px' : undefined,
                              borderRadius:
                                (c.activeWordBgOpacity ?? 0) > 0.2 ? '4px' : undefined,
                              textShadow:
                                c.animation === 'glow' || c.animation === 'wave'
                                  ? `0 0 10px ${c.highlightColor}`
                                  : undefined,
                            }}
                          >
                            {c.uppercase ? 'POP' : 'pop'}
                          </span>
                        </span>
                      </div>
                      <div className="text-xs font-semibold text-white truncate">{preset.name}</div>
                      <div className="text-[11px] text-zinc-400 line-clamp-1 mt-0.5">
                        {preset.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* SECTION 4: Typography, Colors, Letter/Word Spacing & Shadows */}
          {showSection('typography') && (
            <div className="p-5 rounded-xl studio-panel space-y-5">
              <div className="flex items-center gap-2">
                <TypeIcon className="w-4 h-4 text-[#F5C451]" />
                <h2 className="font-display text-sm font-semibold text-white">
                  Typography, Updated Fonts, Per-Effect Opacity &amp; Shadow Studio
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">
                    Font Family ({CAPTION_FONTS.length} Cartoon, Display &amp; Creator Fonts)
                  </label>
                  <select
                    value={style.fontFamily}
                    onChange={(e) => setStyle((s) => ({ ...s, fontFamily: e.target.value }))}
                    style={{ fontFamily: getCanvasFontStack(style.fontFamily) }}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                  >
                    {CAPTION_FONT_GROUPS.map((grp) => (
                      <optgroup key={grp.id} label={grp.label} className="bg-[#09120D] text-[#F5C451]">
                        {grp.fonts.map((f) => (
                          <option
                            key={f}
                            value={f}
                            style={{ fontFamily: getCanvasFontStack(f) }}
                            className="bg-[#0C1510] text-white"
                          >
                            {f}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-zinc-400 mb-1">Font Weight</label>
                  <select
                    value={style.fontWeight}
                    onChange={(e) =>
                      setStyle((s) => ({
                        ...s,
                        fontWeight: Number(e.target.value) as CaptionStyleConfig['fontWeight'],
                      }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                  >
                    <option value={500} className="bg-[#0C1510]">Medium (500)</option>
                    <option value={600} className="bg-[#0C1510]">SemiBold (600)</option>
                    <option value={700} className="bg-[#0C1510]">Bold (700)</option>
                    <option value={800} className="bg-[#0C1510]">ExtraBold (800)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-zinc-400 mb-1">Text Case Transform</label>
                  <select
                    value={style.textTransform || (style.uppercase ? 'uppercase' : 'none')}
                    onChange={(e) => {
                      const mode = e.target.value as NonNullable<CaptionStyleConfig['textTransform']>;
                      setStyle((s) => ({
                        ...s,
                        textTransform: mode,
                        uppercase: mode === 'uppercase',
                      }));
                    }}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                  >
                    <option value="none" className="bg-[#0C1510]">Natural Sentence Case</option>
                    <option value="uppercase" className="bg-[#0C1510]">ALL CAPS (UPPERCASE)</option>
                    <option value="capitalize" className="bg-[#0C1510]">Title Case Words</option>
                    <option value="lowercase" className="bg-[#0C1510]">all lowercase</option>
                  </select>
                </div>
              </div>

              {/* Quick-Pick Updated Creator & Cartoon Fonts Bar */}
              <div className="p-3 rounded-lg bg-[#0A130E] border border-[#D4AF37]/15 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-zinc-200">
                    Quick-Pick Cartoon, Kinetic &amp; Multi-Script Fonts
                  </span>
                  <span className="text-[10px] text-[#F5C451] font-mono">
                    Active: {style.fontFamily}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setFontCategoryTab('all')}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                      fontCategoryTab === 'all'
                        ? 'bg-[#059669] text-white'
                        : 'bg-[#0C1510] text-zinc-400 hover:text-white'
                    }`}
                  >
                    All ({CAPTION_FONTS.length})
                  </button>
                  {CAPTION_FONT_GROUPS.map((grp) => (
                    <button
                      key={grp.id}
                      type="button"
                      onClick={() => setFontCategoryTab(grp.id)}
                      className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                        fontCategoryTab === grp.id
                          ? 'bg-[#059669] text-white'
                          : 'bg-[#0C1510] text-zinc-400 hover:text-white'
                      }`}
                    >
                      {grp.label} ({grp.fonts.length})
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(fontCategoryTab === 'all'
                    ? CAPTION_FONTS
                    : CAPTION_FONT_GROUPS.find((g) => g.id === fontCategoryTab)?.fonts || CAPTION_FONTS
                  ).map((fontName) => {
                    const isSelected = style.fontFamily === fontName;
                    return (
                      <button
                        key={fontName}
                        type="button"
                        onClick={() => setStyle((s) => ({ ...s, fontFamily: fontName }))}
                        style={{ fontFamily: getCanvasFontStack(fontName) }}
                        className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
                          isSelected
                            ? 'bg-[#059669]/25 border-[#D4AF37]/75 text-white font-semibold'
                            : 'bg-[#0C1510] border-[#D4AF37]/15 text-zinc-300 hover:border-[#D4AF37]/40 hover:text-white'
                        }`}
                      >
                        {fontName}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Color Pickers */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                {(
                  [
                    ['textColor', 'Text Color'],
                    ['highlightColor', 'Active Word'],
                    ['backgroundColor', 'Backdrop Box'],
                    ['strokeColor', 'Outline Stroke'],
                    ['shadowColor', 'Shadow Color'],
                  ] as const
                ).map(([key, label]) => {
                  const val = style[key] || '#000000';
                  return (
                    <label key={key} className="block text-xs text-zinc-400">
                      {label}
                      <div className="mt-1 flex items-center gap-2 h-9 px-2 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18">
                        <input
                          type="color"
                          value={val}
                          onChange={(e) => setStyle((s) => ({ ...s, [key]: e.target.value }))}
                          className="w-6 h-6 rounded bg-transparent border-0 cursor-pointer"
                        />
                        <span className="font-mono text-[11px] text-zinc-200 uppercase truncate">
                          {val}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>

              {/* Per-Effect Opacity Studio (Manual Type-In % + Slider) */}
              <div className="p-3.5 rounded-lg bg-[#0A130E] border border-[#D4AF37]/20 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-semibold text-white">
                      Per-Effect Opacity Controls (Manual Type-In % + Slider)
                    </span>
                    <p className="text-[11px] text-zinc-400">
                      Type an exact percentage (0–100%) or drag the slider to fine-tune each caption effect&apos;s transparency.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setStyle((s) => ({
                        ...s,
                        textOpacity: 1,
                        highlightOpacity: 1,
                        strokeOpacity: 1,
                        shadowOpacity: 0.85,
                        glowOpacity: 0.9,
                      }))
                    }
                    className="px-2.5 py-1 rounded-md bg-[#0C1510] border border-[#D4AF37]/25 hover:border-[#D4AF37]/50 text-[11px] text-zinc-300"
                  >
                    Reset Effect Opacities
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {(
                    [
                      {
                        key: 'textOpacity',
                        label: 'Base Caption Text Opacity',
                        fallback: 1,
                      },
                      {
                        key: 'highlightOpacity',
                        label: 'Active Spoken Word Highlight Opacity',
                        fallback: 1,
                      },
                      {
                        key: 'strokeOpacity',
                        label: 'Outline Stroke Opacity',
                        fallback: 1,
                      },
                      {
                        key: 'shadowOpacity',
                        label: 'Drop Shadow Opacity',
                        fallback: 0.85,
                      },
                      {
                        key: 'glowOpacity',
                        label: 'Neon / Radiant Glow Halo Opacity',
                        fallback: 0.9,
                      },
                      {
                        key: 'activeWordBgOpacity',
                        label: 'Active Spoken Word Pill Box Opacity',
                        fallback: 0,
                      },
                      {
                        key: 'backgroundOpacity',
                        label: 'Caption Backdrop Box Opacity',
                        fallback: 0,
                      },
                    ] as const
                  ).map(({ key, label, fallback }) => {
                    const currentOpacity =
                      typeof style[key] === 'number' ? (style[key] as number) : fallback;
                    const pctValue = Math.round(currentOpacity * 100);
                    return (
                      <div
                        key={key}
                        className="p-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/14"
                      >
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="text-xs text-zinc-200 font-medium">{label}</span>
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              max={100}
                              step={1}
                              value={pctValue}
                              onChange={(e) => {
                                const raw = Number(e.target.value);
                                const clamped = Number.isNaN(raw)
                                  ? 0
                                  : Math.max(0, Math.min(100, raw));
                                setStyle((s) => ({
                                  ...s,
                                  [key]: clamped / 100,
                                  ...(key === 'activeWordBgOpacity'
                                    ? { activeWordBgColor: s.activeWordBgColor || '#10B981' }
                                    : {}),
                                  ...(key === 'shadowOpacity' && clamped > 0
                                    ? { shadow: true }
                                    : {}),
                                }));
                              }}
                              aria-label={`${label} percentage`}
                              className="w-16 h-7 px-2 rounded bg-[#070E0A] border border-[#D4AF37]/30 font-mono text-xs text-[#F5C451] text-right focus:outline-none focus:border-[#10B981]"
                            />
                            <span className="font-mono text-xs text-zinc-400">%</span>
                          </div>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={1}
                          value={pctValue}
                          onChange={(e) => {
                            const clamped = Math.max(0, Math.min(100, Number(e.target.value)));
                            setStyle((s) => ({
                              ...s,
                              [key]: clamped / 100,
                              ...(key === 'activeWordBgOpacity'
                                ? { activeWordBgColor: s.activeWordBgColor || '#10B981' }
                                : {}),
                              ...(key === 'shadowOpacity' && clamped > 0 ? { shadow: true } : {}),
                            }));
                          }}
                          className="w-full accent-[#10B981]"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Typography & Stroke Sliders (with Manual Type-In Inputs) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Font Size</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={14}
                        max={96}
                        step={1}
                        value={style.fontSize}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 18 : Math.max(14, Math.min(96, raw));
                          setStyle((s) => ({ ...s, fontSize: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={18}
                    max={64}
                    value={style.fontSize}
                    onChange={(e) => setStyle((s) => ({ ...s, fontSize: Number(e.target.value) }))}
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Outline Stroke Width</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={12}
                        step={0.5}
                        value={style.strokeWidth}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(12, raw));
                          setStyle((s) => ({ ...s, strokeWidth: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={6}
                    step={0.5}
                    value={style.strokeWidth}
                    onChange={(e) => setStyle((s) => ({ ...s, strokeWidth: Number(e.target.value) }))}
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Letter Spacing (Tracking)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={-4}
                        max={16}
                        step={0.5}
                        value={style.letterSpacing ?? 0}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 0 : Math.max(-4, Math.min(16, raw));
                          setStyle((s) => ({ ...s, letterSpacing: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={8}
                    step={0.5}
                    value={style.letterSpacing ?? 0}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, letterSpacing: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Word Spacing Gap</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={32}
                        step={1}
                        value={style.wordSpacing ?? 4}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 4 : Math.max(0, Math.min(32, raw));
                          setStyle((s) => ({ ...s, wordSpacing: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={18}
                    step={1}
                    value={style.wordSpacing ?? 4}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, wordSpacing: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Line Spacing</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0.8}
                        max={2.4}
                        step={0.05}
                        value={Number(style.lineSpacing.toFixed(2))}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 1.15 : Math.max(0.8, Math.min(2.4, raw));
                          setStyle((s) => ({ ...s, lineSpacing: clamped }));
                        }}
                        className="w-16 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">×</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={1.7}
                    step={0.05}
                    value={style.lineSpacing}
                    onChange={(e) => setStyle((s) => ({ ...s, lineSpacing: Number(e.target.value) }))}
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Drop Shadow Blur Depth</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={36}
                        step={1}
                        value={style.shadowBlur ?? 10}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(36, raw));
                          setStyle((s) => ({
                            ...s,
                            shadowBlur: clamped,
                            shadow: clamped > 0,
                          }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={24}
                    step={1}
                    value={style.shadowBlur ?? 10}
                    onChange={(e) =>
                      setStyle((s) => ({
                        ...s,
                        shadowBlur: Number(e.target.value),
                        shadow: Number(e.target.value) > 0,
                      }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 pt-2 border-t border-[#D4AF37]/12 text-xs text-zinc-200">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={style.wordLevelHighlight}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, wordLevelHighlight: e.target.checked }))
                    }
                    className="accent-[#10B981]"
                  />
                  Word-Level Highlighting
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(style.italic)}
                    onChange={(e) => setStyle((s) => ({ ...s, italic: e.target.checked }))}
                    className="accent-[#10B981]"
                  />
                  Italic Style
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={style.shadow}
                    onChange={(e) => setStyle((s) => ({ ...s, shadow: e.target.checked }))}
                    className="accent-[#10B981]"
                  />
                  Drop Shadow
                </label>
              </div>
            </div>
          )}

          {/* SECTION 5: Active-Word Pill Box, Backdrop & Screen Position */}
          {showSection('layout') && (
            <div className="p-5 rounded-xl studio-panel space-y-5">
              <div className="flex items-center gap-2">
                <Layout className="w-4 h-4 text-[#F5C451]" />
                <h2 className="font-display text-sm font-semibold text-white">
                  Active-Word Pill Box, Backdrop &amp; Screen Placement
                </h2>
              </div>

              {/* Active Word Pill Highlight Box */}
              <div className="p-3.5 rounded-lg bg-[#0A130E] border border-[#D4AF37]/15 grid grid-cols-1 sm:grid-cols-3 gap-4 items-center">
                <div>
                  <span className="block text-xs font-semibold text-white">
                    Active Spoken Word Pill Box
                  </span>
                  <span className="text-[11px] text-zinc-400">
                    Draws a viral rounded pill behind the currently spoken word.
                  </span>
                </div>

                <label className="block text-xs text-zinc-400">
                  Pill Color
                  <div className="mt-1 flex items-center gap-2 h-9 px-2 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18">
                    <input
                      type="color"
                      value={style.activeWordBgColor || '#10B981'}
                      onChange={(e) =>
                        setStyle((s) => ({
                          ...s,
                          activeWordBgColor: e.target.value,
                          activeWordBgOpacity:
                            (s.activeWordBgOpacity ?? 0) < 0.1 ? 0.92 : s.activeWordBgOpacity,
                        }))
                      }
                      className="w-6 h-6 rounded bg-transparent border-0 cursor-pointer"
                    />
                    <span className="font-mono text-[11px] text-zinc-200 uppercase">
                      {style.activeWordBgColor || '#10B981'}
                    </span>
                  </div>
                </label>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Pill Opacity</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={Math.round((style.activeWordBgOpacity ?? 0) * 100)}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const pct = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(100, raw));
                          setStyle((s) => ({
                            ...s,
                            activeWordBgOpacity: pct / 100,
                            activeWordBgColor: s.activeWordBgColor || '#10B981',
                          }));
                        }}
                        className="w-15 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round((style.activeWordBgOpacity ?? 0) * 100)}
                    onChange={(e) =>
                      setStyle((s) => ({
                        ...s,
                        activeWordBgOpacity: Number(e.target.value) / 100,
                        activeWordBgColor: s.activeWordBgColor || '#10B981',
                      }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>
              </div>

              {/* Backdrop Box & Line Layout Sliders */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Caption Backdrop Opacity</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={Math.round(style.backgroundOpacity * 100)}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const pct = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(100, raw));
                          setStyle((s) => ({ ...s, backgroundOpacity: pct / 100 }));
                        }}
                        className="w-15 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(style.backgroundOpacity * 100)}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, backgroundOpacity: Number(e.target.value) / 100 }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Backdrop Corner Radius &amp; Padding</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        max={36}
                        step={1}
                        value={style.backgroundRadius ?? 10}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 10 : Math.max(0, Math.min(36, raw));
                          setStyle((s) => ({
                            ...s,
                            backgroundRadius: clamped,
                            backgroundPadding: Math.max(6, Math.round(clamped * 0.8 + 4)),
                          }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">px</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={24}
                    step={1}
                    value={style.backgroundRadius ?? 10}
                    onChange={(e) =>
                      setStyle((s) => ({
                        ...s,
                        backgroundRadius: Number(e.target.value),
                        backgroundPadding: Math.max(6, Math.round(Number(e.target.value) * 0.8 + 4)),
                      }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Vertical Screen Position (Top → Bottom)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={4}
                        max={96}
                        step={1}
                        value={style.verticalOffset}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const v = Number.isNaN(raw) ? 80 : Math.max(4, Math.min(96, raw));
                          const pos: CaptionPosition = v < 35 ? 'top' : v < 65 ? 'middle' : 'bottom';
                          setStyle((s) => ({ ...s, verticalOffset: v, position: pos }));
                        }}
                        className="w-15 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={92}
                    step={1}
                    value={style.verticalOffset}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      const pos: CaptionPosition = v < 35 ? 'top' : v < 65 ? 'middle' : 'bottom';
                      setStyle((s) => ({ ...s, verticalOffset: v, position: pos }));
                    }}
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Horizontal Screen Position (Left → Right)</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={10}
                        max={90}
                        step={1}
                        value={style.horizontalOffset ?? 50}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 50 : Math.max(10, Math.min(90, raw));
                          setStyle((s) => ({ ...s, horizontalOffset: clamped }));
                        }}
                        className="w-15 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">%</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={15}
                    max={85}
                    step={1}
                    value={style.horizontalOffset ?? 50}
                    onChange={(e) =>
                      setStyle((s) => ({ ...s, horizontalOffset: Number(e.target.value) }))
                    }
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center text-xs text-zinc-400 mb-1">
                    <span>Words Per Line</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={1}
                        max={12}
                        step={1}
                        value={style.wordsPerLine}
                        onChange={(e) => {
                          const raw = Number(e.target.value);
                          const clamped = Number.isNaN(raw) ? 4 : Math.max(1, Math.min(12, Math.round(raw)));
                          setStyle((s) => ({ ...s, wordsPerLine: clamped }));
                        }}
                        className="w-14 h-6 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-zinc-200 text-right tabular-nums"
                      />
                      <span className="font-mono text-[11px] text-zinc-400">words</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={9}
                    value={style.wordsPerLine}
                    onChange={(e) => setStyle((s) => ({ ...s, wordsPerLine: Number(e.target.value) }))}
                    className="w-full accent-[#10B981]"
                  />
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Zone Preset</label>
                    <select
                      value={style.position}
                      onChange={(e) => {
                        const pos = e.target.value as CaptionPosition;
                        setStyle((s) => ({
                          ...s,
                          position: pos,
                          verticalOffset: pos === 'top' ? 18 : pos === 'middle' ? 50 : 82,
                        }));
                      }}
                      className="w-full h-9 px-2 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                    >
                      <option value="top" className="bg-[#0C1510]">Top</option>
                      <option value="middle" className="bg-[#0C1510]">Middle</option>
                      <option value="bottom" className="bg-[#0C1510]">Bottom</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Alignment</label>
                    <select
                      value={style.alignment}
                      onChange={(e) =>
                        setStyle((s) => ({ ...s, alignment: e.target.value as CaptionAlignment }))
                      }
                      className="w-full h-9 px-2 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                    >
                      <option value="left" className="bg-[#0C1510]">Left</option>
                      <option value="center" className="bg-[#0C1510]">Center</option>
                      <option value="right" className="bg-[#0C1510]">Right</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Max Lines</label>
                    <select
                      value={style.maxLines}
                      onChange={(e) =>
                        setStyle((s) => ({ ...s, maxLines: Number(e.target.value) as 1 | 2 | 3 }))
                      }
                      className="w-full h-9 px-2 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white"
                    >
                      <option value={1} className="bg-[#0C1510]">1 Line</option>
                      <option value={2} className="bg-[#0C1510]">2 Lines</option>
                      <option value={3} className="bg-[#0C1510]">3 Lines</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 6: Interactive Caption Words, Manual Line/Word Authoring & Per-Segment Timestamp Sync Editor */}
          {showSection('words') && (
            <div className="p-5 rounded-xl studio-panel space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Edit3 className="w-4 h-4 text-[#F5C451]" />
                  <div>
                    <h2 className="font-display text-sm font-semibold text-white">
                      Edit Caption Lines, Words &amp; Exact Timestamps ({baseSegments.length} segments)
                    </h2>
                    <p className="text-[11px] text-zinc-400">
                      Type exact start/end seconds, add new lines or words at any timestamp, or auto-format into 3–5 word phrases.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (baseSegments.length === 0) return;
                      const clipStart = sourceClip.startTime;
                      const clipEnd = sourceClip.endTime;
                      const clipDur = Math.max(0.5, clipEnd - clipStart);
                      const sorted = [...baseSegments].sort((a, b) => a.start - b.start);
                      const weights = sorted.map((s) => {
                        const clean = (s.text || '').trim();
                        const wCount = clean.split(/\s+/).filter(Boolean).length;
                        return Math.max(0.8, wCount * 0.9 + clean.length * 0.12);
                      });
                      const totalWeight = weights.reduce((a, b) => a + b, 0);
                      let cursor = clipStart;
                      const calibrated = sorted.map((seg, i) => {
                        const slot = (weights[i] / totalWeight) * clipDur;
                        const sStart = Number(cursor.toFixed(3));
                        const sEnd = Number(
                          (i === sorted.length - 1 ? clipEnd : Math.min(clipEnd, cursor + slot)).toFixed(3)
                        );
                        cursor += slot;
                        return rebuildWordTimings(
                          {
                            ...seg,
                            start: sStart,
                            end: Math.max(sStart + 0.22, sEnd),
                          },
                          seg.text
                        );
                      });
                      setEditedSegments(calibrated);
                      setFeedback(
                        `Auto-fixed stretched/compressed timestamps across full ${clipDur.toFixed(1)}s clip duration.`
                      );
                      setTimeout(() => setFeedback(null), 3200);
                    }}
                    disabled={baseSegments.length === 0}
                    title="Elastically redistribute compressed or stretched caption timestamps across the full clip duration"
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/35 text-xs font-semibold text-[#FEF3C7] disabled:opacity-40"
                  >
                    <AudioWaveform className="w-3.5 h-3.5 text-[#10B981]" />
                    Auto-Fix Stretched / Compressed Timestamps
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const formatted = smartFormatAndSplitClientSegments(baseSegments, 5);
                      setEditedSegments(formatted);
                      setFeedback(
                        `Smart Formatted & Split into ${formatted.length} punchy 3–5 word phrases with auto-capitalization & punctuation.`
                      );
                      setTimeout(() => setFeedback(null), 3200);
                    }}
                    disabled={baseSegments.length === 0}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#059669]/22 hover:bg-[#059669]/35 border border-[#10B981]/45 text-xs font-semibold text-emerald-200 disabled:opacity-40"
                  >
                    <Wand2 className="w-3.5 h-3.5 text-[#F5C451]" />
                    Smart Format &amp; Split (3–5 Words)
                  </button>
                </div>
              </div>

              {/* Manual "+ Add Caption Line at Custom Timestamp" Bar */}
              <div className="p-3.5 rounded-xl bg-[#0A140F] border border-[#10B981]/35 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                    <Plus className="w-3.5 h-3.5 text-[#F5C451]" />
                    Add New Caption Line Manually (Relative to Clip Start 0.00s)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const playheadRel =
                        typeof seekTime === 'number' && Number.isFinite(seekTime)
                          ? Number(seekTime.toFixed(2))
                          : baseSegments.length > 0
                            ? Number(
                                Math.max(0, baseSegments[baseSegments.length - 1].end - sourceClip.startTime).toFixed(2)
                              )
                            : 0;
                      setNewSegStartSec(playheadRel);
                      setNewSegEndSec(Number((playheadRel + 2.0).toFixed(2)));
                    }}
                    className="text-[11px] text-[#F5C451] hover:underline font-mono"
                  >
                    Use Last / Playhead Timestamp
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-end">
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-1">Start (sec)</label>
                    <input
                      type="number"
                      step={0.05}
                      min={0}
                      max={Math.max(1, sourceClip.duration)}
                      value={newSegStartSec}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        setNewSegStartSec(Number.isNaN(raw) ? 0 : Math.max(0, raw));
                      }}
                      className="w-full h-8 px-2 rounded-lg bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-xs text-[#F5C451] tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-1">End (sec)</label>
                    <input
                      type="number"
                      step={0.05}
                      min={0.1}
                      max={Math.max(1, sourceClip.duration + 30)}
                      value={newSegEndSec}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        setNewSegEndSec(Number.isNaN(raw) ? newSegStartSec + 2 : Math.max(0.1, raw));
                      }}
                      className="w-full h-8 px-2 rounded-lg bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-xs text-[#F5C451] tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-1">Speaker</label>
                    <input
                      type="text"
                      value={newSegSpeaker}
                      onChange={(e) => setNewSegSpeaker(e.target.value)}
                      placeholder="Speaker 1"
                      className="w-full h-8 px-2 rounded-lg bg-[#070E0A] border border-[#D4AF37]/20 text-xs text-white"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-[10px] text-zinc-400 mb-1">
                      Caption Words (Hinglish / Roman Urdu / اردو / English)
                    </label>
                    <input
                      type="text"
                      dir={isRtlText(newSegText) ? 'rtl' : 'ltr'}
                      value={newSegText}
                      onChange={(e) => setNewSegText(e.target.value)}
                      placeholder="Type new caption phrase (3–5 words)..."
                      className="w-full h-8 px-2.5 rounded-lg bg-[#070E0A] border border-[#D4AF37]/25 text-xs text-white focus:outline-none focus:border-[#10B981]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const clean = newSegText.trim();
                      if (!clean) {
                        setErrorMsg('Please enter caption text before adding a new caption line.');
                        return;
                      }
                      setErrorMsg(null);
                      const absStart = Number((sourceClip.startTime + Math.max(0, newSegStartSec)).toFixed(3));
                      const absEnd = Number(
                        (
                          sourceClip.startTime +
                          Math.max(newSegStartSec + 0.25, newSegEndSec)
                        ).toFixed(3)
                      );
                      const segId = `manual_seg_${Date.now()}`;
                      const createdSeg = rebuildWordTimings(
                        {
                          id: segId,
                          chunkIndex: 0,
                          start: absStart,
                          end: absEnd,
                          speaker: newSegSpeaker.trim() || 'Speaker 1',
                          text: clean,
                          words: [],
                        },
                        clean
                      );
                      setEditedSegments((prev) => {
                        const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                        return [...list, createdSeg].sort((a, b) => a.start - b.start);
                      });
                      setNewSegText('');
                      const nextStart = Number(Math.max(0, absEnd - sourceClip.startTime).toFixed(2));
                      setNewSegStartSec(nextStart);
                      setNewSegEndSec(Number((nextStart + 2.0).toFixed(2)));
                      setSeekTime(Number(Math.max(0, absStart - sourceClip.startTime).toFixed(2)));
                    }}
                    className="studio-btn-primary h-8 px-3 rounded-lg text-xs font-semibold text-white inline-flex items-center justify-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Line
                  </button>
                </div>
              </div>

              <div className="space-y-2.5 max-h-[460px] overflow-y-auto pr-1 overscroll-contain">
                {baseSegments.length === 0 ? (
                  <p className="text-xs text-zinc-500 py-4 text-center">
                    No transcript segments found yet. Use &ldquo;Add New Caption Line Manually&rdquo; above or click &ldquo;Analyze Clip Audio&rdquo;.
                  </p>
                ) : (
                  baseSegments.map((seg, idx) => {
                    const relSegStart = Number(Math.max(0, seg.start - sourceClip.startTime).toFixed(2));
                    const relSegEnd = Number(Math.max(relSegStart + 0.2, seg.end - sourceClip.startTime).toFixed(2));
                    const isWordsOpen = Boolean(expandedWordSegIds[seg.id]);
                    const wordDraft = newWordDrafts[seg.id] ?? {
                      word: '',
                      start: relSegStart,
                      end: Number((relSegStart + 0.35).toFixed(2)),
                    };

                    return (
                      <div
                        key={seg.id}
                        className="p-2.5 rounded-lg bg-[#0A130E] border border-[#D4AF37]/16 space-y-2"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setSeekTime(relSegStart)}
                            title="Jump video preview to this line"
                            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md bg-[#132219] hover:bg-[#192E22] border border-[#10B981]/30 font-mono text-[11px] text-[#F5C451] tabular-nums shrink-0"
                          >
                            <Play className="w-3 h-3 text-[#10B981]" />
                            {formatTimecode(relSegStart, true)}
                          </button>

                          {/* Direct Manual Start & End Seconds Inputs */}
                          <div className="flex items-center gap-1 shrink-0" title="Segment start and end time in seconds (relative to clip start)">
                            <input
                              type="number"
                              step={0.05}
                              min={0}
                              value={relSegStart}
                              onChange={(e) => {
                                const raw = Number(e.target.value);
                                if (Number.isNaN(raw)) return;
                                const nextAbsStart = Number((sourceClip.startTime + Math.max(0, raw)).toFixed(3));
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  const cur = list[idx];
                                  const safeEnd = Math.max(nextAbsStart + 0.2, cur.end);
                                  list[idx] = rebuildWordTimings(
                                    { ...cur, start: nextAbsStart, end: safeEnd },
                                    cur.text
                                  );
                                  return list;
                                });
                              }}
                              aria-label="Segment start time in seconds"
                              className="w-16 h-8 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                            />
                            <span className="text-zinc-500 font-mono text-[10px]">→</span>
                            <input
                              type="number"
                              step={0.05}
                              min={0.1}
                              value={relSegEnd}
                              onChange={(e) => {
                                const raw = Number(e.target.value);
                                if (Number.isNaN(raw)) return;
                                const nextAbsEnd = Number((sourceClip.startTime + Math.max(0.2, raw)).toFixed(3));
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  const cur = list[idx];
                                  const safeEnd = Math.max(cur.start + 0.2, nextAbsEnd);
                                  list[idx] = rebuildWordTimings(
                                    { ...cur, end: safeEnd },
                                    cur.text
                                  );
                                  return list;
                                });
                              }}
                              aria-label="Segment end time in seconds"
                              className="w-16 h-8 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-emerald-300 text-right tabular-nums"
                            />
                            <span className="text-[10px] font-mono text-zinc-500">s</span>
                          </div>

                          <input
                            type="text"
                            dir={isRtlText(seg.text) ? 'rtl' : 'ltr'}
                            value={seg.text}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setEditedSegments((prev) => {
                                const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                list[idx] = rebuildWordTimings(list[idx], nextVal);
                                return list;
                              });
                            }}
                            className="flex-1 min-w-[160px] h-8 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                          />

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              title="Shift this line 100ms earlier"
                              onClick={() => {
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  const cur = list[idx];
                                  const nextStart = Math.max(0, Number((cur.start - 0.1).toFixed(3)));
                                  const nextEnd = Math.max(nextStart + 0.2, Number((cur.end - 0.1).toFixed(3)));
                                  list[idx] = rebuildWordTimings(
                                    { ...cur, start: nextStart, end: nextEnd },
                                    cur.text
                                  );
                                  return list;
                                });
                              }}
                              className="h-8 px-1.5 rounded bg-[#0E1913] hover:bg-[#16271E] border border-white/10 font-mono text-[10px] text-zinc-300"
                            >
                              -0.1s
                            </button>
                            <button
                              type="button"
                              title="Shift this line 100ms later"
                              onClick={() => {
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  const cur = list[idx];
                                  const nextStart = Number((cur.start + 0.1).toFixed(3));
                                  const nextEnd = Number((cur.end + 0.1).toFixed(3));
                                  list[idx] = rebuildWordTimings(
                                    { ...cur, start: nextStart, end: nextEnd },
                                    cur.text
                                  );
                                  return list;
                                });
                              }}
                              className="h-8 px-1.5 rounded bg-[#0E1913] hover:bg-[#16271E] border border-white/10 font-mono text-[10px] text-zinc-300"
                            >
                              +0.1s
                            </button>
                            <button
                              type="button"
                              title="Split this caption segment into two halves"
                              disabled={seg.text.trim().split(/\s+/).length < 2}
                              onClick={() => {
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  const cur = list[idx];
                                  const tokens = cur.text.trim().split(/\s+/);
                                  if (tokens.length < 2) return list;
                                  const midWord = Math.ceil(tokens.length / 2);
                                  const firstText = tokens.slice(0, midWord).join(' ');
                                  const secondText = tokens.slice(midWord).join(' ');
                                  const midTime = Number(
                                    (cur.start + (cur.end - cur.start) * (midWord / tokens.length)).toFixed(3)
                                  );
                                  const firstSeg = rebuildWordTimings(
                                    { ...cur, end: Math.max(cur.start + 0.18, midTime) },
                                    firstText
                                  );
                                  const secondSeg = rebuildWordTimings(
                                    {
                                      ...cur,
                                      id: `${cur.id}_split_${Date.now()}`,
                                      start: Math.max(cur.start + 0.18, midTime),
                                      end: Math.max(midTime + 0.18, cur.end),
                                    },
                                    secondText
                                  );
                                  list.splice(idx, 1, firstSeg, secondSeg);
                                  return list;
                                });
                              }}
                              className="h-8 px-1.5 rounded bg-[#0E1913] hover:bg-[#16271E] border border-white/10 font-mono text-[10px] text-emerald-300 disabled:opacity-35"
                            >
                              Split
                            </button>
                            {idx < baseSegments.length - 1 && (
                              <button
                                type="button"
                                title="Merge this caption line with the next caption line"
                                onClick={() => {
                                  setEditedSegments((prev) => {
                                    const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                    if (idx >= list.length - 1) return list;
                                    const cur = list[idx];
                                    const nxt = list[idx + 1];
                                    const mergedText = `${cur.text.trim()} ${nxt.text.trim()}`.trim();
                                    const mergedSeg = rebuildWordTimings(
                                      {
                                        ...cur,
                                        start: Math.min(cur.start, nxt.start),
                                        end: Math.max(cur.end, nxt.end),
                                      },
                                      mergedText
                                    );
                                    list.splice(idx, 2, mergedSeg);
                                    return list;
                                  });
                                }}
                                className="h-8 px-1.5 rounded bg-[#0E1913] hover:bg-[#16271E] border border-white/10 font-mono text-[10px] text-[#F5C451]"
                              >
                                Merge
                              </button>
                            )}
                            <button
                              type="button"
                              title="Expand individual word timestamps & add/edit words"
                              onClick={() =>
                                setExpandedWordSegIds((prev) => ({
                                  ...prev,
                                  [seg.id]: !prev[seg.id],
                                }))
                              }
                              className={`inline-flex items-center gap-1 h-8 px-2 rounded border font-mono text-[10px] transition-colors ${
                                isWordsOpen
                                  ? 'bg-[#059669]/25 border-[#10B981]/50 text-emerald-200'
                                  : 'bg-[#0E1913] hover:bg-[#16271E] border-white/10 text-zinc-300'
                              }`}
                            >
                              <span>{seg.words.length}w</span>
                              {isWordsOpen ? (
                                <ChevronUp className="w-3 h-3" />
                              ) : (
                                <ChevronDown className="w-3 h-3" />
                              )}
                            </button>
                            <button
                              type="button"
                              title="Delete this caption line"
                              onClick={() => {
                                setEditedSegments((prev) => {
                                  const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                  return list.filter((_, i) => i !== idx);
                                });
                              }}
                              className="h-8 w-7 flex items-center justify-center rounded bg-red-500/10 hover:bg-red-500/20 text-zinc-400 hover:text-red-300"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {/* Expandable Per-Word Timestamp & Manual Word Addition Drawer */}
                        {isWordsOpen && (
                          <div className="pt-2 mt-1 border-t border-[#D4AF37]/12 space-y-2">
                            <div className="text-[10px] font-medium text-zinc-400 flex items-center justify-between">
                              <span>Word-Level Timestamps (Seconds relative to clip start 0.00s)</span>
                              <span>Edit word text or exact start/end seconds</span>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                              {seg.words.map((w, wIdx) => {
                                const relWStart = Number(Math.max(0, w.start - sourceClip.startTime).toFixed(2));
                                const relWEnd = Number(Math.max(relWStart + 0.04, w.end - sourceClip.startTime).toFixed(2));
                                return (
                                  <div
                                    key={w.id || `${seg.id}_w_${wIdx}`}
                                    className="flex items-center gap-1.5 p-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/15"
                                  >
                                    <input
                                      type="text"
                                      value={w.word}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setEditedSegments((prev) => {
                                          const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                          const targetSeg = { ...list[idx], words: [...list[idx].words] };
                                          targetSeg.words[wIdx] = { ...targetSeg.words[wIdx], word: val };
                                          targetSeg.text = targetSeg.words
                                            .map((x) => x.word.trim())
                                            .filter(Boolean)
                                            .join(' ');
                                          list[idx] = targetSeg;
                                          return list;
                                        });
                                      }}
                                      className="flex-1 min-w-0 h-7 px-2 rounded bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white"
                                    />
                                    <input
                                      type="number"
                                      step={0.02}
                                      min={0}
                                      value={relWStart}
                                      onChange={(e) => {
                                        const raw = Number(e.target.value);
                                        if (Number.isNaN(raw)) return;
                                        const absWStart = Number((sourceClip.startTime + Math.max(0, raw)).toFixed(3));
                                        setEditedSegments((prev) => {
                                          const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                          const targetSeg = { ...list[idx], words: [...list[idx].words] };
                                          const curW = targetSeg.words[wIdx];
                                          targetSeg.words[wIdx] = {
                                            ...curW,
                                            start: absWStart,
                                            end: Math.max(absWStart + 0.04, curW.end),
                                          };
                                          targetSeg.start = Math.min(targetSeg.start, absWStart);
                                          list[idx] = targetSeg;
                                          return list;
                                        });
                                      }}
                                      title="Word start time (sec)"
                                      className="w-15 h-7 px-1 rounded bg-[#0C1510] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                                    />
                                    <span className="text-zinc-500 font-mono text-[10px]">→</span>
                                    <input
                                      type="number"
                                      step={0.02}
                                      min={0.04}
                                      value={relWEnd}
                                      onChange={(e) => {
                                        const raw = Number(e.target.value);
                                        if (Number.isNaN(raw)) return;
                                        const absWEnd = Number((sourceClip.startTime + Math.max(0.04, raw)).toFixed(3));
                                        setEditedSegments((prev) => {
                                          const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                          const targetSeg = { ...list[idx], words: [...list[idx].words] };
                                          const curW = targetSeg.words[wIdx];
                                          targetSeg.words[wIdx] = {
                                            ...curW,
                                            end: Math.max(curW.start + 0.04, absWEnd),
                                          };
                                          targetSeg.end = Math.max(targetSeg.end, absWEnd);
                                          list[idx] = targetSeg;
                                          return list;
                                        });
                                      }}
                                      title="Word end time (sec)"
                                      className="w-15 h-7 px-1 rounded bg-[#0C1510] border border-[#D4AF37]/25 font-mono text-[11px] text-emerald-300 text-right tabular-nums"
                                    />
                                    <button
                                      type="button"
                                      title="Remove word"
                                      onClick={() => {
                                        setEditedSegments((prev) => {
                                          const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                          const targetSeg = {
                                            ...list[idx],
                                            words: list[idx].words.filter((_, i) => i !== wIdx),
                                          };
                                          targetSeg.text = targetSeg.words.map((x) => x.word).join(' ');
                                          list[idx] = targetSeg;
                                          return list;
                                        });
                                      }}
                                      className="p-1 text-zinc-500 hover:text-red-400"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>

                            {/* Manual "+ Add Word at Custom Timestamp" inside this segment */}
                            <div className="flex flex-wrap items-center gap-1.5 pt-1">
                              <input
                                type="text"
                                value={wordDraft.word}
                                onChange={(e) =>
                                  setNewWordDrafts((prev) => ({
                                    ...prev,
                                    [seg.id]: { ...wordDraft, word: e.target.value },
                                  }))
                                }
                                placeholder="New word..."
                                className="flex-1 min-w-[110px] h-7 px-2 rounded bg-[#070E0A] border border-[#10B981]/30 text-xs text-white"
                              />
                              <input
                                type="number"
                                step={0.02}
                                min={0}
                                value={wordDraft.start}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  setNewWordDrafts((prev) => ({
                                    ...prev,
                                    [seg.id]: {
                                      ...wordDraft,
                                      start: Number.isNaN(raw) ? relSegStart : Math.max(0, raw),
                                    },
                                  }));
                                }}
                                title="New word start (sec)"
                                className="w-16 h-7 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] text-right tabular-nums"
                              />
                              <span className="text-zinc-500 font-mono text-[10px]">→</span>
                              <input
                                type="number"
                                step={0.02}
                                min={0.04}
                                value={wordDraft.end}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  setNewWordDrafts((prev) => ({
                                    ...prev,
                                    [seg.id]: {
                                      ...wordDraft,
                                      end: Number.isNaN(raw) ? wordDraft.start + 0.35 : Math.max(0.04, raw),
                                    },
                                  }));
                                }}
                                title="New word end (sec)"
                                className="w-16 h-7 px-1.5 rounded bg-[#070E0A] border border-[#D4AF37]/25 font-mono text-[11px] text-emerald-300 text-right tabular-nums"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const cleanW = wordDraft.word.trim();
                                  if (!cleanW) return;
                                  const absStart = Number(
                                    (sourceClip.startTime + Math.max(0, wordDraft.start)).toFixed(3)
                                  );
                                  const absEnd = Number(
                                    (
                                      sourceClip.startTime +
                                      Math.max(wordDraft.start + 0.05, wordDraft.end)
                                    ).toFixed(3)
                                  );
                                  setEditedSegments((prev) => {
                                    const list = prev ? [...prev] : baseSegments.map((s) => ({ ...s }));
                                    const targetSeg = { ...list[idx], words: [...list[idx].words] };
                                    targetSeg.words.push({
                                      id: `${seg.id}_mw_${Date.now()}`,
                                      word: cleanW,
                                      start: absStart,
                                      end: absEnd,
                                    });
                                    targetSeg.words.sort((a, b) => a.start - b.start);
                                    targetSeg.start = Math.min(targetSeg.start, absStart);
                                    targetSeg.end = Math.max(targetSeg.end, absEnd);
                                    targetSeg.text = targetSeg.words.map((x) => x.word).join(' ');
                                    list[idx] = targetSeg;
                                    return list;
                                  });
                                  const nextWStart = Number(Math.max(0, absEnd - sourceClip.startTime).toFixed(2));
                                  setNewWordDrafts((prev) => ({
                                    ...prev,
                                    [seg.id]: {
                                      word: '',
                                      start: nextWStart,
                                      end: Number((nextWStart + 0.35).toFixed(2)),
                                    },
                                  }));
                                }}
                                className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#059669] hover:bg-[#10B981] text-[11px] font-semibold text-white"
                              >
                                <Plus className="w-3 h-3" /> Add Word
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
