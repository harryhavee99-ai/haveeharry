import React, { useEffect, useRef, useState } from 'react';
import {
  UploadCloud,
  Pause,
  Play,
  X,
  Cpu,
  AlertCircle,
  CheckCircle2,
  Film,
  Sparkles,
  Loader2,
  Captions,
  Scissors,
  ShieldCheck,
  FileText,
  Download,
  Zap,
  Globe,
  Waves,
  Music,
  Volume2,
} from 'lucide-react';
import type {
  AnalysisConfig,
  AppSettings,
  AspectRatio,
  CaptionAnimation,
  ClipRecord,
  FramingMode,
  MotionIntensity,
  NavPage,
  ProcessingMode,
  ProjectRecord,
  TranscriptSegment,
} from '../../shared/types.ts';
import {
  CAPTION_PRESETS,
  SUPPORTED_LANGUAGES,
  VISUAL_STYLE_PRESETS,
  getCanvasFontStack,
  getCaptionPreset,
  getPersistedAiModel,
  isAudioFilenameOrMime,
  isAudioProject,
  normalizeGeminiModelId,
} from '../../shared/presets.ts';
import { api } from '../lib/api.ts';
import {
  formatAssCanonical,
  formatJsonCanonical,
  formatSrtCanonical,
  formatTxtCanonical,
  formatVttCanonical,
  formatWordCase,
  getActiveWordGroupAtTime,
  getCanonicalCaptionStyle,
  nudgeSegments,
  rebuildSegmentWordsWeighted,
} from '../../shared/captionSync.ts';
import { uploadManager, useUploadManager } from '../lib/uploadManager.ts';
import { formatBytes, formatDurationHuman, formatTimestamp, isRtlText } from '../lib/format.ts';
import { AiModelSelector } from '../components/AiModelSelector.tsx';

interface UploadPageProps {
  settings: AppSettings;
  projects?: ProjectRecord[];
  onStartAnalysis: (projectId: string, config: AnalysisConfig) => Promise<void>;
  onCreateTranscriptProject?: (payload: {
    name?: string;
    content: string;
    filename?: string;
    language?: string;
    aspectRatio?: '9:16' | '16:9' | '1:1' | '4:5';
    captionPresetId?: string;
    animation?: CaptionAnimation;
    targetDurationSeconds?: number;
  }) => Promise<{ project: ProjectRecord; clip: ClipRecord }>;
  onSaveClip?: (projectId: string, clip: ClipRecord) => Promise<ClipRecord>;
  onNavigate?: (page: NavPage) => void;
}

const BLOCKED_NON_MEDIA_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.csv',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.exe',
  '.dmg',
  '.apk',
  '.png',
  '.jpg',
  '.jpeg',
  '.svg',
]);

export function UploadPage({
  settings,
  projects,
  onStartAnalysis,
  onCreateTranscriptProject,
  onSaveClip,
  onNavigate,
}: UploadPageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptFileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadState = useUploadManager();

  const [dragActive, setDragActive] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [startingAnalysis, setStartingAnalysis] = useState(false);
  const [generatingSample, setGeneratingSample] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [skipLocalBlob, setSkipLocalBlob] = useState(false);
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | undefined>(undefined);
  const [repairingPreview, setRepairingPreview] = useState(false);

  // Audio & Video preview player state for live synchronized captions
  const audioPreviewRef = useRef<HTMLAudioElement | null>(null);
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [videoCurrentTime, setVideoCurrentTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [audioPlaybackRate, setAudioPlaybackRate] = useState(1);
  const [editableSegments, setEditableSegments] = useState<TranscriptSegment[]>([]);
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const [savingCaptions, setSavingCaptions] = useState(false);
  const saveCaptionsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSavePayloadRef = useRef<{
    projectId: string;
    clip: ClipRecord;
    segments: TranscriptSegment[];
  } | null>(null);

  // Transcript-to-Animated-Captions Studio state
  const [transcriptTitle, setTranscriptTitle] = useState('SkaDoosh Animated Captions');
  const [transcriptFilename, setTranscriptFilename] = useState<string | undefined>(undefined);
  const [transcriptContent, setTranscriptContent] = useState('');
  const [transcriptLanguage, setTranscriptLanguage] = useState<string>('hinglish');
  const [transcriptAspectRatio, setTranscriptAspectRatio] = useState<'9:16' | '16:9' | '1:1' | '4:5'>('9:16');
  const [transcriptPresetId, setTranscriptPresetId] = useState<string>('ocean-wave-flow');
  const [transcriptAnimation, setTranscriptAnimation] = useState<CaptionAnimation>('wave');
  const [transcriptDurationSec, setTranscriptDurationSec] = useState<number>(30);
  const [creatingTranscriptStudio, setCreatingTranscriptStudio] = useState(false);
  const [downloadingDirectChroma, setDownloadingDirectChroma] = useState(false);

  const [durationPreset, setDurationPreset] = useState<string>(
    () => uploadState.savedDurationPreset ?? String(settings.defaultClipDuration)
  );
  const [customDurationSec, setCustomDurationSec] = useState<number>(
    () => uploadState.savedCustomDurationSec ?? 90
  );
  const [config, setConfig] = useState<AnalysisConfig>(
    () =>
      uploadState.savedConfig
        ? {
            ...uploadState.savedConfig,
            aiModel: normalizeGeminiModelId(uploadState.savedConfig.aiModel || getPersistedAiModel()),
          }
        : {
            mode: 'auto_clips',
            targetClipDuration: settings.defaultClipDuration,
            clipCount: settings.defaultClipCount,
            language: settings.defaultLanguage,
            aspectRatio: 'original',
            framingMode: settings.defaultFramingMode,
            captionPresetId: settings.defaultCaptionPresetId,
            stylePresetId: settings.defaultStylePresetId,
            motionIntensity: settings.defaultMotionIntensity,
            aiModel: getPersistedAiModel(),
          }
  );
  const processingMode: ProcessingMode = config.mode === 'captions_only' ? 'captions_only' : 'auto_clips';

  useEffect(() => {
    const handleModelSync = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail) {
        setConfig((c) => ({ ...c, aiModel: normalizeGeminiModelId(detail) }));
      } else {
        setConfig((c) => ({ ...c, aiModel: getPersistedAiModel() }));
      }
    };
    window.addEventListener('skadoosh-ai-model-change', handleModelSync);
    return () => window.removeEventListener('skadoosh-ai-model-change', handleModelSync);
  }, []);

  // Preserve configuration choices if the user explores other pages during an upload
  useEffect(() => {
    uploadManager.saveFormDraft({ config, durationPreset, customDurationSec });
  }, [config, durationPreset, customDurationSec]);

  const effectiveClipDuration =
    durationPreset === 'custom' ? Math.max(10, Math.min(600, customDurationSec)) : Number(durationPreset);

  const uploadInfo = uploadState.info;
  const rawUploadedProject = uploadState.completedProject;
  const uploadedProject =
    (rawUploadedProject && projects?.find((p) => p.id === rawUploadedProject.id)) ??
    rawUploadedProject;
  const displayError = localError || uploadState.error || uploadedProject?.errorMessage || null;
  const hasActiveUploadCard = Boolean(uploadState.fileName && uploadInfo && !uploadedProject);
  const isUploadingAudio = Boolean(uploadState.fileName && isAudioFilenameOrMime(uploadState.fileName));
  const isUploadedAudio = isAudioProject(uploadedProject);
  const primaryClip = uploadedProject?.clips?.[0] ?? null;

  useEffect(() => {
    setPreviewError(false);
    setSkipLocalBlob(false);
    setLocalPreviewUrl(undefined);
    setAudioPlaying(false);
    setVideoPlaying(false);
    setAudioCurrentTime(0);
    setVideoCurrentTime(0);
    setAudioDuration(uploadedProject?.metadata?.duration || 0);
  }, [uploadedProject?.id, uploadedProject?.sourceUrl]);

  useEffect(() => {
    const segs =
      primaryClip?.customSegments && primaryClip.customSegments.length > 0
        ? primaryClip.customSegments
        : uploadedProject?.transcript || [];
    setEditableSegments(segs);
  }, [uploadedProject?.id, uploadedProject?.updatedAt, primaryClip?.id, primaryClip?.updatedAt]);

  // 60fps requestAnimationFrame playhead tracking for exact word-level highlight sync
  useEffect(() => {
    if (!audioPlaying && !videoPlaying) return;
    let rafId = 0;
    const tick = () => {
      if (isUploadedAudio && audioPreviewRef.current) {
        setAudioCurrentTime(audioPreviewRef.current.currentTime);
      } else if (!isUploadedAudio && videoPreviewRef.current) {
        setVideoCurrentTime(videoPreviewRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [audioPlaying, videoPlaying, isUploadedAudio]);

  const activePreviewStyle = primaryClip?.captionStyle
    ? getCanonicalCaptionStyle(uploadedProject, primaryClip)
    : getCaptionPreset(config.captionPresetId);
  const activePlaybackTime = isUploadedAudio ? audioCurrentTime : videoCurrentTime;
  const clipOrigin = primaryClip?.startTime || 0;
  const activeCaptionGroup = getActiveWordGroupAtTime(
    editableSegments,
    activePreviewStyle,
    clipOrigin,
    Math.max(0, activePlaybackTime - clipOrigin)
  );
  const activeCaptionSegment =
    activeCaptionGroup?.segment ||
    editableSegments.find(
      (s) => activePlaybackTime >= s.start - 0.05 && activePlaybackTime <= s.end + 0.1
    ) ||
    null;

  const seekMediaTo = (sec: number) => {
    const safeSec = Math.max(0, sec);
    if (isUploadedAudio && audioPreviewRef.current) {
      audioPreviewRef.current.currentTime = safeSec;
      setAudioCurrentTime(safeSec);
      void audioPreviewRef.current.play().catch(() => {});
    } else if (!isUploadedAudio && videoPreviewRef.current) {
      videoPreviewRef.current.currentTime = safeSec;
      setVideoCurrentTime(safeSec);
      void videoPreviewRef.current.play().catch(() => {});
    }
  };

  const flushPendingCaptionSave = async (overrideSegments?: TranscriptSegment[]): Promise<void> => {
    if (saveCaptionsTimeoutRef.current) {
      clearTimeout(saveCaptionsTimeoutRef.current);
      saveCaptionsTimeoutRef.current = null;
    }
    const pending = pendingSavePayloadRef.current;
    const segmentsToSave = overrideSegments ?? pending?.segments;
    if (!pending || !onSaveClip || !segmentsToSave) {
      pendingSavePayloadRef.current = null;
      return;
    }
    pendingSavePayloadRef.current = null;
    setSavingCaptions(true);
    try {
      await onSaveClip(pending.projectId, {
        ...pending.clip,
        customSegments: segmentsToSave,
      });
    } catch (err) {
      console.warn('[Caption Save Warning]', err);
    } finally {
      setSavingCaptions(false);
    }
  };

  // Flush any pending debounced caption save on unmount
  useEffect(() => {
    return () => {
      if (saveCaptionsTimeoutRef.current) {
        clearTimeout(saveCaptionsTimeoutRef.current);
        saveCaptionsTimeoutRef.current = null;
      }
      const pending = pendingSavePayloadRef.current;
      if (pending && onSaveClip) {
        pendingSavePayloadRef.current = null;
        void onSaveClip(pending.projectId, {
          ...pending.clip,
          customSegments: pending.segments,
        }).catch(() => {});
      }
    };
  }, [onSaveClip]);

  const scheduleSegmentsSave = (nextSegments: TranscriptSegment[]) => {
    if (uploadedProject && primaryClip && onSaveClip) {
      pendingSavePayloadRef.current = {
        projectId: uploadedProject.id,
        clip: primaryClip,
        segments: nextSegments,
      };
      if (saveCaptionsTimeoutRef.current) {
        clearTimeout(saveCaptionsTimeoutRef.current);
      }
      setSavingCaptions(true);
      saveCaptionsTimeoutRef.current = setTimeout(() => {
        void flushPendingCaptionSave();
      }, 350);
    }
  };

  const handleUpdateSegmentInline = (
    segmentId: string,
    patch: { start?: number; end?: number; text?: string }
  ) => {
    const nextSegments = editableSegments.map((seg) => {
      if (seg.id !== segmentId) return seg;
      const nextStart =
        patch.start !== undefined && Number.isFinite(patch.start)
          ? Math.max(0, Number(patch.start.toFixed(3)))
          : seg.start;
      const nextEnd =
        patch.end !== undefined && Number.isFinite(patch.end)
          ? Math.max(nextStart + 0.2, Number(patch.end.toFixed(3)))
          : Math.max(nextStart + 0.2, seg.end);
      const nextText = patch.text !== undefined ? patch.text : seg.text;
      return rebuildSegmentWordsWeighted(
        {
          ...seg,
          start: nextStart,
          end: nextEnd,
        },
        nextText
      );
    });
    setEditableSegments(nextSegments);
    scheduleSegmentsSave(nextSegments);
  };

  const handleNudgeAllSegments = async (deltaMs: number) => {
    if (!uploadedProject || editableSegments.length === 0) return;
    const minBound = primaryClip?.startTime ?? 0;
    const maxBound = Math.max(
      minBound + 1,
      primaryClip?.endTime ?? uploadedProject.metadata?.duration ?? 3600
    );
    const nextSegments = nudgeSegments(editableSegments, minBound, maxBound, {
      deltaMs,
      scope: 'all',
    });
    setEditableSegments(nextSegments);
    if (uploadedProject && primaryClip && onSaveClip) {
      pendingSavePayloadRef.current = {
        projectId: uploadedProject.id,
        clip: primaryClip,
        segments: nextSegments,
      };
      await flushPendingCaptionSave(nextSegments);
    }
  };

  const triggerDownloadFile = (content: string, filename: string, mimeType: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleDownloadCaptionFormat = async (format: 'srt' | 'vtt' | 'txt' | 'json' | 'ass') => {
    if (!uploadedProject || editableSegments.length === 0) return;
    await flushPendingCaptionSave();
    const baseName =
      (uploadedProject.name || 'captions').replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions';
    const dummyClip: ClipRecord =
      primaryClip ||
      ({
        id: uploadedProject.id,
        projectId: uploadedProject.id,
        title: uploadedProject.name,
        startTime: 0,
        endTime: uploadedProject.metadata?.duration || 30,
        captionStyle: activePreviewStyle,
        framing: { aspectRatio: config.aspectRatio },
      } as ClipRecord);

    if (format === 'srt') {
      triggerDownloadFile(
        formatSrtCanonical({
          project: uploadedProject,
          clip: dummyClip,
          segments: editableSegments,
          style: activePreviewStyle,
        }),
        `${baseName}.srt`,
        'text/plain;charset=utf-8'
      );
    } else if (format === 'vtt') {
      triggerDownloadFile(
        formatVttCanonical({
          project: uploadedProject,
          clip: dummyClip,
          segments: editableSegments,
          style: activePreviewStyle,
        }),
        `${baseName}.vtt`,
        'text/vtt;charset=utf-8'
      );
    } else if (format === 'txt') {
      triggerDownloadFile(
        formatTxtCanonical({
          project: uploadedProject,
          clip: dummyClip,
          segments: editableSegments,
          style: activePreviewStyle,
          includeTimestamps: true,
        }),
        `${baseName}.txt`,
        'text/plain;charset=utf-8'
      );
    } else if (format === 'json') {
      triggerDownloadFile(
        formatJsonCanonical({
          project: uploadedProject,
          clip: dummyClip,
          segments: editableSegments,
          style: activePreviewStyle,
        }),
        `${baseName}.json`,
        'application/json;charset=utf-8'
      );
    } else if (format === 'ass') {
      triggerDownloadFile(
        formatAssCanonical({
          project: uploadedProject,
          clip: dummyClip,
          segments: editableSegments,
          style: activePreviewStyle,
        }),
        `${baseName}.ass`,
        'text/plain;charset=utf-8'
      );
    }
  };

  const handleEnsureUploadH264Preview = async (force = true) => {
    if (!uploadedProject || repairingPreview || isAudioProject(uploadedProject)) return;
    setRepairingPreview(true);
    try {
      const res = await api.ensureBrowserPreview(uploadedProject.id, force);
      if (res.sourceUrl) {
        setLocalPreviewUrl(res.sourceUrl);
        setPreviewError(false);
      }
    } catch {
      // ignore
    } finally {
      setRepairingPreview(false);
    }
  };

  useEffect(() => {
    if (!uploadedProject || isAudioProject(uploadedProject)) return;
    const effectiveUrl = localPreviewUrl || uploadedProject.sourceUrl;
    if (!effectiveUrl || uploadedProject.browserProxyStatus === 'transcoding') {
      const timer = setInterval(async () => {
        try {
          const res = await api.ensureBrowserPreview(uploadedProject.id, false);
          if (res.sourceUrl && res.browserProxyStatus === 'ready') {
            setLocalPreviewUrl(res.sourceUrl);
            setPreviewError(false);
          }
        } catch {
          // ignore
        }
      }, 2500);
      return () => clearInterval(timer);
    }
  }, [uploadedProject, localPreviewUrl]);

  const validateAndStartUpload = (file: File) => {
    setLocalError(null);
    uploadManager.clearError();

    const lower = file.name.toLowerCase();
    const dotIdx = lower.lastIndexOf('.');
    const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
    const isAudioFile = isAudioFilenameOrMime(file.name, file.type);
    const isMediaMime = Boolean(
      file.type &&
        (file.type.startsWith('video/') ||
          file.type.startsWith('audio/') ||
          file.type === 'application/mp4' ||
          file.type === 'application/ogg')
    );
    if (!isMediaMime && !isAudioFile && ext && BLOCKED_NON_MEDIA_EXTENSIONS.has(ext)) {
      setLocalError(
        `Unsupported file format (${ext}). Please select a valid video or audio file (.mp4, .mov, .mkv, .webm, .mp3, .wav, .m4a, .aac, .ogg).`
      );
      return;
    }
    if (file.size <= 0) {
      setLocalError('The selected file appears to be empty.');
      return;
    }

    const nextMode: ProcessingMode = isAudioFile ? 'captions_only' : (config.mode || 'auto_clips');
    if (isAudioFile && config.mode !== 'captions_only') {
      setConfig((c) => ({
        ...c,
        mode: 'captions_only',
        aspectRatio: 'original',
      }));
    }

    uploadManager.startUpload(file, {
      ...config,
      mode: nextMode,
      targetClipDuration: effectiveClipDuration,
    });
  };

  const handlePauseResume = async () => {
    if (!uploadInfo) return;
    setLocalError(null);
    if (uploadInfo.state === 'uploading') {
      uploadManager.pauseUpload();
    } else if (uploadInfo.state === 'paused' || uploadInfo.state === 'error') {
      await uploadManager.resumeUpload();
    }
  };

  const handleCancelUpload = async () => {
    setLocalError(null);
    await uploadManager.cancelUpload();
  };

  const handleGenerateSample = async () => {
    setLocalError(null);
    uploadManager.clearError();
    setGeneratingSample(true);
    try {
      const project = await api.createSampleProject({
        ...config,
        targetClipDuration: 18,
        clipCount: 3,
      });
      setConfig((c) => ({ ...c, targetClipDuration: 18, clipCount: 3, language: 'en' }));
      setDurationPreset('custom');
      setCustomDurationSec(18);
      uploadManager.setCompletedProject(project);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not create spoken sample video.');
    } finally {
      setGeneratingSample(false);
    }
  };

  const handleAnalyze = async () => {
    if (!uploadedProject) return;
    setLocalError(null);
    setStartingAnalysis(true);
    try {
      await flushPendingCaptionSave();
      uploadManager.dismissBanner();
      await onStartAnalysis(uploadedProject.id, {
        ...config,
        targetClipDuration: effectiveClipDuration,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to launch AI analysis.');
    } finally {
      setStartingAnalysis(false);
    }
  };

  const handleLoadTranscriptFile = async (file: File) => {
    setLocalError(null);
    try {
      const text = await file.text();
      if (!text.trim()) {
        setLocalError('Selected transcript file is empty.');
        return;
      }
      setTranscriptFilename(file.name);
      setTranscriptTitle(file.name.replace(/\.(srt|vtt|txt|ass|ssa|json)$/i, '') || 'Transcript Captions');
      setTranscriptContent(text);
    } catch {
      setLocalError('Could not read transcript file.');
    }
  };

  const handleOpenTranscriptInCaptionStudio = async (andDownloadChroma = false) => {
    if (!transcriptContent.trim()) {
      setLocalError('Please upload a transcript file (.SRT, .VTT, .TXT, .ASS, .JSON) or paste transcript text first.');
      return;
    }
    setLocalError(null);
    if (andDownloadChroma) {
      setDownloadingDirectChroma(true);
    } else {
      setCreatingTranscriptStudio(true);
    }
    try {
      const payload = {
        name: transcriptTitle.trim() || 'Animated Captions',
        content: transcriptContent,
        filename: transcriptFilename,
        language: transcriptLanguage,
        aspectRatio: transcriptAspectRatio,
        captionPresetId: transcriptPresetId,
        animation: transcriptAnimation,
        targetDurationSeconds: Math.max(4, Math.min(3600, Number(transcriptDurationSec) || 30)),
      };
      const res = onCreateTranscriptProject
        ? await onCreateTranscriptProject(payload)
        : await api.createProjectFromTranscript(payload);

      if (andDownloadChroma) {
        await api.downloadClipChromaCaptionsMp4(res.project.id, res.clip.id, res.clip.title, {
          chromaColor: '#00FF00',
          includeAudio: false,
          resolution: '1080p',
        });
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Failed to generate animated captions from transcript.'
      );
    } finally {
      setCreatingTranscriptStudio(false);
      setDownloadingDirectChroma(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-white">Upload Video or Audio</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Upload videos (<span className="text-zinc-200 font-mono">MP4, MOV, MKV, WebM, AVI</span>) or standalone audio files (<span className="text-emerald-300 font-mono">MP3, WAV, M4A, AAC, OGG</span>) to generate time-synced captions &amp; viral clips.
          </p>
        </div>

        {!hasActiveUploadCard && !uploadedProject && (
          <button
            onClick={() => void handleGenerateSample()}
            disabled={generatingSample}
            className="inline-flex items-center gap-2 h-10 px-4 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/25 text-xs font-medium text-zinc-100 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            {generatingSample ? (
              <Loader2 className="w-4 h-4 animate-spin text-[#F5C451]" />
            ) : (
              <Sparkles className="w-4 h-4 text-[#F5C451]" />
            )}
            {generatingSample ? 'Synthesizing Spoken Test Video...' : 'Generate Spoken Test Video'}
          </button>
        )}
      </div>

      {displayError && (
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 rounded-xl bg-red-500/12 border border-red-500/40 text-sm text-red-100 shadow-lg">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-red-100">
                Transcription / Upload Error
                {uploadedProject?.failedStage ? ` (${uploadedProject.failedStage})` : ''}
              </div>
              <p className="mt-0.5 text-red-200/95">{displayError}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <AiModelSelector
              compact
              value={config.aiModel}
              onChange={(modelId) => {
                setLocalError(null);
                setConfig((c) => ({ ...c, aiModel: modelId }));
              }}
            />
            {uploadedProject && (
              <button
                type="button"
                onClick={() => void handleAnalyze()}
                disabled={startingAnalysis}
                className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-red-500/25 hover:bg-red-500/35 border border-red-400/40 text-xs font-semibold text-white whitespace-nowrap shrink-0"
              >
                {startingAnalysis ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                Retry Gemini Transcription
              </button>
            )}
          </div>
        </div>
      )}

      {uploadedProject?.status === 'analyzing' && (
        <div className="p-4 rounded-xl bg-[#071A12] border border-[#10B981]/45 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Loader2 className="w-5 h-5 text-[#F5C451] animate-spin shrink-0" />
            <div>
              <div className="text-sm font-semibold text-white">
                {isUploadedAudio
                  ? `Transcribing audio & syncing timestamps with ${config.aiModel || getPersistedAiModel()}...`
                  : `Analyzing video track & generating time-synced captions with ${config.aiModel || getPersistedAiModel()}...`}
              </div>
              <div className="text-xs text-emerald-300/90 mt-0.5">
                {uploadedProject.pipelineStages.find((s) => s.status === 'running')?.detail ||
                  'Processing multimodal media stream and aligning phrase timestamps...'}
              </div>
            </div>
          </div>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('analysis')}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14251C] border border-[#D4AF37]/30 text-xs font-medium text-[#FEFCE8] whitespace-nowrap shrink-0"
            >
              View Pipeline Details
            </button>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Dropzone / Progress / Video or Audio Preview */}
        <div className="xl:col-span-7 space-y-5">
          {!hasActiveUploadCard && !uploadedProject && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const file = e.dataTransfer.files?.[0];
                if (file) validateAndStartUpload(file);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`group relative overflow-hidden cursor-pointer rounded-2xl border-2 border-dashed p-12 text-center transition-all duration-200 ${
                dragActive
                  ? 'border-[#D4AF37] bg-[#059669]/15 shadow-[0_0_40px_-10px_rgba(212,175,55,0.4)]'
                  : 'border-[#D4AF37]/25 studio-panel hover:border-[#D4AF37]/65'
              }`}
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_0%,rgba(16,185,129,0.14),transparent_65%)] opacity-60 group-hover:opacity-100 transition-opacity"
              />
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*,audio/*,audio/mp3,audio/mpeg,audio/wav,audio/m4a,audio/ogg,audio/aac,.mp4,.mkv,.mov,.webm,.m4v,.avi,.flv,.ts,.3gp,.3g2,.wmv,.asf,.mpeg,.mpg,.mts,.m2ts,.ogv,.ogg,.vob,.f4v,.divx,.mxf,.rm,.rmvb,.mp3,.wav,.m4a,.aac,.flac,.opus,.wma,.aiff"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) validateAndStartUpload(file);
                  e.target.value = '';
                }}
              />
              <div className="relative">
                <div className="mx-auto w-14 h-14 rounded-2xl bg-gradient-to-br from-[#059669]/25 to-[#D4AF37]/20 border border-[#D4AF37]/35 flex items-center justify-center text-[#F5C451] mb-5 group-hover:scale-105 transition-transform">
                  <UploadCloud className="w-7 h-7" />
                </div>
                <h2 className="font-display text-lg font-semibold text-white">
                  Drag and drop your video or audio file here
                </h2>
                <p className="mt-2 text-sm text-zinc-400 max-w-md mx-auto">
                  Or click to browse local files · Video &amp; Audio supported · Any length &amp; file size
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#059669]/20 border border-[#10B981]/35 text-[11px] font-medium text-emerald-300">
                    <Film className="w-3 h-3 text-[#F5C451]" /> Video: MP4 · MOV · MKV · WebM · AVI
                  </span>
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#059669]/20 border border-[#D4AF37]/40 text-[11px] font-medium text-[#F5C451]">
                    <Music className="w-3 h-3 text-emerald-300" /> Audio: MP3 · WAV · M4A · AAC · OGG
                  </span>
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#0E1913] border border-[#D4AF37]/25 text-[11px] font-medium text-zinc-200">
                    <Globe className="w-3 h-3 text-[#F5C451]" /> Hinglish · Roman Urdu · اردو · हिंदी · English
                  </span>
                </div>
                <div className="mt-5 pt-4 border-t border-[#D4AF37]/15 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs font-mono text-[#F5C451]">
                  <span>MP4</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span>MOV</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span>MKV</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span>WebM</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-emerald-300">MP3</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-emerald-300">WAV</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-emerald-300">M4A</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-emerald-300">AAC</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className="text-emerald-300">OGG</span>
                </div>
                <p className="mt-2 text-[11px] text-zinc-500">
                  Automatically detects video vs. audio files — generates word-level time-synced captions with instant .SRT, .VTT, .TXT, .JSON &amp; MP4 export.
                </p>
              </div>
            </div>
          )}

          {/* Active High-Speed Multi-Stream Upload Telemetry Card */}
          {hasActiveUploadCard && uploadInfo && (
            <div className="p-6 rounded-xl studio-panel space-y-4 border border-[#10B981]/35">
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-lg bg-[#0E1913] border border-[#D4AF37]/25 flex items-center justify-center text-[#F5C451] shrink-0">
                    {isUploadingAudio ? <Music className="w-5 h-5" /> : <Film className="w-5 h-5" />}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-white truncate">
                        {uploadState.fileName}
                      </span>
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#059669]/25 border border-[#10B981]/40 font-mono text-[10px] font-semibold text-emerald-300 shrink-0">
                        <Zap className="w-2.5 h-2.5 text-[#F5C451]" />
                        {isUploadingAudio ? 'AUDIO UPLOAD' : `${uploadInfo.parallelStreams ?? 3}× TURBO`}
                      </span>
                    </div>
                    <div className="text-xs text-zinc-400 tabular-nums mt-0.5">
                      {isUploadingAudio ? 'Uploading audio... ' : ''}
                      {formatBytes(uploadInfo.uploadedBytes)} / {formatBytes(uploadInfo.totalBytes)} ·{' '}
                      {uploadInfo.completedChunks ?? uploadInfo.chunkIndex} of {uploadInfo.totalChunks} chunks verified
                    </div>
                  </div>
                </div>
                <span className="font-mono text-xl font-bold text-[#F5C451] tabular-nums">
                  {uploadInfo.percentage}%
                </span>
              </div>

              <div className="h-2.5 rounded-full bg-[#132219] overflow-hidden">
                <div
                  style={{ width: `${uploadInfo.percentage}%` }}
                  className="h-full bg-gradient-to-r from-[#059669] via-[#10B981] to-[#D4AF37] transition-[width] duration-100"
                />
              </div>

              {/* High-End Live Upload Telemetry Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                <div className="p-2.5 rounded-lg bg-[#09130E] border border-[#D4AF37]/15">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Live Speed</div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-emerald-300 tabular-nums">
                    {formatBytes(uploadInfo.speedBytesPerSec)}/s
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#09130E] border border-[#D4AF37]/15">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Peak Speed</div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-[#F5C451] tabular-nums">
                    {formatBytes(uploadInfo.peakSpeedBytesPerSec || uploadInfo.speedBytesPerSec)}/s
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#09130E] border border-[#D4AF37]/15">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Est. Remaining</div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-white tabular-nums">
                    {uploadInfo.etaSeconds !== undefined && uploadInfo.etaSeconds > 0
                      ? formatDurationHuman(uploadInfo.etaSeconds)
                      : uploadInfo.state === 'assembling' || uploadInfo.state === 'verifying'
                        ? 'Finalizing...'
                        : 'Calculating...'}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#09130E] border border-[#D4AF37]/15">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500">Media Mode</div>
                  <div className="mt-0.5 font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                    {isUploadingAudio ? 'Audio Track' : `${uploadInfo.activeWorkers ?? 1} / ${uploadInfo.parallelStreams ?? 3} Streams`}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-zinc-400">
                <span className="tabular-nums">
                  {uploadInfo.retryNotice
                    ? uploadInfo.retryNotice
                    : uploadInfo.state === 'verifying'
                      ? 'Verifying all uploaded chunks on server disk...'
                      : uploadInfo.state === 'assembling'
                        ? isUploadingAudio
                          ? 'Assembling audio file & probing audio duration...'
                          : 'Stream-assembling video & probing media streams with FFprobe...'
                        : uploadInfo.state === 'paused'
                          ? 'Upload paused — click Resume Upload to continue from last verified chunk'
                          : uploadInfo.state === 'error'
                            ? `Upload interrupted: ${uploadInfo.error}`
                            : isUploadingAudio
                              ? `Uploading audio... · Elapsed ${uploadInfo.elapsedSeconds ?? 0}s`
                              : `Streaming via ${uploadInfo.parallelStreams ?? 3} concurrent workers · Elapsed ${uploadInfo.elapsedSeconds ?? 0}s`}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="cursor-pointer inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#10B981]/35 text-xs font-medium text-emerald-200">
                    <UploadCloud className="w-3.5 h-3.5 text-[#F5C451]" />
                    Replace File
                    <input
                      type="file"
                      accept="video/*,audio/*,audio/mp3,audio/mpeg,audio/wav,audio/m4a,audio/ogg,audio/aac,.mp4,.mkv,.mov,.webm,.m4v,.avi,.flv,.ts,.3gp,.3g2,.wmv,.asf,.mpeg,.mpg,.mts,.m2ts,.ogv,.ogg,.vob,.f4v,.divx,.mxf,.rm,.rmvb,.mp3,.wav,.m4a,.aac,.flac,.opus,.wma,.aiff"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) validateAndStartUpload(file);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {uploadInfo.state !== 'assembling' && uploadInfo.state !== 'verifying' && (
                    <button
                      onClick={() => void handlePauseResume()}
                      className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-xs font-medium text-white"
                    >
                      {uploadInfo.state === 'uploading' ? (
                        <>
                          <Pause className="w-3.5 h-3.5" /> Pause
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 text-[#10B981]" /> Resume Upload
                        </>
                      )}
                    </button>
                  )}
                  <button
                    onClick={() => void handleCancelUpload()}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-xs font-medium text-red-300"
                  >
                    <X className="w-3.5 h-3.5" /> Cancel
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-[#D4AF37]/12 text-[11px] text-[#94A89C]">
                Background upload is active (with automatic chunk retry &amp; adaptive chunk sizing) — you can explore Dashboard, Clips, Editor, Captions, or replace the file anytime.
              </div>
            </div>
          )}

          {/* Uploaded Media Preview (Automatically switches between Audio Player UI and Video Player UI) */}
          {uploadedProject && (() => {
            if (isUploadedAudio) {
              const audioSrc =
                (!skipLocalBlob && uploadState.localObjectUrl) ||
                localPreviewUrl ||
                uploadedProject.audioUrl ||
                uploadedProject.sourceUrl;
              const effectiveDur = Math.max(1, audioDuration || uploadedProject.metadata?.duration || 30);
              const progressPct = Math.min(100, Math.max(0, (audioCurrentTime / effectiveDur) * 100));

              return (
                <div className="rounded-xl studio-panel overflow-hidden border border-[#10B981]/35">
                  <div className="px-4 py-2.5 bg-[#09140E] border-b border-[#D4AF37]/20 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
                      <Volume2 className="w-3.5 h-3.5 text-[#F5C451]" />
                      Audio Studio Preview · {(uploadedProject.originalContainer || 'AUDIO').toUpperCase()} ({(uploadedProject.metadata?.audioCodec || 'MP3').toUpperCase()})
                    </span>
                    <span className="px-2 py-0.5 rounded bg-[#059669]/20 border border-[#10B981]/35 font-mono text-[10px] font-semibold text-[#F5C451]">
                      Audio Mode Active · Time-Synced Caption Engine
                    </span>
                  </div>

                  {audioSrc && (
                    <audio
                      ref={audioPreviewRef}
                      src={audioSrc}
                      preload="metadata"
                      onLoadedMetadata={(e) => {
                        const d = e.currentTarget.duration;
                        if (Number.isFinite(d) && d > 0) setAudioDuration(d);
                      }}
                      onTimeUpdate={(e) => setAudioCurrentTime(e.currentTarget.currentTime)}
                      onPlay={() => setAudioPlaying(true)}
                      onPause={() => setAudioPlaying(false)}
                      onEnded={() => setAudioPlaying(false)}
                      onError={() => {
                        if (!skipLocalBlob && uploadState.localObjectUrl) {
                          setSkipLocalBlob(true);
                        }
                      }}
                      className="hidden"
                    />
                  )}

                  <div className="bg-gradient-to-b from-[#06120C] via-[#091A12] to-[#050A07] p-6 space-y-5">
                    {/* Live Synchronized Caption Teleprompter Overlay for Audio Playback */}
                    <div className="min-h-[84px] rounded-xl bg-[#040A07]/95 border border-[#D4AF37]/35 px-5 py-4 flex flex-col items-center justify-center text-center shadow-inner">
                      {activeCaptionGroup ? (
                        <div className="space-y-1.5">
                          <div className="font-mono text-[10px] uppercase tracking-wider text-[#F5C451]">
                            Live Synced Caption · {formatTimestamp(activeCaptionGroup.segment.start)} –{' '}
                            {formatTimestamp(activeCaptionGroup.segment.end)} · {activePreviewStyle.fontFamily}
                          </div>
                          <p
                            dir={isRtlText(activeCaptionGroup.group.map((w) => w.word).join(' ')) ? 'rtl' : 'ltr'}
                            style={{
                              fontFamily: getCanvasFontStack(
                                activePreviewStyle.fontFamily,
                                activeCaptionGroup.group.map((w) => w.word).join(' ')
                              ),
                              fontWeight: activePreviewStyle.fontWeight,
                              fontStyle: activePreviewStyle.italic ? 'italic' : 'normal',
                              backgroundColor:
                                activePreviewStyle.backgroundOpacity > 0.04
                                  ? activePreviewStyle.backgroundColor
                                  : undefined,
                              WebkitTextStroke:
                                activePreviewStyle.strokeWidth > 0
                                  ? `${Math.min(2, activePreviewStyle.strokeWidth * 0.4)}px ${activePreviewStyle.strokeColor}`
                                  : undefined,
                            }}
                            className="text-base sm:text-lg px-3 py-1 rounded-lg leading-snug inline-block"
                          >
                            {activeCaptionGroup.group.map((w, idx) => {
                              const isWordActive =
                                activePreviewStyle.wordLevelHighlight && idx === activeCaptionGroup.activeIdx;
                              const label = formatWordCase(w.word, activePreviewStyle);
                              const needBreak =
                                idx > 0 && idx % Math.max(1, activePreviewStyle.wordsPerLine || 4) === 0;
                              return (
                                <React.Fragment key={w.id || idx}>
                                  {needBreak && <br />}
                                  <span
                                    style={{
                                      color: isWordActive
                                        ? activePreviewStyle.highlightColor
                                        : activePreviewStyle.textColor,
                                      backgroundColor:
                                        isWordActive && (activePreviewStyle.activeWordBgOpacity ?? 0) > 0.05
                                          ? activePreviewStyle.activeWordBgColor
                                          : isWordActive
                                            ? 'rgba(245, 196, 81, 0.16)'
                                            : 'transparent',
                                    }}
                                    className={`inline-block mx-1 px-1 rounded transition-transform duration-100 ${
                                      isWordActive ? 'scale-105 font-extrabold' : ''
                                    }`}
                                  >
                                    {label}
                                  </span>
                                </React.Fragment>
                              );
                            })}
                          </p>
                        </div>
                      ) : editableSegments.length > 0 ? (
                        <div className="text-xs text-emerald-300/85">
                          Press Play to watch {editableSegments.length} time-synced captions highlight live with the audio track ({formatTimestamp(audioCurrentTime)})
                        </div>
                      ) : uploadedProject.status === 'analyzing' ? (
                        <div className="inline-flex items-center gap-2 text-xs text-[#F5C451]">
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Transcribing spoken audio &amp; locking phrase timestamps...</span>
                        </div>
                      ) : (
                        <div className="text-xs text-zinc-400">
                          Click &ldquo;Transcribe Audio &amp; Generate Time-Synced Captions&rdquo; to generate live synchronized captions.
                        </div>
                      )}
                    </div>

                    {/* Animated Waveform Visualizer */}
                    <div
                      onClick={(e) => {
                        const el = audioPreviewRef.current;
                        if (!el) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                        el.currentTime = ratio * effectiveDur;
                        setAudioCurrentTime(el.currentTime);
                      }}
                      className="cursor-pointer h-28 rounded-xl bg-[#040906]/90 border border-[#D4AF37]/25 px-4 py-3 flex items-center justify-between gap-1 relative overflow-hidden"
                      title="Click anywhere on the waveform to seek audio"
                    >
                      {Array.from({ length: 56 }, (_, idx) => {
                        const barPct = (idx / 56) * 100;
                        const isPlayed = barPct <= progressPct;
                        const waveHeight =
                          20 +
                          Math.round(
                            72 *
                              Math.abs(
                                Math.sin(idx * 0.43 + (audioPlaying ? audioCurrentTime * 4 : 0)) *
                                  Math.cos(idx * 0.21)
                              )
                          );
                        return (
                          <div
                            key={idx}
                            style={{ height: `${waveHeight}%` }}
                            className={`flex-1 min-w-[2px] rounded-full transition-all duration-150 ${
                              isPlayed
                                ? 'bg-gradient-to-t from-[#059669] via-[#10B981] to-[#F5C451]'
                                : 'bg-emerald-950/80 hover:bg-emerald-800/60'
                            }`}
                          />
                        );
                      })}
                    </div>

                    {/* Responsive Audio Player Controls: Play/Pause, Seek Bar, Timestamp, Speed */}
                    <div className="space-y-3 bg-[#09140E] p-4 rounded-xl border border-[#D4AF37]/20">
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            const el = audioPreviewRef.current;
                            if (!el) return;
                            if (el.paused) {
                              void el.play();
                            } else {
                              el.pause();
                            }
                          }}
                          className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#059669] to-[#10B981] hover:brightness-110 text-white flex items-center justify-center shadow-md shrink-0"
                          aria-label={audioPlaying ? 'Pause audio' : 'Play audio'}
                        >
                          {audioPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
                        </button>

                        <div className="flex-1 space-y-1">
                          <input
                            type="range"
                            min={0}
                            max={effectiveDur}
                            step={0.05}
                            value={Math.min(effectiveDur, audioCurrentTime)}
                            onChange={(e) => {
                              const nextTime = Number(e.target.value);
                              setAudioCurrentTime(nextTime);
                              if (audioPreviewRef.current) {
                                audioPreviewRef.current.currentTime = nextTime;
                              }
                            }}
                            className="w-full accent-[#10B981] cursor-pointer h-1.5 rounded-lg"
                            aria-label="Seek audio position"
                          />
                          <div className="flex items-center justify-between font-mono text-[11px] text-zinc-400 tabular-nums">
                            <span className="text-emerald-300 font-semibold">
                              {formatTimestamp(audioCurrentTime)}
                            </span>
                            <span>{formatTimestamp(effectiveDur)}</span>
                          </div>
                        </div>

                        {/* Playback Speed Control */}
                        <div className="flex items-center gap-1 bg-[#050A07] px-2 py-1 rounded-lg border border-[#D4AF37]/25">
                          <span className="text-[10px] text-zinc-400">Speed</span>
                          <select
                            value={audioPlaybackRate}
                            onChange={(e) => {
                              const rate = Number(e.target.value) || 1;
                              setAudioPlaybackRate(rate);
                              if (audioPreviewRef.current) {
                                audioPreviewRef.current.playbackRate = rate;
                              }
                            }}
                            className="bg-transparent font-mono text-xs font-semibold text-[#F5C451] focus:outline-none cursor-pointer"
                            aria-label="Audio playback speed"
                          >
                            <option value={0.5} className="bg-[#09140E]">0.5×</option>
                            <option value={0.75} className="bg-[#09140E]">0.75×</option>
                            <option value={1} className="bg-[#09140E]">1.0×</option>
                            <option value={1.25} className="bg-[#09140E]">1.25×</option>
                            <option value={1.5} className="bg-[#09140E]">1.5×</option>
                            <option value={2} className="bg-[#09140E]">2.0×</option>
                          </select>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="p-5 space-y-4">
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-medium text-emerald-400">
                          <CheckCircle2 className="w-4 h-4" />
                          Audio file verified and ready for AI transcription &amp; timestamp alignment
                        </div>
                        <h3 className="mt-1 font-display text-base font-semibold text-white truncate">
                          {uploadedProject.originalFilename}
                        </h3>
                      </div>
                      <button
                        onClick={() => {
                          setLocalError(null);
                          uploadManager.resetForNewUpload();
                        }}
                        className="text-xs text-zinc-400 hover:text-white whitespace-nowrap"
                      >
                        Upload different file
                      </button>
                    </div>

                    {uploadedProject.metadata && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-white/[0.07] text-xs">
                        <div>
                          <div className="text-zinc-500">Duration</div>
                          <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                            {formatDurationHuman(effectiveDur)}
                          </div>
                        </div>
                        <div>
                          <div className="text-zinc-500">Media Type</div>
                          <div className="mt-0.5 font-mono font-semibold text-emerald-300">
                            Standalone Audio
                          </div>
                        </div>
                        <div>
                          <div className="text-zinc-500">Audio Codec</div>
                          <div className="mt-0.5 font-mono font-semibold text-white">
                            {(uploadedProject.metadata.audioCodec || uploadedProject.originalContainer || 'MP3').toUpperCase()}
                          </div>
                        </div>
                        <div>
                          <div className="text-zinc-500">File Size</div>
                          <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                            {formatBytes(uploadedProject.metadata.fileSize)}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            const natW = uploadedProject.metadata?.width && uploadedProject.metadata.width >= 64 ? uploadedProject.metadata.width : 1920;
            const natH = uploadedProject.metadata?.height && uploadedProject.metadata.height >= 64 ? uploadedProject.metadata.height : 1080;
            const natRatio = natW / natH;
            const activeUploadPreviewRatio =
              config.aspectRatio === 'original'
                ? natRatio
                : config.aspectRatio === '9:16'
                  ? 9 / 16
                  : config.aspectRatio === '16:9'
                    ? 16 / 9
                    : config.aspectRatio === '1:1'
                      ? 1
                      : config.aspectRatio === '4:5'
                        ? 4 / 5
                        : 4 / 3;
            const isVerticalView = activeUploadPreviewRatio < 0.9;
            return (
            <div className="rounded-xl studio-panel overflow-hidden">
              <div className="px-4 py-2.5 bg-[#09140E] border-b border-[#D4AF37]/20 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#F5C451]" />
                  Original Source View ({natW}×{natH})
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[11px] text-zinc-400 mr-1">Review Frame:</span>
                  {(
                    [
                      { id: 'original', label: `Original (${natW}×${natH})` },
                      { id: '9:16', label: '9:16 Vertical' },
                      { id: '16:9', label: '16:9 Horizontal' },
                      { id: '1:1', label: '1:1 Square' },
                      { id: '4:5', label: '4:5 Portrait' },
                    ] as Array<{ id: AspectRatio; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setConfig((c) => ({ ...c, aspectRatio: opt.id }))}
                      className={`px-2 py-0.5 rounded font-mono text-[10px] font-semibold transition-colors ${
                        config.aspectRatio === opt.id
                          ? 'bg-[#059669] text-white border border-[#F5C451]/60'
                          : 'bg-[#0E1913] text-zinc-300 hover:bg-[#15261D] border border-[#D4AF37]/15'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="bg-[#050A07] p-3 flex justify-center">
                <div
                  style={{ aspectRatio: String(activeUploadPreviewRatio) }}
                  className={`relative w-full ${
                    isVerticalView ? 'max-w-[330px] max-h-[520px]' : 'max-w-full max-h-[480px]'
                  } bg-black rounded-lg overflow-hidden border border-white/[0.12] shadow-xl`}
                >
                  {((!skipLocalBlob && uploadState.localObjectUrl) || localPreviewUrl || uploadedProject.sourceUrl) && !previewError ? (
                    <>
                      <video
                        ref={videoPreviewRef}
                        src={(!skipLocalBlob && uploadState.localObjectUrl) || localPreviewUrl || uploadedProject.sourceUrl}
                        poster={uploadedProject.thumbnailUrl}
                        controls
                        playsInline
                        preload="metadata"
                        onPlay={() => setVideoPlaying(true)}
                        onPause={() => setVideoPlaying(false)}
                        onEnded={() => setVideoPlaying(false)}
                        onTimeUpdate={(e) => setVideoCurrentTime(e.currentTarget.currentTime)}
                        onError={() => {
                          if (!skipLocalBlob && uploadState.localObjectUrl) {
                            setSkipLocalBlob(true);
                            void handleEnsureUploadH264Preview(true);
                            return;
                          }
                          setPreviewError(true);
                          void handleEnsureUploadH264Preview(true);
                        }}
                        className="w-full h-full object-contain"
                      />
                      {activeCaptionGroup && (
                        <div className="pointer-events-none absolute inset-x-4 bottom-12 z-20 flex justify-center">
                          <div
                            dir={isRtlText(activeCaptionGroup.group.map((w) => w.word).join(' ')) ? 'rtl' : 'ltr'}
                            style={{
                              fontFamily: getCanvasFontStack(
                                activePreviewStyle.fontFamily,
                                activeCaptionGroup.group.map((w) => w.word).join(' ')
                              ),
                              fontWeight: activePreviewStyle.fontWeight,
                              fontStyle: activePreviewStyle.italic ? 'italic' : 'normal',
                              backgroundColor:
                                activePreviewStyle.backgroundOpacity > 0.04
                                  ? activePreviewStyle.backgroundColor
                                  : 'rgba(5, 10, 7, 0.78)',
                              WebkitTextStroke:
                                activePreviewStyle.strokeWidth > 0
                                  ? `${Math.min(2, activePreviewStyle.strokeWidth * 0.35)}px ${activePreviewStyle.strokeColor}`
                                  : undefined,
                            }}
                            className="px-4 py-2 rounded-xl border border-[#D4AF37]/40 text-center shadow-2xl max-w-[92%]"
                          >
                            <p className="text-sm sm:text-base leading-snug">
                              {activeCaptionGroup.group.map((w, idx) => {
                                const isWordActive =
                                  activePreviewStyle.wordLevelHighlight && idx === activeCaptionGroup.activeIdx;
                                const label = formatWordCase(w.word, activePreviewStyle);
                                const needBreak =
                                  idx > 0 && idx % Math.max(1, activePreviewStyle.wordsPerLine || 4) === 0;
                                return (
                                  <React.Fragment key={w.id || idx}>
                                    {needBreak && <br />}
                                    <span
                                      style={{
                                        color: isWordActive
                                          ? activePreviewStyle.highlightColor
                                          : activePreviewStyle.textColor,
                                        backgroundColor:
                                          isWordActive && (activePreviewStyle.activeWordBgOpacity ?? 0) > 0.05
                                            ? activePreviewStyle.activeWordBgColor
                                            : isWordActive
                                              ? 'rgba(245, 196, 81, 0.18)'
                                              : 'transparent',
                                      }}
                                      className={`inline-block mx-0.5 px-1 rounded ${
                                        isWordActive ? 'scale-105 font-extrabold' : ''
                                      }`}
                                    >
                                      {label}
                                    </span>
                                  </React.Fragment>
                                );
                              })}
                            </p>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="w-full h-full flex items-center justify-center relative text-center p-4">
                      {uploadedProject.thumbnailUrl && (
                        <img
                          src={uploadedProject.thumbnailUrl}
                          alt={uploadedProject.originalFilename}
                          className="absolute inset-0 w-full h-full object-contain opacity-45"
                        />
                      )}
                      <div className="relative z-10 px-4 py-3 rounded-lg bg-black/80 border border-[#D4AF37]/30 text-xs text-zinc-200 max-w-md space-y-2">
                        <div className="flex items-center justify-center gap-1.5 font-semibold text-emerald-300">
                          {uploadedProject.browserProxyStatus === 'transcoding' || repairingPreview ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#F5C451]" />
                              <span>Rendering Universal H.264 MP4 Preview...</span>
                            </>
                          ) : (
                            <>
                              <Film className="w-3.5 h-3.5 text-[#F5C451]" />
                              <span>
                                {uploadedProject.originalContainer || 'Source'} ({uploadedProject.metadata?.codec?.toUpperCase() || 'Video'}) Format
                              </span>
                            </>
                          )}
                        </div>
                        <p className="text-[11px] text-zinc-300">
                          {uploadedProject.browserProxyStatus === 'transcoding' || repairingPreview
                            ? 'Converting this video format into a universal browser-playable H.264/AAC MP4 preview — you can start AI analysis immediately.'
                            : 'Click below to render a universal H.264 MP4 browser preview for this format.'}
                        </p>
                        {!repairingPreview && uploadedProject.browserProxyStatus !== 'transcoding' && (
                          <button
                            type="button"
                            onClick={() => void handleEnsureUploadH264Preview(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#059669] hover:bg-[#10B981] text-white font-semibold text-[11px]"
                          >
                            <Film className="w-3 h-3" />
                            Render Universal H.264 Preview Now
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
              <div className="p-5 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs font-medium text-emerald-400">
                      <CheckCircle2 className="w-4 h-4" />
                      Upload verified and probed by FFprobe
                    </div>
                    <h3 className="mt-1 font-display text-base font-semibold text-white truncate">
                      {uploadedProject.originalFilename}
                    </h3>
                  </div>
                  <button
                    onClick={() => {
                      setLocalError(null);
                      uploadManager.resetForNewUpload();
                    }}
                    className="text-xs text-zinc-400 hover:text-white whitespace-nowrap"
                  >
                    Upload different file
                  </button>
                </div>

                {uploadedProject.metadata && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-white/[0.07] text-xs">
                    <div>
                      <div className="text-zinc-500">Duration</div>
                      <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                        {formatDurationHuman(uploadedProject.metadata.duration)}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Resolution</div>
                      <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                        {uploadedProject.metadata.width}×{uploadedProject.metadata.height}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Frame Rate / Codec</div>
                      <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                        {uploadedProject.metadata.fps} FPS · {uploadedProject.metadata.codec.toUpperCase()}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">File Size</div>
                      <div className="mt-0.5 font-mono font-semibold text-white tabular-nums">
                        {formatBytes(uploadedProject.metadata.fileSize)}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
            );
          })()}

          {/* Live Synchronized & Inline-Editable Captions List + One-Click Subtitle Exports (.SRT / .VTT / .TXT / .JSON) */}
          {uploadedProject && (editableSegments.length > 0 || uploadedProject.status === 'ready') && (
            <div className="rounded-xl studio-panel border border-[#10B981]/35 overflow-hidden">
              <div className="p-4 bg-[#09140E] border-b border-[#D4AF37]/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Captions className="w-4 h-4 text-[#F5C451]" />
                    <h3 className="font-display text-sm font-semibold text-white">
                      Generated Time-Synced Captions ({editableSegments.length} phrases)
                    </h3>
                    {savingCaptions && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                        <Loader2 className="w-3 h-3 animate-spin" /> Saving...
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    Click any timestamp to seek playback · Edit caption text or start/end seconds inline before exporting
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {editableSegments.length > 0 && (
                    <div className="inline-flex items-center rounded-lg bg-[#0E1913] border border-[#D4AF37]/25 overflow-hidden mr-1">
                      <button
                        type="button"
                        onClick={() => void handleNudgeAllSegments(-100)}
                        title="Shift all caption timings 0.1s earlier"
                        className="h-8 px-2 font-mono text-[11px] font-semibold text-zinc-200 hover:bg-[#15261D] hover:text-[#F5C451]"
                      >
                        -0.1s
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleNudgeAllSegments(100)}
                        title="Shift all caption timings 0.1s later"
                        className="h-8 px-2 font-mono text-[11px] font-semibold text-zinc-200 hover:bg-[#15261D] hover:text-[#F5C451] border-l border-[#D4AF37]/20"
                      >
                        +0.1s
                      </button>
                    </div>
                  )}
                  {(['srt', 'vtt', 'txt', 'json', 'ass'] as const).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      disabled={editableSegments.length === 0}
                      onClick={() => void handleDownloadCaptionFormat(fmt)}
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-[#0E1913] hover:bg-[#15261D] border border-[#D4AF37]/30 font-mono text-xs font-semibold text-[#F5C451] disabled:opacity-40"
                    >
                      <Download className="w-3 h-3 text-emerald-400" />.{fmt.toUpperCase()}
                    </button>
                  ))}
                  {onNavigate && (
                    <button
                      type="button"
                      onClick={() => {
                        void flushPendingCaptionSave().then(() => onNavigate('captions'));
                      }}
                      className="studio-btn-primary inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold text-white"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#FEF3C7]" />
                      Open Caption Studio
                    </button>
                  )}
                </div>
              </div>

              {editableSegments.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-400">
                  No spoken phrases were detected in this media track. Click &ldquo;Transcribe Audio &amp; Generate Time-Synced Captions&rdquo; to run Gemini transcription.
                </div>
              ) : (
                <div className="max-h-[360px] overflow-y-auto divide-y divide-[#D4AF37]/10">
                  {editableSegments.map((seg, idx) => {
                    const isCurrent = activeCaptionSegment?.id === seg.id;
                    const isEditing = editingSegmentId === seg.id;
                    return (
                      <div
                        key={seg.id}
                        className={`p-3.5 transition-colors flex flex-col sm:flex-row sm:items-center gap-3 ${
                          isCurrent ? 'bg-[#059669]/20 border-l-2 border-l-[#F5C451]' : 'hover:bg-[#0C1711]'
                        }`}
                      >
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => seekMediaTo(seg.start)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#08120C] hover:bg-[#112319] border border-[#D4AF37]/25 font-mono text-[11px] text-[#F5C451] tabular-nums"
                            title="Seek player to this caption"
                          >
                            <Play className="w-2.5 h-2.5 text-emerald-400" />
                            #{idx + 1} · {formatTimestamp(seg.start)}
                          </button>
                          {isEditing ? (
                            <div className="flex items-center gap-1 font-mono text-[11px] text-zinc-400">
                              <input
                                type="number"
                                step={0.1}
                                min={0}
                                value={seg.start}
                                onChange={(e) =>
                                  void handleUpdateSegmentInline(seg.id, { start: Number(e.target.value) })
                                }
                                className="w-16 h-7 px-1.5 rounded bg-[#050A07] border border-[#D4AF37]/35 text-xs text-emerald-300 tabular-nums"
                                aria-label="Start time in seconds"
                              />
                              <span>→</span>
                              <input
                                type="number"
                                step={0.1}
                                min={0}
                                value={seg.end}
                                onChange={(e) =>
                                  void handleUpdateSegmentInline(seg.id, { end: Number(e.target.value) })
                                }
                                className="w-16 h-7 px-1.5 rounded bg-[#050A07] border border-[#D4AF37]/35 text-xs text-emerald-300 tabular-nums"
                                aria-label="End time in seconds"
                              />
                              <span>s</span>
                            </div>
                          ) : (
                            <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                              to {formatTimestamp(seg.end)}
                            </span>
                          )}
                        </div>

                        <div className="flex-1 min-w-0">
                          {isEditing ? (
                            <input
                              type="text"
                              dir={isRtlText(seg.text) ? 'rtl' : 'ltr'}
                              value={seg.text}
                              onChange={(e) =>
                                void handleUpdateSegmentInline(seg.id, { text: e.target.value })
                              }
                              className="w-full h-8 px-2.5 rounded-lg bg-[#050A07] border border-[#10B981]/50 text-xs text-white focus:outline-none"
                            />
                          ) : (
                            <p
                              dir={isRtlText(seg.text) ? 'rtl' : 'ltr'}
                              onClick={() => seekMediaTo(seg.start)}
                              className="cursor-pointer text-sm text-zinc-100 leading-relaxed"
                            >
                              {seg.text}
                            </p>
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() => setEditingSegmentId(isEditing ? null : seg.id)}
                          className="self-end sm:self-center px-2.5 py-1 rounded-md bg-[#0E1913] hover:bg-[#15261D] border border-[#D4AF37]/20 text-[11px] font-medium text-zinc-300 shrink-0"
                        >
                          {isEditing ? 'Done' : 'Edit'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: Workflow Mode & AI Configuration */}
        <div className="xl:col-span-5 p-6 rounded-xl studio-panel space-y-5">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Workflow Mode &amp; Configuration
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Choose your Gemini AI model and decide whether to auto-generate viral short clips or keep your entire original video unchanged with high-end captions.
            </p>
          </div>

          {/* AI Model Selector Dropdown */}
          <AiModelSelector
            value={config.aiModel}
            onChange={(modelId) => {
              setLocalError(null);
              setConfig((c) => ({ ...c, aiModel: modelId }));
            }}
            showDescription
          />

          {/* 2-Card Mode Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() =>
                setConfig((c) => ({
                  ...c,
                  mode: 'auto_clips',
                  aspectRatio: c.aspectRatio === 'original' ? settings.defaultAspectRatio : c.aspectRatio,
                }))
              }
              className={`p-3.5 rounded-xl border text-left transition-colors ${
                processingMode === 'auto_clips'
                  ? 'bg-[#059669]/20 border-[#D4AF37]/70'
                  : 'bg-[#0C1510] border-[#D4AF37]/15 hover:border-[#D4AF37]/35'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Scissors className="w-4 h-4 text-[#F5C451] shrink-0" />
                AI Auto-Clipping
              </div>
              <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                Detect top hooks, reframe, color grade &amp; cut viral clips.
              </p>
            </button>

            <button
              type="button"
              onClick={() =>
                setConfig((c) => ({
                  ...c,
                  mode: 'captions_only',
                  aspectRatio: 'original',
                  captionPresetId:
                    c.captionPresetId === settings.defaultCaptionPresetId
                      ? 'loki-emerald-gold'
                      : c.captionPresetId,
                }))
              }
              className={`p-3.5 rounded-xl border text-left transition-colors ${
                processingMode === 'captions_only'
                  ? 'bg-[#059669]/20 border-[#D4AF37]/70'
                  : 'bg-[#0C1510] border-[#D4AF37]/15 hover:border-[#D4AF37]/35'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Captions className="w-4 h-4 text-[#10B981] shrink-0" />
                Captions Only (Full Video)
              </div>
              <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                Zero video changes · Same original quality · High-end captions.
              </p>
            </button>
          </div>

          {processingMode === 'captions_only' ? (
            <div className="space-y-4">
              <div className="p-3.5 rounded-xl bg-[#071811] border border-[#10B981]/30 space-y-1.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                  <ShieldCheck className="w-4 h-4 text-[#F5C451] shrink-0" />
                  100% Original Video Preserved — Zero Alterations
                </div>
                <p className="text-[11px] text-zinc-300 leading-relaxed">
                  No cutting, no cropping, no zoom/pan, and no color grading. Exports in your video&apos;s exact original resolution, FPS &amp; audio quality — plus instant 0%-re-encode soft-sub MP4, SRT, VTT &amp; ASS files.
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Spoken Language
                </label>
                <select
                  value={config.language}
                  onChange={(e) => setConfig((c) => ({ ...c, language: e.target.value }))}
                  className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                >
                  {SUPPORTED_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code} className="bg-[#0C1510]">
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-2">
                  High-End Caption Style ({CAPTION_PRESETS.length} Studio Presets)
                </label>
                <div className="grid grid-cols-2 gap-2 max-h-[260px] overflow-y-auto pr-1">
                  {CAPTION_PRESETS.map((preset) => {
                    const active = config.captionPresetId === preset.id;
                    const c = preset.config;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setConfig((cfg) => ({ ...cfg, captionPresetId: preset.id }))}
                        className={`p-2.5 rounded-lg border text-left transition-colors ${
                          active
                            ? 'bg-[#059669]/20 border-[#D4AF37]/70'
                            : 'bg-[#0C1510] border-[#D4AF37]/12 hover:border-[#D4AF37]/35'
                        }`}
                      >
                        <div
                          style={{
                            backgroundColor: c.backgroundOpacity > 0.2 ? c.backgroundColor : '#09090D',
                          }}
                          className="h-8 rounded flex items-center justify-center px-1.5 mb-1.5 overflow-hidden"
                        >
                          <span
                            style={{
                              fontFamily: c.fontFamily,
                              fontWeight: c.fontWeight,
                              color: c.textColor,
                              textShadow: c.shadow ? '0 1px 4px rgba(0,0,0,0.9)' : 'none',
                            }}
                            className="text-[11px] tracking-tight truncate"
                          >
                            {c.uppercase ? 'HIGH END ' : 'High end '}
                            <span style={{ color: c.highlightColor }}>
                              {c.uppercase ? 'STYLE' : 'style'}
                            </span>
                          </span>
                        </div>
                        <div className="text-[11px] font-semibold text-white truncate">{preset.name}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Target Clip Duration (Presets + Direct Manual Numeric Input) */}
              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <label className="block text-xs font-medium text-zinc-300">
                    Target Clip Duration (Seconds)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={10}
                      max={600}
                      step={5}
                      value={effectiveClipDuration}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        const clamped = Number.isNaN(raw) ? 30 : Math.max(10, Math.min(600, raw));
                        setDurationPreset('custom');
                        setCustomDurationSec(clamped);
                        setConfig((c) => ({ ...c, targetClipDuration: clamped }));
                      }}
                      aria-label="Manual target clip duration in seconds"
                      className="w-20 h-7 px-2 rounded-md bg-[#070E0A] border border-[#D4AF37]/35 font-mono text-xs text-[#F5C451] text-right tabular-nums focus:outline-none focus:border-[#10B981]"
                    />
                    <span className="font-mono text-[11px] text-zinc-400">sec</span>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { val: '60', label: '1 min (60s)' },
                    { val: '120', label: '2 min (120s)' },
                    { val: '180', label: '3 min (180s)' },
                    { val: '240', label: '4 min (240s)' },
                    { val: '300', label: '5 min (300s)' },
                    { val: 'custom', label: 'Custom Sec' },
                  ].map((opt) => (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => {
                        setDurationPreset(opt.val);
                        if (opt.val !== 'custom') {
                          const num = Number(opt.val);
                          setCustomDurationSec(num);
                          setConfig((c) => ({ ...c, targetClipDuration: num }));
                        }
                      }}
                      className={`h-9 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                        durationPreset === opt.val
                          ? 'bg-[#059669] text-white border border-[#D4AF37]/40'
                          : 'bg-[#0C1510] text-zinc-300 hover:bg-[#132219] border border-[#D4AF37]/12'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Number of Clips (Presets + Direct Manual Numeric Input) */}
              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <label className="block text-xs font-medium text-zinc-300">
                    Number of Clips to Generate (0 = Auto Max)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={0}
                      max={30}
                      step={1}
                      value={config.clipCount}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        const clamped = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(30, Math.round(raw)));
                        setConfig((c) => ({ ...c, clipCount: clamped }));
                      }}
                      aria-label="Manual number of clips to generate"
                      className="w-20 h-7 px-2 rounded-md bg-[#070E0A] border border-[#D4AF37]/35 font-mono text-xs text-[#F5C451] text-right tabular-nums focus:outline-none focus:border-[#10B981]"
                    />
                    <span className="font-mono text-[11px] text-zinc-400">clips</span>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { val: 5, label: '5 clips' },
                    { val: 10, label: '10 clips' },
                    { val: 15, label: '15 clips' },
                    { val: 20, label: '20 clips' },
                    { val: 30, label: '30 clips' },
                    { val: 0, label: 'Auto (0)' },
                  ].map((opt) => (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => setConfig((c) => ({ ...c, clipCount: opt.val }))}
                      className={`h-9 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                        config.clipCount === opt.val
                          ? 'bg-[#059669] text-white border border-[#D4AF37]/40'
                          : 'bg-[#0C1510] text-zinc-300 hover:bg-[#132219] border border-[#D4AF37]/12'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Language & Aspect Ratio */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Spoken Language
                  </label>
                  <select
                    value={config.language}
                    onChange={(e) => setConfig((c) => ({ ...c, language: e.target.value }))}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    {SUPPORTED_LANGUAGES.map((l) => (
                      <option key={l.code} value={l.code} className="bg-[#0C1510]">
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Output Aspect Ratio
                  </label>
                  <select
                    value={config.aspectRatio}
                    onChange={(e) =>
                      setConfig((c) => ({ ...c, aspectRatio: e.target.value as AspectRatio }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    <option value="9:16" className="bg-[#0C1510]">9:16 — Shorts / Reels / TikTok</option>
                    <option value="16:9" className="bg-[#0C1510]">16:9 — YouTube Landscape</option>
                    <option value="1:1" className="bg-[#0C1510]">1:1 — Square Social</option>
                    <option value="4:5" className="bg-[#0C1510]">4:5 — Instagram Portrait</option>
                    <option value="4:3" className="bg-[#0C1510]">4:3 — Traditional</option>
                    <option value="original" className="bg-[#0C1510]">Original Source Aspect Ratio</option>
                  </select>
                </div>
              </div>

              {/* Framing, Caption Preset, Visual Style, Motion Intensity */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Reframing Mode
                  </label>
                  <select
                    value={config.framingMode}
                    onChange={(e) =>
                      setConfig((c) => ({ ...c, framingMode: e.target.value as FramingMode }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    <option value="ai_auto" className="bg-[#0C1510]">AI Auto Reframe</option>
                    <option value="face_track" className="bg-[#0C1510]">Face Tracking</option>
                    <option value="manual" className="bg-[#0C1510]">Manual Crop</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Caption Preset
                  </label>
                  <select
                    value={config.captionPresetId}
                    onChange={(e) => setConfig((c) => ({ ...c, captionPresetId: e.target.value }))}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    {CAPTION_PRESETS.map((p) => (
                      <option key={p.id} value={p.id} className="bg-[#0C1510]">
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Visual Style
                  </label>
                  <select
                    value={config.stylePresetId}
                    onChange={(e) => setConfig((c) => ({ ...c, stylePresetId: e.target.value }))}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    {VISUAL_STYLE_PRESETS.map((s) => (
                      <option key={s.id} value={s.id} className="bg-[#0C1510]">
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Motion Graphics Intensity
                  </label>
                  <select
                    value={config.motionIntensity}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        motionIntensity: e.target.value as MotionIntensity,
                      }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
                  >
                    <option value="minimal" className="bg-[#0C1510]">Minimal</option>
                    <option value="balanced" className="bg-[#0C1510]">Balanced</option>
                    <option value="dynamic" className="bg-[#0C1510]">Dynamic</option>
                  </select>
                </div>
              </div>
            </>
          )}

          <div className="pt-2 space-y-3">
            <label className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/15 cursor-pointer">
              <span className="text-xs text-zinc-300">
                {processingMode === 'captions_only'
                  ? 'Auto-start high-end caption generation when upload finishes'
                  : 'Auto-start AI analysis & clip generation when upload finishes'}
              </span>
              <input
                type="checkbox"
                checked={uploadState.autoAnalyze}
                onChange={(e) => uploadManager.setAutoAnalyze(e.target.checked)}
                className="w-4 h-4 accent-[#10B981] rounded cursor-pointer shrink-0"
              />
            </label>

            <button
              onClick={() => void handleAnalyze()}
              disabled={!uploadedProject || startingAnalysis}
              className="w-full studio-btn-primary h-11 px-5 rounded-xl disabled:opacity-40 disabled:cursor-not-allowed text-sm font-semibold text-white inline-flex items-center justify-center gap-2"
            >
              {startingAnalysis ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isUploadedAudio || processingMode === 'captions_only' ? (
                <Captions className="w-4 h-4 text-[#FEF3C7]" />
              ) : (
                <Cpu className="w-4 h-4 text-[#FEF3C7]" />
              )}
              {startingAnalysis
                ? isUploadedAudio
                  ? 'Transcribing audio & syncing timestamps...'
                  : processingMode === 'captions_only'
                    ? 'Starting Caption Engine...'
                    : 'Starting AI Pipeline...'
                : uploadedProject?.status === 'analyzing'
                  ? 'View Live Processing'
                  : isUploadedAudio
                    ? 'Transcribe Audio & Generate Time-Synced Captions'
                    : processingMode === 'captions_only'
                      ? 'Generate High-End Captions (Original Quality)'
                      : 'Analyze Video & Generate Clips'}
            </button>
          </div>
        </div>
      </div>

      {/* Direct Transcript File (.SRT / .VTT / .TXT) -> Animated Chroma Green Screen Captions Generator */}
      <div className="p-6 rounded-2xl studio-panel border border-[#22C55E]/35 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-2 px-2.5 py-0.5 rounded-md bg-[#22C55E]/15 border border-[#22C55E]/40 text-[11px] font-semibold text-[#4ADE80]">
              <Waves className="w-3.5 h-3.5 text-[#F5C451]" />
              NO VIDEO UPLOAD REQUIRED · TRANSCRIPT TO ANIMATED CAPTIONS MP4
            </div>
            <h2 className="font-display text-lg font-bold text-white">
              Transcript File to Animated Captions Generator (.SRT / .VTT / .TXT → Chroma Green Screen MP4)
            </h2>
            <p className="text-xs text-zinc-400">
              Upload any transcript file (<span className="text-zinc-200 font-mono">.srt, .vtt, .txt, .ass, .json</span>) or paste your script in{' '}
              <span className="text-[#F5C451] font-medium">Hinglish, Roman Urdu, Urdu (اردو), or English</span> to generate animated captions (Waving Flow, Bounce, Karaoke, Pop) and download as a Chroma Green Screen MP4.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={transcriptFileInputRef}
              type="file"
              accept=".srt,.vtt,.txt,.ass,.ssa,.json,text/plain,text/vtt,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleLoadTranscriptFile(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => transcriptFileInputRef.current?.click()}
              className="inline-flex items-center gap-2 h-9 px-3.5 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/30 text-xs font-semibold text-white"
            >
              <FileText className="w-3.5 h-3.5 text-[#F5C451]" />
              {transcriptFilename ? `Loaded: ${transcriptFilename}` : 'Upload Transcript File (.SRT / .VTT / .TXT)'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 space-y-2">
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span className="font-medium">
                Transcript Text (Supports SRT timestamps, <code className="text-[#F5C451]">[00:01 - 00:04]</code>, or plain lines in Hinglish / Roman Urdu / اردو)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setTranscriptLanguage('hinglish');
                    setTranscriptTitle('Hinglish Creator Captions');
                    setTranscriptContent(
                      [
                        '[0.0 - 2.6] Aaj hum baat karenge kaise aap apne videos ke liye',
                        '[2.6 - 5.4] high-end animated captions generate kar sakte hain!',
                        '[5.4 - 8.2] Sirf transcript file upload karo aur green screen MP4 download karo.',
                      ].join('\n')
                    );
                  }}
                  className="px-2 py-0.5 rounded bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/20 text-[10px] text-emerald-300"
                >
                  Sample Hinglish
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTranscriptLanguage('roman_ur');
                    setTranscriptTitle('Roman Urdu Studio Captions');
                    setTranscriptContent(
                      [
                        '[0.0 - 2.8] Agar aap ne sirf transcript se animated captions banani hain,',
                        '[2.8 - 5.6] toh SkaDoosh mein apni file upload karein ya text paste karein',
                        '[5.6 - 8.5] aur chroma green screen MP4 kisi bhi editor mein use karein!',
                      ].join('\n')
                    );
                  }}
                  className="px-2 py-0.5 rounded bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/20 text-[10px] text-[#F5C451]"
                >
                  Sample Roman Urdu
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTranscriptLanguage('ur');
                    setTranscriptTitle('Urdu Nastaliq Captions');
                    setTranscriptContent(
                      [
                        '[0.0 - 3.0] اب آپ صرف ٹرانسکرپٹ فائل دے کر شاندار اینیمیٹڈ کیپشنز بنا سکتے ہیں',
                        '[3.0 - 6.2] اور کروما گرین اسکرین ایم پی فور ڈاؤن لوڈ کر کے کسی بھی سافٹ ویئر میں استعمال کریں۔',
                      ].join('\n')
                    );
                  }}
                  className="px-2 py-0.5 rounded bg-[#0C1510] hover:bg-[#132219] border border-[#D4AF37]/20 text-[10px] text-zinc-200"
                >
                  Sample اردو
                </button>
              </div>
            </div>
            <textarea
              rows={5}
              value={transcriptContent}
              onChange={(e) => setTranscriptContent(e.target.value)}
              placeholder={`Paste your .SRT, .VTT, timestamped lines, or plain script here...\nExample (Roman Urdu / Hinglish):\n[0.0 - 2.8] Aaj ki video mein hum dekhenge high-end waving captions\n[2.8 - 5.6] jo aap ke voiceover ke saath bilkul sync kaam karti hain!`}
              className="w-full p-3 rounded-xl bg-[#08100C] border border-[#D4AF37]/20 text-xs text-white font-mono leading-relaxed focus:outline-none focus:border-[#10B981]"
            />
          </div>

          <div className="lg:col-span-5 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-zinc-300 mb-1">Language / Script</label>
                <select
                  value={transcriptLanguage}
                  onChange={(e) => setTranscriptLanguage(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white"
                >
                  {SUPPORTED_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code} className="bg-[#0C1510]">
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs text-zinc-300 mb-1">Caption Animation</label>
                <select
                  value={transcriptAnimation}
                  onChange={(e) => setTranscriptAnimation(e.target.value as CaptionAnimation)}
                  className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white"
                >
                  <option value="wave" className="bg-[#0C1510]">Waving Flow (Sinusoidal Wave)</option>
                  <option value="bounce" className="bg-[#0C1510]">Elastic Bounce</option>
                  <option value="pop" className="bg-[#0C1510]">Creator Pop Spring</option>
                  <option value="karaoke" className="bg-[#0C1510]">Karaoke Word Sweep</option>
                  <option value="typewriter" className="bg-[#0C1510]">Typewriter Reveal</option>
                  <option value="neon_pulse" className="bg-[#0C1510]">Neon Pulse Halo</option>
                  <option value="glow" className="bg-[#0C1510]">Radiant Glow</option>
                  <option value="shake" className="bg-[#0C1510]">Hype Shake</option>
                  <option value="flip" className="bg-[#0C1510]">3D Flip In</option>
                  <option value="slide" className="bg-[#0C1510]">Slide Up</option>
                  <option value="fade" className="bg-[#0C1510]">Smooth Fade</option>
                </select>
              </div>

              <div>
                <label className="block text-xs text-zinc-300 mb-1">Studio Style Preset</label>
                <select
                  value={transcriptPresetId}
                  onChange={(e) => setTranscriptPresetId(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white"
                >
                  {CAPTION_PRESETS.map((p) => (
                    <option key={p.id} value={p.id} className="bg-[#0C1510]">
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs text-zinc-300 mb-1">Canvas Aspect Ratio</label>
                <select
                  value={transcriptAspectRatio}
                  onChange={(e) =>
                    setTranscriptAspectRatio(e.target.value as '9:16' | '16:9' | '1:1' | '4:5')
                  }
                  className="w-full h-9 px-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20 text-xs text-white"
                >
                  <option value="9:16" className="bg-[#0C1510]">9:16 Vertical (1080×1920)</option>
                  <option value="16:9" className="bg-[#0C1510]">16:9 Landscape (1920×1080)</option>
                  <option value="1:1" className="bg-[#0C1510]">1:1 Square (1080×1080)</option>
                  <option value="4:5" className="bg-[#0C1510]">4:5 Portrait (1080×1350)</option>
                </select>
              </div>

              <div className="sm:col-span-2 flex items-center justify-between gap-2 p-2.5 rounded-lg bg-[#0C1510] border border-[#D4AF37]/20">
                <span className="text-xs text-zinc-300">
                  Target Video Duration (for untimestamped plain text)
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={4}
                    max={3600}
                    step={1}
                    value={transcriptDurationSec}
                    onChange={(e) => {
                      const raw = Number(e.target.value);
                      setTranscriptDurationSec(Number.isNaN(raw) ? 30 : Math.max(4, Math.min(3600, raw)));
                    }}
                    className="w-20 h-7 px-2 rounded bg-[#070E0A] border border-[#D4AF37]/30 font-mono text-xs text-[#F5C451] text-right tabular-nums"
                  />
                  <span className="font-mono text-[11px] text-zinc-400">sec</span>
                </div>
              </div>
            </div>

            <div className="pt-1 flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                disabled={creatingTranscriptStudio || downloadingDirectChroma}
                onClick={() => void handleOpenTranscriptInCaptionStudio(false)}
                className="flex-1 studio-btn-primary h-10 px-4 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {creatingTranscriptStudio ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Sparkles className="w-4 h-4 text-[#FEF3C7]" />
                )}
                {creatingTranscriptStudio ? 'Building Animated Captions...' : 'Preview & Customize in Caption Studio'}
              </button>

              <button
                type="button"
                disabled={creatingTranscriptStudio || downloadingDirectChroma}
                onClick={() => void handleOpenTranscriptInCaptionStudio(true)}
                className="flex-1 h-10 px-4 rounded-xl bg-gradient-to-r from-[#15803D] via-[#16A34A] to-[#059669] hover:brightness-110 border border-[#4ADE80]/50 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 shadow-md disabled:opacity-50"
              >
                {downloadingDirectChroma ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4 text-[#FEF3C7]" />
                )}
                {downloadingDirectChroma ? 'Rendering Chroma MP4...' : 'Generate & Download Chroma MP4'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
