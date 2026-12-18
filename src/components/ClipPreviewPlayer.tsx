import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  RotateCcw,
  Move,
  Maximize2,
  Minimize2,
  Maximize,
  Eye,
  Film,
  Sparkles,
  Loader2,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  AudioWaveform,
  Repeat,
  Edit3,
  Check,
  X,
  Clock,
  Sliders,
  Music,
  ZoomIn,
  ZoomOut,
  Magnet,
  Scissors,
  Merge,
  Trash2,
} from 'lucide-react';
import type {
  AspectRatio,
  ClipRecord,
  MusicTrack,
  ProjectRecord,
  TranscriptSegment,
} from '../../shared/types.ts';
import { getCanvasFontStack, isAudioProject } from '../../shared/presets.ts';
import {
  clampSegmentWords,
  getActiveWordGroupAtTime,
  getCanonicalClipSegments,
  mergeSegmentWithNext,
  nudgeSegments,
  rebuildSegmentWordsWeighted,
  splitSegmentAtTime,
} from '../../shared/captionSync.ts';
import { api } from '../lib/api.ts';
import {
  buildCssFilterFromGrading,
  formatTimecode,
  getAspectRatioNumeric,
  isRtlText,
} from '../lib/format.ts';

interface ClipPreviewPlayerProps {
  project: ProjectRecord;
  clip: ClipRecord;
  musicTracks?: MusicTrack[];
  currentTime?: number; // clip-relative seconds (controlled optional)
  onTimeUpdate?: (clipRelativeSeconds: number) => void;
  onManualFocalChange?: (x: number, y: number) => void;
  onAspectRatioChange?: (nextAspectRatio: AspectRatio, fitMode?: 'contain' | 'cover') => void;
  onQuickRenderH264Preview?: () => Promise<void> | void;
  onCaptionPositionChange?: (
    horizontalOffset: number,
    verticalOffset: number,
    position: 'top' | 'middle' | 'bottom'
  ) => void;
  onSegmentsChange?: (nextSegments: TranscriptSegment[]) => void;
  onResyncAudio?: () => Promise<void> | void;
  enableLiveCaptionAdjust?: boolean;
  maxHeightClass?: string;
  showControls?: boolean;
  showAspectRatioToolbar?: boolean;
  previewRendered?: boolean;
  chromaPreviewColor?: string | null;
}

const REVIEW_ASPECT_OPTIONS: Array<{ id: AspectRatio; label: string; short: string }> = [
  { id: 'original', label: 'Original Source Size', short: 'Original' },
  { id: '9:16', label: '9:16 Vertical (Reels / Shorts)', short: '9:16' },
  { id: '16:9', label: '16:9 Horizontal (YouTube)', short: '16:9' },
  { id: '1:1', label: '1:1 Square', short: '1:1' },
  { id: '4:5', label: '4:5 Portrait', short: '4:5' },
];

export function ClipPreviewPlayer({
  project,
  clip,
  musicTracks = [],
  currentTime: externalTime,
  onTimeUpdate,
  onManualFocalChange,
  onAspectRatioChange,
  onQuickRenderH264Preview,
  onCaptionPositionChange,
  onSegmentsChange,
  onResyncAudio,
  enableLiveCaptionAdjust = false,
  maxHeightClass = 'max-h-[540px]',
  showControls = true,
  showAspectRatioToolbar = true,
  previewRendered = false,
  chromaPreviewColor = null,
}: ClipPreviewPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const waveformTrackRef = useRef<HTMLDivElement | null>(null);
  const wordLaneRef = useRef<HTMLDivElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [relTime, setRelTime] = useState(0);
  const [isDraggingCrop, setIsDraggingCrop] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [localProxyUrl, setLocalProxyUrl] = useState<string | undefined>(undefined);
  const [localRenderedUrl, setLocalRenderedUrl] = useState<string | undefined>(undefined);
  const [localRenderStatus, setLocalRenderStatus] = useState<ClipRecord['renderStatus']>(undefined);
  const [localRenderProgress, setLocalRenderProgress] = useState<number | undefined>(undefined);
  const [localRenderDetail, setLocalRenderDetail] = useState<string | undefined>(undefined);
  const [proxyRepairing, setProxyRepairing] = useState(false);
  const [quickRenderingMp4, setQuickRenderingMp4] = useState(false);

  // Live On-Screen Caption Drag & Inline Edit State
  const [isDraggingCaptionOnScreen, setIsDraggingCaptionOnScreen] = useState(false);
  const [editingOnScreenSegId, setEditingOnScreenSegId] = useState<string | null>(null);
  const [editingOnScreenText, setEditingOnScreenText] = useState<string>('');

  // Live Audio Waveform & Caption Sync Timeline State
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);
  const [speechIslands, setSpeechIslands] = useState<Array<{ start: number; end: number }>>([]);
  const [loadingWaveform, setLoadingWaveform] = useState(false);
  const [selectedSyncSegId, setSelectedSyncSegId] = useState<string | null>(null);
  const [loopActiveLine, setLoopActiveLine] = useState(false);
  const [shiftScope, setShiftScope] = useState<'active' | 'ripple' | 'all'>('active');
  const [customShiftMs, setCustomShiftMs] = useState<number>(50);
  const [resyncingLive, setResyncingLive] = useState(false);
  const [showLiveSyncDock, setShowLiveSyncDock] = useState<boolean>(true);
  const [showTeleprompterView, setShowTeleprompterView] = useState<boolean>(true);
  const [timelineZoom, setTimelineZoom] = useState<number>(1);
  const [timelineExpanded, setTimelineExpanded] = useState<boolean>(false);
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const isAudioMode = isAudioProject(project);
  const [timelineDragState, setTimelineDragState] = useState<{
    segId: string;
    mode: 'start' | 'end' | 'move';
    initialClientX: number;
    initialStart: number;
    initialEnd: number;
  } | null>(null);
  const [wordBoundaryDrag, setWordBoundaryDrag] = useState<{
    segId: string;
    wordIdx: number; // boundary between wordIdx and wordIdx + 1
    initialClientX: number;
    initialBoundaryTime: number;
  } | null>(null);

  // Interactive Review Aspect Ratio override (defaults to clip's configured aspect ratio, or 'original' when preserving original video)
  const defaultClipAspect: AspectRatio = useMemo(() => {
    if (clip.preserveOriginalVideo || clip.isFullVideoCaption || clip.framing.aspectRatio === 'original') {
      return 'original';
    }
    return clip.framing.aspectRatio || 'original';
  }, [clip.preserveOriginalVideo, clip.isFullVideoCaption, clip.framing.aspectRatio]);

  const [reviewAspectRatio, setReviewAspectRatio] = useState<AspectRatio>(defaultClipAspect);
  // 'contain' = Full Frame (Fit with blurred/cinema backdrop so vertical 9:16 inside 16:9 shows full video without cutting heads),
  // 'cover' = Smart Crop / Fill frame
  const [reviewFitMode, setReviewFitMode] = useState<'contain' | 'cover'>(() =>
    clip.preserveOriginalVideo || clip.isFullVideoCaption || clip.framing.aspectRatio === 'original'
      ? 'contain'
      : clip.motionGraphics.backgroundBlur
        ? 'contain'
        : 'cover'
  );
  // Allow user to toggle between Live Interactive Caption Review and H.264 MP4 Preview Rendered verification
  const [verifyRenderedMp4, setVerifyRenderedMp4] = useState<boolean>(false);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 340,
    height: 540,
  });

  useEffect(() => {
    setReviewAspectRatio(defaultClipAspect);
    setReviewFitMode(
      clip.preserveOriginalVideo || clip.isFullVideoCaption || clip.framing.aspectRatio === 'original'
        ? 'contain'
        : clip.motionGraphics.backgroundBlur
          ? 'contain'
          : 'cover'
    );
  }, [clip.id, defaultClipAspect, clip.preserveOriginalVideo, clip.isFullVideoCaption, clip.motionGraphics.backgroundBlur]);

  useEffect(() => {
    setLocalProxyUrl(undefined);
  }, [project.id, project.sourceUrl]);

  useEffect(() => {
    setLocalRenderedUrl(clip.renderedVideoUrl);
    setLocalRenderStatus(clip.renderStatus);
    setLocalRenderDetail(clip.renderStageDetail);
  }, [clip.id, clip.renderedVideoUrl, clip.renderStatus, clip.renderStageDetail]);

  // Automatically switch back to Live 1:1 interactive preview whenever the user modifies caption style or segments
  // so they immediately see their live caption adjustments rather than a previously cached H.264 MP4 stream
  const styleSignature = useMemo(
    () => JSON.stringify({ cs: clip.captionStyle, segCount: clip.customSegments?.length ?? 0, firstText: clip.customSegments?.[0]?.text ?? '' }),
    [clip.captionStyle, clip.customSegments]
  );
  useEffect(() => {
    if (!quickRenderingMp4 && verifyRenderedMp4) {
      setVerifyRenderedMp4(false);
    }
  }, [styleSignature]);

  // Measure actual preview DOM canvas dimensions via ResizeObserver so caption font size, stroke, padding,
  // and vertical MarginV match the FFmpeg ASS renderer (server/renderer.ts -> generateAssSubtitles) 1:1!
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 20) {
        setCanvasSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [reviewAspectRatio]);

  const clipDuration = Math.max(0.5, clip.endTime - clip.startTime);
  const isNativeOriginalView = reviewAspectRatio === 'original';
  const preserveOriginal = Boolean(
    isNativeOriginalView &&
      (clip.preserveOriginalVideo || clip.isFullVideoCaption || clip.framing.aspectRatio === 'original')
  );

  const srcWidth = project.metadata?.width && project.metadata.width >= 64 ? project.metadata.width : 1920;
  const srcHeight = project.metadata?.height && project.metadata.height >= 64 ? project.metadata.height : 1080;

  const ratio = getAspectRatioNumeric(reviewAspectRatio, srcWidth, srcHeight);
  const effectiveRenderedUrl = localRenderedUrl || clip.renderedVideoUrl;
  const effectiveRenderStatus = localRenderStatus || clip.renderStatus;
  const isCurrentlyRenderingMp4 =
    quickRenderingMp4 ||
    effectiveRenderStatus === 'queued' ||
    effectiveRenderStatus === 'rendering' ||
    effectiveRenderStatus === 'validating' ||
    effectiveRenderStatus === 'saving';

  const showingRendered = Boolean((previewRendered || verifyRenderedMp4) && effectiveRenderedUrl);
  const effectiveSourceUrl = localProxyUrl || (isAudioMode ? project.audioUrl || project.sourceUrl : project.sourceUrl);
  const videoSrc = showingRendered ? effectiveRenderedUrl : effectiveSourceUrl;

  useEffect(() => {
    setMediaError(false);
  }, [videoSrc]);

  // Keep playbackRate synced to <video> and background <video>
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
    if (bgVideoRef.current) bgVideoRef.current.playbackRate = playbackRate;
  }, [playbackRate, videoSrc]);

  // Automatically trigger or poll universal H.264 browser preview transcoding if sourceUrl is missing or failed to decode
  const triggerH264BrowserPreviewRepair = async (force = true) => {
    if (proxyRepairing || !project.id || isAudioMode) return;
    setProxyRepairing(true);
    try {
      const res = await api.ensureBrowserPreview(project.id, force);
      if (res.sourceUrl) {
        setLocalProxyUrl(res.sourceUrl);
        setMediaError(false);
      }
    } catch {
      // ignore
    } finally {
      setProxyRepairing(false);
    }
  };

  useEffect(() => {
    if (!isAudioMode && !showingRendered && (!effectiveSourceUrl || project.browserProxyStatus === 'transcoding')) {
      const timer = setInterval(async () => {
        try {
          const res = await api.ensureBrowserPreview(project.id, false);
          if (res.sourceUrl && res.browserProxyStatus === 'ready') {
            setLocalProxyUrl(res.sourceUrl);
            setMediaError(false);
          }
        } catch {
          // ignore
        }
      }, 2000);
      return () => clearInterval(timer);
    }
  }, [isAudioMode, project.id, effectiveSourceUrl, project.browserProxyStatus, showingRendered]);

  // Poll project & export job status whenever an H.264 MP4 preview render is running so the player switches immediately when ready
  useEffect(() => {
    if (!isCurrentlyRenderingMp4 && !(verifyRenderedMp4 && !effectiveRenderedUrl)) return;
    let active = true;
    const poll = async () => {
      try {
        const [freshProj, exportsList] = await Promise.all([
          api.getProject(project.id),
          api.getExports(project.id),
        ]);
        if (!active) return;
        const freshClip = freshProj.clips.find((c) => c.id === clip.id);
        const clipJobs = exportsList.filter((j) => j.clipId === clip.id);
        const latestJob = clipJobs[0];
        if (latestJob) {
          setLocalRenderProgress(latestJob.progress);
          setLocalRenderDetail(latestJob.stageDetail);
        }
        if (freshClip) {
          setLocalRenderStatus(freshClip.renderStatus);
          if (freshClip.renderStageDetail) setLocalRenderDetail(freshClip.renderStageDetail);
          if (freshClip.renderedVideoUrl && freshClip.renderStatus === 'export_ready') {
            const bustUrl = freshClip.renderedVideoUrl.includes('?')
              ? `${freshClip.renderedVideoUrl}&r=${Date.now()}`
              : `${freshClip.renderedVideoUrl}?r=${Date.now()}`;
            setLocalRenderedUrl(bustUrl);
            setQuickRenderingMp4(false);
            setMediaError(false);
          } else if (freshClip.renderStatus === 'failed') {
            setQuickRenderingMp4(false);
          }
        }
      } catch {
        // ignore transient poll errors
      }
    };
    const interval = setInterval(() => void poll(), 1400);
    void poll();
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [isCurrentlyRenderingMp4, verifyRenderedMp4, effectiveRenderedUrl, project.id, clip.id]);

  const handleQuickRenderH264Mp4 = async () => {
    if (isCurrentlyRenderingMp4) return;
    setQuickRenderingMp4(true);
    setLocalRenderStatus('rendering');
    setLocalRenderProgress(4);
    setLocalRenderDetail('Rendering H.264 MP4 preview with burned-in captions...');
    setVerifyRenderedMp4(true);
    try {
      if (onQuickRenderH264Preview) {
        await onQuickRenderH264Preview();
      } else {
        await api.exportClip(project.id, clip.id, {
          resolution: clip.preserveOriginalVideo || clip.isFullVideoCaption ? 'original' : '1080p',
          codec: 'h264',
          fps: clip.preserveOriginalVideo || clip.isFullVideoCaption ? 'original' : 30,
          quality: 'excellent',
          embedCaptions: true,
          includeMusic: !clip.preserveOriginalVideo && !clip.isFullVideoCaption,
        });
      }
    } catch {
      setQuickRenderingMp4(false);
    }
  };

  const activeMusicTrack = useMemo(
    () => musicTracks.find((t) => t.id === clip.audioMix.musicTrackId) ?? null,
    [musicTracks, clip.audioMix.musicTrackId]
  );

  // Sync external seeks into the HTML5 video element
  useEffect(() => {
    if (typeof externalTime !== 'number') return;
    const vid = videoRef.current;
    if (!vid) return;
    const target = showingRendered ? externalTime : clip.startTime + externalTime;
    if (Math.abs(vid.currentTime - target) > 0.22) {
      vid.currentTime = target;
      if (bgVideoRef.current) bgVideoRef.current.currentTime = target;
      setRelTime(Math.max(0, Math.min(clipDuration, externalTime)));
    }
  }, [externalTime, clip.startTime, clipDuration, showingRendered]);

  // Reset playhead to clip start when clip ID or trim start changes
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    const initial = showingRendered ? 0 : clip.startTime;
    if (vid.readyState >= 1) {
      vid.currentTime = initial;
    }
    setRelTime(0);
    setIsPlaying(false);
    vid.pause();
    audioRef.current?.pause();
  }, [clip.id, clip.startTime, showingRendered]);

  // Keep audio volumes synced
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = isMuted;
      videoRef.current.volume = Math.max(0, Math.min(1, clip.audioMix.originalVolume));
    }
    if (audioRef.current) {
      audioRef.current.muted = isMuted;
      const duckFactor = clip.audioMix.autoDucking ? 0.65 : 1;
      audioRef.current.volume = Math.max(0, Math.min(1, clip.audioMix.musicVolume * duckFactor));
    }
  }, [isMuted, clip.audioMix.originalVolume, clip.audioMix.musicVolume, clip.audioMix.autoDucking]);

  const togglePlay = useCallback(async () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      if (!showingRendered && (vid.currentTime < clip.startTime || vid.currentTime >= clip.endTime - 0.1)) {
        vid.currentTime = clip.startTime;
      }
      try {
        await vid.play();
        if (bgVideoRef.current) {
          bgVideoRef.current.currentTime = vid.currentTime;
          void bgVideoRef.current.play().catch(() => {});
        }
        if (audioRef.current && activeMusicTrack && !showingRendered) {
          audioRef.current.currentTime = relTime % Math.max(1, activeMusicTrack.duration);
          void audioRef.current.play().catch(() => {});
        }
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    } else {
      vid.pause();
      bgVideoRef.current?.pause();
      audioRef.current?.pause();
      setIsPlaying(false);
    }
  }, [showingRendered, clip.startTime, clip.endTime, activeMusicTrack, relTime]);

  const handleRestart = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const target = showingRendered ? 0 : clip.startTime;
    vid.currentTime = target;
    if (bgVideoRef.current) bgVideoRef.current.currentTime = target;
    if (audioRef.current) audioRef.current.currentTime = 0;
    setRelTime(0);
    onTimeUpdate?.(0);
  };

  const handleVideoTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (showingRendered) {
      const t = vid.currentTime;
      setRelTime(t);
      onTimeUpdate?.(t);
      return;
    }
    if (vid.currentTime >= clip.endTime) {
      vid.currentTime = clip.startTime;
      if (bgVideoRef.current) bgVideoRef.current.currentTime = clip.startTime;
      if (audioRef.current) audioRef.current.currentTime = 0;
      setRelTime(0);
      onTimeUpdate?.(0);
      return;
    }
    const r = Math.max(0, vid.currentTime - clip.startTime);
    setRelTime(r);
    onTimeUpdate?.(r);
  };

  // Canonical segments belonging to this clip (1:1 Single Source of Truth across preview, subtitle export & burn-in)
  const clipSegments: TranscriptSegment[] = useMemo(
    () => getCanonicalClipSegments(project, clip),
    [project, clip]
  );

  // Compute active caption chunk + active word for live synchronized preview (60fps audio-locked, 1:1 with ASS & Canvas export)
  const activeCaptionGroup = useMemo(
    () => getActiveWordGroupAtTime(clipSegments, clip.captionStyle, clip.startTime, relTime),
    [clip.captionStyle, clip.startTime, clipSegments, relTime]
  );

  // Currently focused caption segment for live adjustment (either active under playhead or explicitly clicked)
  const focusedSyncSegment = useMemo(() => {
    if (clipSegments.length === 0) return null;
    if (activeCaptionGroup?.segment) return activeCaptionGroup.segment;
    if (selectedSyncSegId) {
      const hit = clipSegments.find((s) => s.id === selectedSyncSegId);
      if (hit) return hit;
    }
    const absNow = clip.startTime + relTime;
    let closest = clipSegments[0];
    let bestDist = Infinity;
    for (const s of clipSegments) {
      const dist =
        absNow >= s.start && absNow <= s.end
          ? 0
          : Math.min(Math.abs(absNow - s.start), Math.abs(absNow - s.end));
      if (dist < bestDist) {
        bestDist = dist;
        closest = s;
      }
    }
    return closest;
  }, [clipSegments, activeCaptionGroup, selectedSyncSegId, clip.startTime, relTime]);

  // High-precision 60fps requestAnimationFrame playhead tracker while playing (with Active Line Loop support)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused) {
        if (showingRendered) {
          setRelTime(vid.currentTime);
        } else if (loopActiveLine && focusedSyncSegment) {
          const loopStart = Math.max(clip.startTime, focusedSyncSegment.start - 0.12);
          const loopEnd = Math.min(clip.endTime, focusedSyncSegment.end + 0.15);
          if (vid.currentTime >= loopEnd || vid.currentTime < loopStart - 0.25) {
            vid.currentTime = loopStart;
            if (bgVideoRef.current) bgVideoRef.current.currentTime = loopStart;
          }
          setRelTime(Math.max(0, vid.currentTime - clip.startTime));
        } else if (vid.currentTime >= clip.endTime) {
          vid.currentTime = clip.startTime;
          if (bgVideoRef.current) bgVideoRef.current.currentTime = clip.startTime;
          if (audioRef.current) audioRef.current.currentTime = 0;
          setRelTime(0);
        } else {
          setRelTime(Math.max(0, vid.currentTime - clip.startTime));
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, showingRendered, clip.startTime, clip.endTime, loopActiveLine, focusedSyncSegment]);

  // Compute active focal coordinates (AI Auto / Face Tracking / Manual)
  const focalPoint = useMemo(() => {
    if (clip.framing.mode === 'manual') {
      return { x: clip.framing.manualX, y: clip.framing.manualY };
    }
    const kfs = clip.framing.focalKeyframes;
    if (kfs.length === 0) {
      return { x: clip.framing.manualX ?? 0.5, y: clip.framing.manualY ?? 0.45 };
    }
    if (clip.framing.mode === 'ai_auto' || kfs.length === 1) {
      const avgX = kfs.reduce((a, b) => a + b.x, 0) / kfs.length;
      const avgY = kfs.reduce((a, b) => a + b.y, 0) / kfs.length;
      return { x: avgX, y: avgY };
    }
    const sorted = [...kfs].sort((a, b) => a.time - b.time);
    let prev = sorted[0];
    let next = sorted[sorted.length - 1];
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].time <= relTime) prev = sorted[i];
      if (sorted[i].time >= relTime) {
        next = sorted[i];
        break;
      }
    }
    if (prev.time === next.time) return { x: prev.x, y: prev.y };
    const ratioT = Math.max(0, Math.min(1, (relTime - prev.time) / (next.time - prev.time)));
    return {
      x: prev.x + (next.x - prev.x) * ratioT,
      y: prev.y + (next.y - prev.y) * ratioT,
    };
  }, [clip.framing, relTime]);

  const canInteractiveAdjustCaptions = Boolean(
    enableLiveCaptionAdjust || onSegmentsChange || onCaptionPositionChange
  );

  // Load High-Resolution Clip Audio Waveform Peaks & Speech Islands for the Live Audio-Caption Sync Bar
  const loadClipAudioWaveform = useCallback(async () => {
    if (!project.id || !clip.id || !canInteractiveAdjustCaptions) return;
    setLoadingWaveform(true);
    try {
      const res = await api.getClipWaveform(project.id, clip.id, 140);
      if (Array.isArray(res.peaks) && res.peaks.length > 0) {
        setWaveformPeaks(res.peaks);
        setSpeechIslands(res.speechIslands || []);
      }
    } catch {
      // Fallback: synthesize voice energy peaks from project.audioEnergy or clipSegments
      const bars = 120;
      const fallbackPeaks = Array.from({ length: bars }, (_, idx) => {
        const absT = clip.startTime + ((idx + 0.5) / bars) * clipDuration;
        const hitSeg = clipSegments.find((s) => absT >= s.start && absT <= s.end);
        if (hitSeg) {
          const hitWord = hitSeg.words.find((w) => absT >= w.start && absT <= w.end);
          return hitWord ? 72 + ((idx * 13) % 22) : 42;
        }
        return 10;
      });
      setWaveformPeaks(fallbackPeaks);
    } finally {
      setLoadingWaveform(false);
    }
  }, [project.id, clip.id, clip.startTime, clipDuration, canInteractiveAdjustCaptions, clipSegments]);

  useEffect(() => {
    void loadClipAudioWaveform();
  }, [project.id, clip.id, clip.startTime, clip.endTime]);

  // Seek helper
  const seekToClipRelative = useCallback(
    (targetRelSec: number) => {
      const clamped = Math.max(0, Math.min(clipDuration, Number(targetRelSec.toFixed(3))));
      setRelTime(clamped);
      onTimeUpdate?.(clamped);
      if (videoRef.current) {
        videoRef.current.currentTime = showingRendered ? clamped : clip.startTime + clamped;
      }
      if (bgVideoRef.current && !showingRendered) {
        bgVideoRef.current.currentTime = clip.startTime + clamped;
      }
    },
    [clipDuration, clip.startTime, showingRendered, onTimeUpdate]
  );

  // Helper to commit an updated segment list back to parent
  const commitSegmentsUpdate = useCallback(
    (updater: (prev: TranscriptSegment[]) => TranscriptSegment[]) => {
      if (!onSegmentsChange) return;
      const current = clipSegments.map((s) => ({
        ...s,
        words: s.words.map((w) => ({ ...w })),
      }));
      const next = updater(current).sort((a, b) => a.start - b.start);
      onSegmentsChange(next);
    },
    [clipSegments, onSegmentsChange]
  );

  // Live Nudge / Ripple Shift Handler (shifts active line, from here onward, or all captions by deltaMs)
  const handleLiveNudgeTiming = useCallback(
    (deltaMs: number) => {
      if (!onSegmentsChange || clipSegments.length === 0) return;
      const anchorSeg = focusedSyncSegment ?? clipSegments[0];
      commitSegmentsUpdate((list) =>
        nudgeSegments(list, clip.startTime, clip.endTime, {
          deltaMs,
          scope: shiftScope,
          targetSegId: anchorSeg.id,
        })
      );
    },
    [onSegmentsChange, clipSegments, focusedSyncSegment, shiftScope, clip.startTime, clip.endTime, commitSegmentsUpdate]
  );

  // Split active or playhead-hovered caption line cleanly into two synced blocks
  const handleSplitAtPlayhead = useCallback(() => {
    const targetSeg = activeCaptionGroup?.segment || focusedSyncSegment;
    if (!onSegmentsChange || !targetSeg) return;
    const playheadAbs = Number((clip.startTime + relTime).toFixed(3));
    const effectiveSplit =
      playheadAbs > targetSeg.start + 0.14 && playheadAbs < targetSeg.end - 0.14
        ? playheadAbs
        : (targetSeg.start + targetSeg.end) / 2;
    let createdId: string | null = null;
    commitSegmentsUpdate((list) => {
      const res = splitSegmentAtTime(list, targetSeg.id, effectiveSplit);
      createdId = res.createdSegId;
      return res.nextSegments;
    });
    if (createdId) {
      setSelectedSyncSegId(createdId);
    }
  }, [activeCaptionGroup, focusedSyncSegment, onSegmentsChange, clip.startTime, relTime, commitSegmentsUpdate]);

  // Merge focused caption line with the immediately following line
  const handleMergeWithNext = useCallback(() => {
    if (!onSegmentsChange || !focusedSyncSegment) return;
    const targetId = focusedSyncSegment.id;
    commitSegmentsUpdate((list) => mergeSegmentWithNext(list, targetId));
    setSelectedSyncSegId(targetId);
  }, [onSegmentsChange, focusedSyncSegment, commitSegmentsUpdate]);

  // Delete focused caption line from clip timeline
  const handleDeleteFocusedLine = useCallback(() => {
    if (!onSegmentsChange || !focusedSyncSegment || clipSegments.length === 0) return;
    const sorted = [...clipSegments].sort((a, b) => a.start - b.start);
    const idx = sorted.findIndex((s) => s.id === focusedSyncSegment.id);
    const neighbor = sorted[idx + 1] ?? sorted[idx - 1] ?? null;
    const removeId = focusedSyncSegment.id;
    commitSegmentsUpdate((list) => list.filter((s) => s.id !== removeId));
    setSelectedSyncSegId(neighbor ? neighbor.id : null);
  }, [onSegmentsChange, focusedSyncSegment, clipSegments, commitSegmentsUpdate]);

  // Tap-to-Sync: Stamp active caption's Start to current live audio playhead
  const handleTapStampStart = useCallback(() => {
    if (!onSegmentsChange || !focusedSyncSegment) return;
    const playheadAbs = Number((clip.startTime + relTime).toFixed(3));
    commitSegmentsUpdate((list) =>
      list.map((seg) => {
        if (seg.id !== focusedSyncSegment.id) return seg;
        const nextStart = Math.max(clip.startTime, Math.min(clip.endTime - 0.2, playheadAbs));
        const nextEnd = Math.max(nextStart + 0.25, seg.end);
        return rebuildSegmentWordsWeighted({ ...seg, start: nextStart, end: nextEnd });
      })
    );
  }, [onSegmentsChange, focusedSyncSegment, clip.startTime, clip.endTime, relTime, commitSegmentsUpdate]);

  // Tap-to-Sync: Stamp active caption's End to current live audio playhead and advance to next line
  const handleTapStampEndAndNext = useCallback(() => {
    if (!onSegmentsChange || !focusedSyncSegment) return;
    const playheadAbs = Number((clip.startTime + relTime).toFixed(3));
    const idx = clipSegments.findIndex((s) => s.id === focusedSyncSegment.id);
    const nextSeg = idx >= 0 && idx + 1 < clipSegments.length ? clipSegments[idx + 1] : null;
    commitSegmentsUpdate((list) =>
      list.map((seg) => {
        if (seg.id === focusedSyncSegment.id) {
          const nextEnd = Math.min(clip.endTime, Math.max(seg.start + 0.2, playheadAbs));
          return rebuildSegmentWordsWeighted({ ...seg, end: nextEnd });
        }
        return seg;
      })
    );
    if (nextSeg) {
      setSelectedSyncSegId(nextSeg.id);
    }
  }, [onSegmentsChange, focusedSyncSegment, clip.startTime, clip.endTime, relTime, clipSegments, commitSegmentsUpdate]);

  // Bring Active Line (or Active + Following in Ripple mode) to current playhead
  const handleBringLineToPlayhead = useCallback(() => {
    if (!onSegmentsChange || !focusedSyncSegment) return;
    const playheadAbs = Number((clip.startTime + relTime).toFixed(3));
    const deltaSec = playheadAbs - focusedSyncSegment.start;
    handleLiveNudgeTiming(Math.round(deltaSec * 1000));
  }, [onSegmentsChange, focusedSyncSegment, clip.startTime, relTime, handleLiveNudgeTiming]);

  // Keep zoomed timeline auto-scrolled around the live playhead while playing
  useEffect(() => {
    if (!isPlaying || timelineZoom <= 1 || timelineDragState || !showLiveSyncDock) return;
    const scroller = timelineScrollRef.current;
    if (!scroller) return;
    const playheadX = (relTime / Math.max(0.5, clipDuration)) * scroller.scrollWidth;
    const leftBound = scroller.scrollLeft + scroller.clientWidth * 0.12;
    const rightBound = scroller.scrollLeft + scroller.clientWidth * 0.82;
    if (playheadX < leftBound || playheadX > rightBound) {
      scroller.scrollLeft = Math.max(0, playheadX - scroller.clientWidth * 0.35);
    }
  }, [isPlaying, timelineZoom, timelineDragState, showLiveSyncDock, relTime, clipDuration]);

  // Guarded Studio keyboard shortcuts: Space (Play/Pause), S (Split at Playhead), [ / ] (Nudge -100ms / +100ms)
  useEffect(() => {
    if (!canInteractiveAdjustCaptions || showingRendered || !showControls) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (editingOnScreenSegId !== null) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.code === 'Space') {
        if (target && (target.tagName === 'BUTTON' || target.tagName === 'A')) return;
        e.preventDefault();
        void togglePlay();
        return;
      }

      if (!showLiveSyncDock || !onSegmentsChange) return;
      if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        handleSplitAtPlayhead();
      } else if (e.key === '[') {
        e.preventDefault();
        handleLiveNudgeTiming(-100);
      } else if (e.key === ']') {
        e.preventDefault();
        handleLiveNudgeTiming(100);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    canInteractiveAdjustCaptions,
    showingRendered,
    showControls,
    showLiveSyncDock,
    editingOnScreenSegId,
    onSegmentsChange,
    handleSplitAtPlayhead,
    handleLiveNudgeTiming,
    togglePlay,
  ]);

  // Global window pointer move/up listeners for live timeline segment dragging (with magnetic snap) and per-word boundary dragging
  useEffect(() => {
    if (!timelineDragState || !onSegmentsChange) return;
    const onMove = (e: PointerEvent) => {
      const trackEl = waveformTrackRef.current;
      if (!trackEl) return;
      const rect = trackEl.getBoundingClientRect();
      const dxPx = e.clientX - timelineDragState.initialClientX;
      const deltaSec = (dxPx / Math.max(120, rect.width)) * clipDuration;
      const snapThresholdSec = snapEnabled ? (10 / Math.max(120, rect.width)) * clipDuration : 0;

      const snapTargetsAbs: number[] = [];
      if (snapEnabled) {
        snapTargetsAbs.push(clip.startTime + relTime);
        for (const isl of speechIslands) {
          snapTargetsAbs.push(clip.startTime + isl.start, clip.startTime + isl.end);
        }
        for (const other of clipSegments) {
          if (other.id !== timelineDragState.segId) {
            snapTargetsAbs.push(other.start, other.end);
          }
        }
      }

      const snapAbs = (candidate: number): number => {
        if (!snapEnabled || snapThresholdSec <= 0) return candidate;
        let best = candidate;
        let bestDiff = snapThresholdSec;
        for (const t of snapTargetsAbs) {
          const d = Math.abs(t - candidate);
          if (d <= bestDiff) {
            bestDiff = d;
            best = t;
          }
        }
        return best;
      };

      commitSegmentsUpdate((list) =>
        list.map((seg) => {
          if (seg.id !== timelineDragState.segId) return seg;
          const dur = Math.max(0.2, timelineDragState.initialEnd - timelineDragState.initialStart);
          if (timelineDragState.mode === 'move') {
            const rawStart = timelineDragState.initialStart + deltaSec;
            const snappedStart = snapAbs(rawStart);
            const snappedEnd = snapAbs(rawStart + dur) - dur;
            const chosenStart =
              Math.abs(snappedEnd - rawStart) < Math.abs(snappedStart - rawStart)
                ? snappedEnd
                : snappedStart;
            const nextStart = Number(
              Math.max(clip.startTime, Math.min(clip.endTime - dur, chosenStart)).toFixed(3)
            );
            const nextEnd = Number(Math.min(clip.endTime, nextStart + dur).toFixed(3));
            const shift = nextStart - seg.start;
            return clampSegmentWords({
              ...seg,
              start: nextStart,
              end: nextEnd,
              words: seg.words.map((w) => ({
                ...w,
                start: Number((w.start + shift).toFixed(3)),
                end: Number((w.end + shift).toFixed(3)),
              })),
            });
          } else if (timelineDragState.mode === 'start') {
            const snapped = snapAbs(timelineDragState.initialStart + deltaSec);
            const nextStart = Number(
              Math.max(clip.startTime, Math.min(timelineDragState.initialEnd - 0.2, snapped)).toFixed(3)
            );
            return rebuildSegmentWordsWeighted({
              ...seg,
              start: nextStart,
              end: timelineDragState.initialEnd,
            });
          } else {
            const snapped = snapAbs(timelineDragState.initialEnd + deltaSec);
            const nextEnd = Number(
              Math.min(clip.endTime, Math.max(timelineDragState.initialStart + 0.2, snapped)).toFixed(3)
            );
            return rebuildSegmentWordsWeighted({
              ...seg,
              start: timelineDragState.initialStart,
              end: nextEnd,
            });
          }
        })
      );
    };
    const onUp = () => setTimelineDragState(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [
    timelineDragState,
    onSegmentsChange,
    clipDuration,
    clip.startTime,
    clip.endTime,
    snapEnabled,
    relTime,
    speechIslands,
    clipSegments,
    commitSegmentsUpdate,
  ]);

  useEffect(() => {
    if (!wordBoundaryDrag || !onSegmentsChange) return;
    const onMove = (e: PointerEvent) => {
      const laneEl = wordLaneRef.current;
      if (!laneEl) return;
      const rect = laneEl.getBoundingClientRect();
      const targetSeg = clipSegments.find((s) => s.id === wordBoundaryDrag.segId);
      if (!targetSeg) return;
      const segDur = Math.max(0.2, targetSeg.end - targetSeg.start);
      const dxPx = e.clientX - wordBoundaryDrag.initialClientX;
      const deltaSec = (dxPx / Math.max(120, rect.width)) * segDur;

      commitSegmentsUpdate((list) =>
        list.map((seg) => {
          if (seg.id !== wordBoundaryDrag.segId) return seg;
          const words = seg.words.map((w) => ({ ...w }));
          const leftW = words[wordBoundaryDrag.wordIdx];
          const rightW = words[wordBoundaryDrag.wordIdx + 1];
          if (!leftW || !rightW) return seg;
          const minT = leftW.start + 0.04;
          const maxT = rightW.end - 0.04;
          const nextBoundary = Number(
            Math.max(minT, Math.min(maxT, wordBoundaryDrag.initialBoundaryTime + deltaSec)).toFixed(3)
          );
          leftW.end = nextBoundary;
          rightW.start = nextBoundary;
          return { ...seg, words };
        })
      );
    };
    const onUp = () => setWordBoundaryDrag(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [wordBoundaryDrag, onSegmentsChange, clipSegments, commitSegmentsUpdate]);

  // Emphasized keyword callout check
  const activeKeyword = useMemo(() => {
    if (!clip.motionGraphics.keywordCallouts || !activeCaptionGroup) return null;
    const activeWord = activeCaptionGroup.group[activeCaptionGroup.activeIdx]?.word
      ?.toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    if (!activeWord) return null;
    const match = clip.motionGraphics.emphasizedKeywords.find((kw) => {
      const clean = kw.toLowerCase().replace(/[^a-z0-9]/g, '');
      return clean && (activeWord.includes(clean) || clean.includes(activeWord));
    });
    return match ?? null;
  }, [clip.motionGraphics.keywordCallouts, clip.motionGraphics.emphasizedKeywords, activeCaptionGroup]);

  // Dynamic zoom + punch-in scale factor
  const liveScale = useMemo(() => {
    if (showingRendered || preserveOriginal || reviewFitMode === 'contain') return 1;
    const base = clip.framing.zoom || 1;
    let extra = 1;
    if (clip.motionGraphics.dynamicZoom) {
      const progress = relTime / clipDuration;
      const targetExtra = Math.max(1, clip.motionGraphics.zoomAmount || 1.08);
      if (clip.motionGraphics.cameraMovement === 'ken_burns') {
        extra = 1 + (targetExtra - 1) * progress;
      } else {
        extra = 1 + (targetExtra - 1) * (0.5 + 0.5 * Math.sin(relTime * 0.7));
      }
    }
    if (clip.motionGraphics.punchInOnEmphasis && activeKeyword) {
      extra *= 1.05;
    }
    return base * extra;
  }, [
    clip.framing.zoom,
    clip.motionGraphics,
    relTime,
    clipDuration,
    activeKeyword,
    showingRendered,
    preserveOriginal,
    reviewFitMode,
  ]);

  // Pointer drag handler for Manual Crop mode
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      clip.framing.mode !== 'manual' ||
      !onManualFocalChange ||
      showingRendered ||
      preserveOriginal ||
      reviewFitMode === 'contain'
    )
      return;
    setIsDraggingCrop(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingCrop || !onManualFocalChange || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const dx = e.movementX / Math.max(100, rect.width);
    const dy = e.movementY / Math.max(100, rect.height);
    const nextX = Math.max(0.05, Math.min(0.95, Number((clip.framing.manualX - dx).toFixed(3))));
    const nextY = Math.max(0.05, Math.min(0.95, Number((clip.framing.manualY - dy).toFixed(3))));
    onManualFocalChange(nextX, nextY);
  };

  const handlePointerUp = () => {
    setIsDraggingCrop(false);
  };

  const cssFilter = showingRendered || preserveOriginal ? 'none' : buildCssFilterFromGrading(clip.colorGrading);
  const progressPct = Math.min(100, Math.max(0, (relTime / clipDuration) * 100));

  const cs = clip.captionStyle;
  const mg = clip.motionGraphics;

  // 1:1 WYSIWYG EXPORT-PARITY CAPTION GEOMETRY:
  // Mirrors server/renderer.ts -> generateAssSubtitles(project, clip, outWidth, outHeight)
  // In libass, PlayResX = outWidth, PlayResY = outHeight, and:
  //   scaleFactor = Math.min(outWidth, outHeight) / 720
  //   orientationMultiplier = isLandscape ? 1.02 : 1.18
  //   assFontSize = style.fontSize * scaleFactor * orientationMultiplier
  // Because libass font height is in PlayResY pixels (roughly 0.78 cap/em ratio compared to CSS px),
  // scaling directly by Math.min(canvasSize.width, canvasSize.height) / 720 * 0.82 produces pixel-identical
  // word wrapping, line breaks, stroke thickness, box padding, and vertical margins between Live Review and Exported MP4!
  const wysiwygMetrics = useMemo(() => {
    const cw = Math.max(180, canvasSize.width);
    const ch = Math.max(180, canvasSize.height);
    const isLandscape = cw > ch;
    const domScale = Math.min(cw, ch) / 720;
    const orientationMultiplier = isLandscape ? 1.02 : 1.18;
    const libassToCssFactor = 0.82;
    const fontSizePx = Math.max(
      11,
      Math.round(cs.fontSize * domScale * orientationMultiplier * libassToCssFactor)
    );
    const strokePx = cs.strokeWidth > 0 ? Number(Math.max(0.6, cs.strokeWidth * domScale * 0.75).toFixed(2)) : 0;
    const padY = Math.max(3, Math.round((cs.backgroundPadding ?? 10) * domScale * 0.72));
    const padX = Math.max(6, Math.round((cs.backgroundPadding ?? 12) * domScale * 1.15));
    const radiusPx = Math.max(4, Math.round((cs.backgroundRadius ?? 10) * domScale * 0.9));
    const wordGapPx = Math.max(2, Math.round((cs.wordSpacing ?? 4) * Math.max(0.65, domScale * 1.05)));
    const letterSpacingPx =
      cs.letterSpacing !== undefined
        ? Number((cs.letterSpacing * domScale).toFixed(2))
        : cs.uppercase
          ? Number((0.8 * domScale).toFixed(2))
          : 0;
    const marginHPercent = isLandscape ? 7.5 : 6;
    return {
      fontSizePx,
      strokePx,
      padY,
      padX,
      radiusPx,
      wordGapPx,
      letterSpacingPx,
      marginHPercent,
      domScale,
    };
  }, [
    canvasSize.width,
    canvasSize.height,
    cs.fontSize,
    cs.strokeWidth,
    cs.backgroundPadding,
    cs.backgroundRadius,
    cs.wordSpacing,
    cs.letterSpacing,
    cs.uppercase,
  ]);

  const showHook =
    !showingRendered &&
    !preserveOriginal &&
    mg.hookTitleEnabled &&
    mg.hookTitleText.trim() &&
    relTime >= 0.1 &&
    relTime <= mg.hookDuration;
  const showLowerThird =
    !showingRendered &&
    !preserveOriginal &&
    mg.lowerThirdEnabled &&
    mg.speakerLabel.trim() &&
    relTime >= (mg.hookTitleEnabled ? 2.2 : 0.5) &&
    relTime <= (mg.hookTitleEnabled ? 6.7 : 5.0);

  const sourceRatioNum = srcWidth / Math.max(1, srcHeight);
  const isAspectRatioDifferentFromSource = Math.abs(ratio - sourceRatioNum) > 0.08;
  const useContainView =
    preserveOriginal ||
    isNativeOriginalView ||
    reviewFitMode === 'contain' ||
    (!showingRendered && mg.backgroundBlur);

  const handleSelectReviewAspect = (nextRatio: AspectRatio) => {
    setReviewAspectRatio(nextRatio);
    // When switching a vertical 9:16 video to horizontal 16:9 (or vice versa), default to 'contain' (Full Video with blurred cinema backdrop)
    // so the user sees the entire video frame inside the new aspect ratio without cutting off the subject!
    const targetNum = getAspectRatioNumeric(nextRatio, srcWidth, srcHeight);
    const nextFit: 'contain' | 'cover' =
      nextRatio === 'original' || Math.abs(targetNum - sourceRatioNum) > 0.08 ? 'contain' : reviewFitMode;
    setReviewFitMode(nextFit);
    onAspectRatioChange?.(nextRatio, nextFit);
  };

  return (
    <div className="flex flex-col items-center w-full">
      {/* Multi-Aspect Video Review Switcher & Live vs Rendered Verification Bar */}
      {showAspectRatioToolbar && (
        <div className="w-full mb-2.5 flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#09140E] border border-[#D4AF37]/20 text-[11px]">
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-zinc-400 font-medium mr-1 inline-flex items-center gap-1">
              <Maximize2 className="w-3 h-3 text-[#F5C451]" />
              Review View:
            </span>
            {REVIEW_ASPECT_OPTIONS.map((opt) => {
              const active = reviewAspectRatio === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleSelectReviewAspect(opt.id)}
                  title={opt.label}
                  className={`px-2 py-0.5 rounded font-mono text-[10px] font-semibold transition-colors ${
                    active
                      ? 'bg-[#059669] text-white border border-[#F5C451]/60 shadow-sm'
                      : 'bg-[#0E1913] text-zinc-300 hover:bg-[#15261D] border border-[#D4AF37]/15'
                  }`}
                >
                  {opt.short === 'Original'
                    ? `Original (${srcWidth}×${srcHeight})`
                    : opt.short}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isAspectRatioDifferentFromSource && !showingRendered && (
              <div className="inline-flex rounded-md overflow-hidden border border-[#D4AF37]/25 bg-[#0C1510]">
                <button
                  type="button"
                  onClick={() => {
                    setReviewFitMode('contain');
                    onAspectRatioChange?.(reviewAspectRatio, 'contain');
                  }}
                  title="Fit full video inside frame with cinema blurred backdrop (zero cropping)"
                  className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                    reviewFitMode === 'contain'
                      ? 'bg-[#10B981]/25 text-emerald-200 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Fit Full Frame
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReviewFitMode('cover');
                    onAspectRatioChange?.(reviewAspectRatio, 'cover');
                  }}
                  title="Fill aspect ratio frame via smart speaker crop"
                  className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                    reviewFitMode === 'cover'
                      ? 'bg-[#10B981]/25 text-emerald-200 font-semibold'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Fill / Crop
                </button>
              </div>
            )}

            {/* H.264 MP4 Preview Rendered Switcher & Quick Render / Re-Render Action */}
            {!previewRendered && (
              <div className="inline-flex flex-wrap items-center gap-1">
                {effectiveRenderedUrl ? (
                  <>
                    <div className="inline-flex rounded-md overflow-hidden border border-[#D4AF37]/30 bg-[#0C1510]">
                      <button
                        type="button"
                        onClick={() => setVerifyRenderedMp4(false)}
                        title="Live 60fps interactive caption & motion preview"
                        className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                          !verifyRenderedMp4
                            ? 'bg-[#059669] text-white'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        <Eye className="w-3 h-3" /> Live 1:1
                      </button>
                      <button
                        type="button"
                        onClick={() => setVerifyRenderedMp4(true)}
                        title="Watch the actual FFmpeg-rendered H.264 MP4 output"
                        className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                          verifyRenderedMp4
                            ? 'bg-[#D4AF37]/30 text-[#FEF3C7]'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        <Film className="w-3 h-3 text-[#F5C451]" /> H.264 MP4 Rendered
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={isCurrentlyRenderingMp4}
                      onClick={() => void handleQuickRenderH264Mp4()}
                      title="Re-render H.264 MP4 preview with your latest caption style, font & opacity changes"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border border-[#D4AF37]/35 bg-[#0E1913] hover:bg-[#15261D] text-emerald-300 transition-colors disabled:opacity-50"
                    >
                      {isCurrentlyRenderingMp4 ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin text-[#F5C451]" />
                          {localRenderProgress ? `${localRenderProgress}%` : 'Rendering...'}
                        </>
                      ) : (
                        <>
                          <RefreshCw className="w-2.5 h-2.5 text-[#F5C451]" />
                          Re-Render MP4
                        </>
                      )}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isCurrentlyRenderingMp4}
                    onClick={() => void handleQuickRenderH264Mp4()}
                    title="Render an H.264 MP4 preview with burned-in captions so you can inspect the exact exported MP4"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold border border-[#D4AF37]/35 bg-[#0E1913] hover:bg-[#15261D] text-[#FEF3C7] transition-colors disabled:opacity-50"
                  >
                    {isCurrentlyRenderingMp4 ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin text-[#F5C451]" />
                        Rendering H.264 MP4 {localRenderProgress ? `(${localRenderProgress}%)` : '...'}
                      </>
                    ) : (
                      <>
                        <Film className="w-3 h-3 text-[#F5C451]" />
                        Render H.264 MP4 Preview
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Aspect-Ratio Preview Canvas */}
      <div
        ref={containerRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{ aspectRatio: String(ratio) }}
        className={`relative w-full ${
          ratio >= 1.25 ? 'max-w-full' : ratio >= 0.95 ? 'max-w-[440px]' : 'max-w-[330px]'
        } ${maxHeightClass} mx-auto bg-black rounded-xl overflow-hidden border border-white/[0.12] select-none shadow-2xl ${
          clip.framing.mode === 'manual' && !showingRendered && !useContainView
            ? 'cursor-grab active:cursor-grabbing'
            : ''
        }`}
      >
        {/* Blurred Cinema Backdrop when viewing a 9:16 vertical video inside 16:9 horizontal (or 16:9 inside 9:16) in Fit Full Frame mode */}
        {!showingRendered &&
          (mg.backgroundBlur || (useContainView && isAspectRatioDifferentFromSource)) &&
          videoSrc &&
          !mediaError && (
            <video
              ref={bgVideoRef}
              src={videoSrc}
              muted
              playsInline
              preload="metadata"
              onError={() => {}}
              className="absolute inset-0 w-full h-full object-cover scale-125 blur-2xl opacity-50 pointer-events-none"
            />
          )}

        {/* Primary Video / Audio Stream */}
        {videoSrc && !mediaError ? (
          <>
            <video
              ref={videoRef}
              src={videoSrc}
              poster={!isAudioMode ? clip.thumbnailUrl || project.thumbnailUrl : undefined}
              playsInline
              preload="metadata"
              onLoadedMetadata={() => {
                setMediaError(false);
                if (videoRef.current) {
                  videoRef.current.playbackRate = playbackRate;
                  if (!showingRendered) {
                    videoRef.current.currentTime = clip.startTime;
                  }
                }
              }}
              onTimeUpdate={handleVideoTimeUpdate}
              onEnded={() => setIsPlaying(false)}
              onError={() => {
                setIsPlaying(false);
                setMediaError(true);
                if (!showingRendered && !isAudioMode) {
                  void triggerH264BrowserPreviewRepair(true);
                }
              }}
              style={{
                filter: cssFilter,
                opacity: chromaPreviewColor || (isAudioMode && !showingRendered) ? 0 : 1,
                objectPosition:
                  showingRendered || useContainView
                    ? '50% 50%'
                    : `${(focalPoint.x * 100).toFixed(1)}% ${(focalPoint.y * 100).toFixed(1)}%`,
                transform: showingRendered || useContainView ? 'none' : `scale(${liveScale.toFixed(3)})`,
                transition: isDraggingCrop ? 'none' : 'transform 160ms ease-out',
              }}
              className={`w-full h-full ${
                useContainView ? 'object-contain relative z-10' : 'object-cover'
              }`}
            />

            {/* Audio Studio Audiogram & Live Teleprompter Stage when playing standalone audio files */}
            {isAudioMode && !showingRendered && !chromaPreviewColor && (
              <div className="absolute inset-0 z-10 bg-gradient-to-b from-[#06150E] via-[#081C13] to-[#040B07] flex flex-col justify-between p-4">
                <div className="mt-6 flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-black/45 border border-[#10B981]/30 backdrop-blur-sm">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[#059669]/25 border border-[#D4AF37]/40 flex items-center justify-center text-[#F5C451] shrink-0">
                      <Music className="w-3.5 h-3.5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold text-white truncate">
                        {project.originalFilename || project.name}
                      </div>
                      <div className="font-mono text-[9px] text-emerald-300 uppercase">
                        Audio Studio · {(project.metadata?.audioCodec || project.originalContainer || 'MP3').toUpperCase()} · Synchronized Teleprompter
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowTeleprompterView((v) => !v);
                    }}
                    className="px-2 py-1 rounded-md bg-[#0E1913] hover:bg-[#15261D] border border-[#D4AF37]/30 font-mono text-[10px] font-semibold text-[#F5C451] shrink-0"
                  >
                    {showTeleprompterView ? 'Teleprompter ON' : 'Audiogram Only'}
                  </button>
                </div>

                {/* Voice-Reactive Animated Audiogram Waveform + Live Synchronized Teleprompter Feed */}
                <div className="my-auto flex flex-col items-center justify-center gap-3 px-2">
                  <div className="w-full h-14 flex items-center justify-center gap-1 px-3">
                    {Array.from({ length: 40 }, (_, i) => {
                      const barPct = (i / 40) * 100;
                      const isPlayed = barPct <= progressPct;
                      const peakVal =
                        waveformPeaks.length > 0
                          ? waveformPeaks[Math.min(waveformPeaks.length - 1, Math.floor((i / 40) * waveformPeaks.length))]
                          : 0.45;
                      const normPeak = peakVal > 1 ? peakVal / 100 : peakVal;
                      const pulse = isPlaying ? Math.abs(Math.sin(relTime * 7 + i * 0.45)) * 28 : 0;
                      const hPct = Math.max(14, Math.min(96, Math.round(normPeak * 72 + pulse)));
                      return (
                        <div
                          key={i}
                          style={{ height: `${hPct}%` }}
                          className={`flex-1 max-w-[5px] rounded-full transition-all duration-100 ${
                            isPlayed
                              ? 'bg-gradient-to-t from-[#059669] via-[#10B981] to-[#F5C451]'
                              : 'bg-emerald-900/45'
                          }`}
                        />
                      );
                    })}
                  </div>

                  {showTeleprompterView && clipSegments.length > 0 && (() => {
                    const activeIdx = focusedSyncSegment
                      ? clipSegments.findIndex((s) => s.id === focusedSyncSegment.id)
                      : 0;
                    const safeIdx = Math.max(0, activeIdx);
                    const prevSeg = safeIdx > 0 ? clipSegments[safeIdx - 1] : null;
                    const currSeg = clipSegments[safeIdx] || null;
                    const nextSeg = safeIdx + 1 < clipSegments.length ? clipSegments[safeIdx + 1] : null;
                    return (
                      <div className="w-full max-w-[92%] rounded-xl bg-black/55 border border-[#D4AF37]/25 px-3 py-2.5 space-y-1.5 text-center backdrop-blur-sm">
                        <div className="text-[9px] font-mono uppercase tracking-wider text-[#F5C451]/80">
                          Live Synchronized Teleprompter
                        </div>
                        {prevSeg && (
                          <div
                            dir={isRtlText(prevSeg.text) ? 'rtl' : 'ltr'}
                            style={{ fontFamily: getCanvasFontStack(cs.fontFamily, prevSeg.text) }}
                            onClick={(e) => {
                              e.stopPropagation();
                              seekToClipRelative(Math.max(0, prevSeg.start - clip.startTime));
                            }}
                            className="text-[11px] text-zinc-500 truncate cursor-pointer hover:text-zinc-300"
                          >
                            {prevSeg.text}
                          </div>
                        )}
                        {currSeg && (
                          <div
                            dir={isRtlText(currSeg.text) ? 'rtl' : 'ltr'}
                            style={{ fontFamily: getCanvasFontStack(cs.fontFamily, currSeg.text) }}
                            className="text-xs sm:text-sm font-semibold text-emerald-300 leading-snug"
                          >
                            {currSeg.text}
                          </div>
                        )}
                        {nextSeg && (
                          <div
                            dir={isRtlText(nextSeg.text) ? 'rtl' : 'ltr'}
                            style={{ fontFamily: getCanvasFontStack(cs.fontFamily, nextSeg.text) }}
                            onClick={(e) => {
                              e.stopPropagation();
                              seekToClipRelative(Math.max(0, nextSeg.start - clip.startTime));
                            }}
                            className="text-[11px] text-zinc-400/80 truncate cursor-pointer hover:text-zinc-200"
                          >
                            {nextSeg.text}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                <div className="h-10" />
              </div>
            )}
          </>
        ) : (
          <div className="relative w-full h-full flex flex-col items-center justify-center text-center p-4 text-xs text-zinc-300 bg-[#07100B]">
            {(clip.thumbnailUrl || project.thumbnailUrl) && !chromaPreviewColor && (
              <img
                src={clip.thumbnailUrl || project.thumbnailUrl}
                alt={clip.title}
                className="absolute inset-0 w-full h-full object-contain opacity-45"
              />
            )}
            {!chromaPreviewColor && (
              <div className="relative z-10 max-w-xs px-3.5 py-3 rounded-lg bg-black/80 border border-[#D4AF37]/30 space-y-2">
                <div className="flex items-center justify-center gap-1.5 text-emerald-300 font-semibold">
                  {(project.browserProxyStatus === 'transcoding' || proxyRepairing) && !showingRendered ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#F5C451]" />
                      <span>Rendering Universal H.264 MP4 Preview...</span>
                    </>
                  ) : showingRendered ? (
                    <>
                      <Film className="w-3.5 h-3.5 text-[#F5C451]" />
                      <span>H.264 MP4 Preview Stream</span>
                    </>
                  ) : (
                    <>
                      <Film className="w-3.5 h-3.5 text-[#F5C451]" />
                      <span>
                        {project.originalContainer || 'Source'} ({project.metadata?.codec?.toUpperCase() || 'Video'}) Format
                      </span>
                    </>
                  )}
                </div>
                <p className="text-[11px] text-zinc-300 leading-relaxed">
                  {project.browserProxyStatus === 'transcoding' || proxyRepairing
                    ? 'Converting this video format into a universal browser-playable H.264/AAC MP4 stream automatically...'
                    : showingRendered
                      ? 'Click below to re-render the burned-in H.264 MP4 preview stream.'
                      : 'Click below to generate a universal H.264 MP4 browser preview for this format.'}
                </p>
                {!proxyRepairing && project.browserProxyStatus !== 'transcoding' && (
                  <button
                    type="button"
                    onClick={() =>
                      showingRendered
                        ? void handleQuickRenderH264Mp4()
                        : void triggerH264BrowserPreviewRepair(true)
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#059669] hover:bg-[#10B981] text-white font-semibold text-[11px] transition-colors"
                  >
                    <RefreshCw className="w-3 h-3" />
                    {showingRendered ? 'Re-Render H.264 MP4 Preview' : 'Render Universal H.264 Preview Now'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Live H.264 MP4 Rendering Progress Banner Overlay inside Canvas */}
        {isCurrentlyRenderingMp4 && (
          <div className="absolute bottom-3 left-3 right-3 z-40 p-2.5 rounded-lg bg-[#050A07]/90 backdrop-blur-md border border-[#D4AF37]/45 shadow-xl space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#F5C451] truncate">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                {localRenderDetail || 'Rendering H.264 MP4 Preview (avc1 / yuv420p / AAC)...'}
              </span>
              <span className="font-mono font-bold text-white tabular-nums">
                {localRenderProgress ?? 10}%
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-[#132219] overflow-hidden">
              <div
                style={{ width: `${Math.max(8, localRenderProgress ?? 10)}%` }}
                className="h-full bg-gradient-to-r from-[#059669] via-[#10B981] to-[#D4AF37] transition-[width] duration-200"
              />
            </div>
          </div>
        )}

        {/* Live Chroma Key Green/Blue/Black Screen Preview Layer */}
        {chromaPreviewColor && (
          <div
            style={{ backgroundColor: chromaPreviewColor }}
            className="absolute inset-0 z-20 pointer-events-none flex items-start justify-between p-2.5"
          >
            <span className="px-2 py-0.5 rounded bg-black/75 border border-white/20 font-mono text-[10px] font-semibold text-white">
              CHROMA KEY PREVIEW ({chromaPreviewColor.toUpperCase()})
            </span>
          </div>
        )}

        {/* 1:1 Export-Matched WYSIWYG / H.264 MP4 Preview Rendered Badge */}
        <div className="absolute top-2.5 left-2.5 z-30 pointer-events-none flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/70 backdrop-blur-sm border border-[#10B981]/35 font-mono text-[10px] text-emerald-300">
            <Sparkles className="w-2.5 h-2.5 text-[#F5C451]" />
            {showingRendered
              ? `H.264 MP4 Preview Rendered · ${clip.renderedResolution || `${srcWidth}×${srcHeight}`} · avc1/AAC`
              : `1:1 Export-Matched Preview · ${
                  reviewAspectRatio === 'original' ? `${srcWidth}×${srcHeight}` : reviewAspectRatio
                }`}
          </span>
        </div>

        {/* Background Music Sync Audio */}
        {activeMusicTrack && !showingRendered && !preserveOriginal && (
          <audio ref={audioRef} src={activeMusicTrack.url} loop preload="none" />
        )}

        {/* Manual Crop Guidance Indicator */}
        {clip.framing.mode === 'manual' && !showingRendered && !useContainView && (
          <div className="absolute top-2.5 right-2.5 z-30 flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#050A07]/85 border border-[#D4AF37]/25 text-[11px] font-medium text-zinc-200 pointer-events-none">
            <Move className="w-3 h-3 text-[#F5C451]" />
            Drag to crop
          </div>
        )}

        {/* Progress Bar Motion Graphic */}
        {!showingRendered && !preserveOriginal && mg.progressBar !== 'none' && (
          <div
            className={`absolute left-0 right-0 h-1.5 bg-black/45 z-30 ${
              mg.progressBar === 'top' ? 'top-0' : 'bottom-0'
            }`}
          >
            <div
              style={{
                width: `${progressPct}%`,
                backgroundColor: mg.progressBarColor || '#D4AF37',
              }}
              className="h-full transition-[width] duration-100"
            />
          </div>
        )}

        {/* Animated Hook Title Overlay */}
        {showHook && (
          <div className="absolute top-[8%] left-4 right-4 z-30 flex justify-center pointer-events-none animate-caption-slide">
            <div className="px-4 py-2 rounded-lg bg-[#050A07]/88 border border-[#D4AF37]/30 text-center shadow-lg max-w-[92%]">
              <p className="font-display text-sm sm:text-base font-bold text-white leading-snug">
                {mg.hookTitleText}
              </p>
            </div>
          </div>
        )}

        {/* Speaker Lower Third */}
        {showLowerThird && (
          <div className="absolute top-[18%] left-4 z-30 pointer-events-none animate-caption-slide">
            <div className="px-3 py-1.5 rounded-md bg-[#08120C]/90 border border-[#D4AF37]/30">
              <div className="text-xs font-semibold text-white">{mg.speakerLabel}</div>
              {mg.speakerRole && (
                <div className="text-[11px] text-[#F5C451]">{mg.speakerRole}</div>
              )}
            </div>
          </div>
        )}

        {/* Keyword Emphasis Callout */}
        {!showingRendered && !preserveOriginal && activeKeyword && (
          <div className="absolute top-[30%] right-4 z-30 pointer-events-none animate-caption-pop">
            <div className="px-3 py-1 rounded-md bg-[#059669]/95 border border-[#D4AF37]/50 text-[#FEF3C7] text-xs font-bold shadow-lg">
              {activeKeyword.toUpperCase()}
            </div>
          </div>
        )}

        {/* Custom User Text Overlays */}
        {!showingRendered &&
          clip.textOverlays
            .filter((ov) => relTime >= ov.startOffset && relTime <= ov.endOffset)
            .map((ov) => (
              <div
                key={ov.id}
                style={{
                  left: `${ov.x}%`,
                  top: `${ov.y}%`,
                  color: ov.color,
                  backgroundColor: `${ov.bgColor}CC`,
                  fontSize: `${Math.max(11, Math.round((ov.fontSize || 28) * wysiwygMetrics.domScale * 0.82))}px`,
                }}
                className="absolute z-30 -translate-x-1/2 -translate-y-1/2 px-3 py-1 rounded-md font-display font-bold pointer-events-none shadow-md max-w-[85%] text-center"
              >
                {ov.text}
              </div>
            ))}

        {/* Magnetic Alignment Guides while dragging caption directly on the video screen */}
        {isDraggingCaptionOnScreen && !showingRendered && (
          <div className="absolute inset-0 z-30 pointer-events-none">
            <div className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 border-l border-dashed border-[#10B981]/75" />
            <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 border-t border-dashed border-[#D4AF37]/55" />
            <div className="absolute left-0 right-0 top-[82%] border-t border-dotted border-[#10B981]/50" />
            <div className="absolute top-10 left-1/2 -translate-x-1/2 px-2.5 py-1 rounded-md bg-black/85 border border-[#10B981]/60 font-mono text-[10px] font-semibold text-emerald-300 tabular-nums shadow-lg">
              Position X: {Math.round(cs.horizontalOffset ?? 50)}% · Y: {Math.round(cs.verticalOffset)}% ({cs.position.toUpperCase()})
            </div>
          </div>
        )}

        {/* Synchronized Word-Level Captions Overlay — 1:1 WYSIWYG match with FFmpeg ASS Subtitle Burn-In + Direct On-Screen Drag & Click-to-Edit */}
        {!showingRendered && cs.enabled && activeCaptionGroup && (() => {
          const hexToRgba = (hex: string, alpha = 1) => {
            const clean = (hex || '#FFFFFF').replace('#', '').trim();
            const full =
              clean.length === 3
                ? clean
                    .split('')
                    .map((c) => c + c)
                    .join('')
                : clean.padEnd(6, 'F').slice(0, 6);
            const r = parseInt(full.slice(0, 2), 16) || 0;
            const g = parseInt(full.slice(2, 4), 16) || 0;
            const b = parseInt(full.slice(4, 6), 16) || 0;
            return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
          };

          const textAlpha = Math.max(0, Math.min(1, cs.textOpacity ?? 1));
          const highlightAlpha = Math.max(0, Math.min(1, cs.highlightOpacity ?? 1));
          const strokeAlpha = Math.max(0, Math.min(1, cs.strokeOpacity ?? 1));
          const shadowAlpha = Math.max(0, Math.min(1, cs.shadowOpacity ?? 0.85));
          const glowAlpha = Math.max(0, Math.min(1, cs.glowOpacity ?? 0.9));
          const isEditingThisOnScreen = editingOnScreenSegId === activeCaptionGroup.segmentId;

          const handleCaptionDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
            if (!onCaptionPositionChange || isEditingThisOnScreen) return;
            e.stopPropagation();
            setIsDraggingCaptionOnScreen(true);
            e.currentTarget.setPointerCapture(e.pointerId);
          };

          const handleCaptionDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
            if (!isDraggingCaptionOnScreen || !onCaptionPositionChange || !containerRef.current) return;
            e.stopPropagation();
            const rect = containerRef.current.getBoundingClientRect();
            const relX = ((e.clientX - rect.left) / Math.max(100, rect.width)) * 100;
            const relY = ((e.clientY - rect.top) / Math.max(100, rect.height)) * 100;
            let nextX = Math.max(10, Math.min(90, Math.round(relX)));
            let nextY = Math.max(6, Math.min(94, Math.round(relY)));
            // Magnetic center snap within 2.5%
            if (Math.abs(nextX - 50) <= 2.5) nextX = 50;
            if (Math.abs(nextY - 50) <= 2) nextY = 50;
            if (Math.abs(nextY - 82) <= 2) nextY = 82;
            const nextPos: 'top' | 'middle' | 'bottom' =
              nextY < 34 ? 'top' : nextY < 66 ? 'middle' : 'bottom';
            onCaptionPositionChange(nextX, nextY, nextPos);
          };

          const handleCaptionDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
            if (!isDraggingCaptionOnScreen) return;
            e.stopPropagation();
            setIsDraggingCaptionOnScreen(false);
          };

          const startInlineTextEdit = (e: React.MouseEvent) => {
            if (!onSegmentsChange) return;
            e.stopPropagation();
            if (videoRef.current && !videoRef.current.paused) {
              videoRef.current.pause();
              bgVideoRef.current?.pause();
              audioRef.current?.pause();
              setIsPlaying(false);
            }
            setEditingOnScreenSegId(activeCaptionGroup.segmentId);
            setEditingOnScreenText(activeCaptionGroup.segment.text);
            setSelectedSyncSegId(activeCaptionGroup.segmentId);
          };

          const commitInlineTextEdit = () => {
            if (!editingOnScreenSegId || !onSegmentsChange) {
              setEditingOnScreenSegId(null);
              return;
            }
            const clean = editingOnScreenText.trim();
            if (clean) {
              commitSegmentsUpdate((list) =>
                list.map((seg) =>
                  seg.id === editingOnScreenSegId ? rebuildSegmentWordsWeighted(seg, clean) : seg
                )
              );
            }
            setEditingOnScreenSegId(null);
          };

          return (
          <div
            onPointerDown={handleCaptionDragStart}
            onPointerMove={handleCaptionDragMove}
            onPointerUp={handleCaptionDragEnd}
            onPointerCancel={handleCaptionDragEnd}
            onDoubleClick={startInlineTextEdit}
            style={{
              // Match libass Alignment (1-3 bottom anchor, 4-6 middle anchor, 7-9 top anchor) & \pos(posX,posY) 1:1:
              ...(cs.position === 'top'
                ? {
                    top: `${Math.max(3, Math.min(85, cs.verticalOffset))}%`,
                    transform: 'translate(-50%, 0%)',
                  }
                : cs.position === 'middle'
                  ? {
                      top: `${Math.max(10, Math.min(90, cs.verticalOffset))}%`,
                      transform: 'translate(-50%, -50%)',
                    }
                  : {
                      bottom: `${Math.max(3, Math.min(85, 100 - cs.verticalOffset))}%`,
                      transform: 'translate(-50%, 0%)',
                    }),
              left: `${Math.max(8, Math.min(92, cs.horizontalOffset ?? 50))}%`,
              width: `${100 - wysiwygMetrics.marginHPercent * 2}%`,
              textAlign: cs.alignment,
            }}
            className={`absolute z-30 flex group ${
              canInteractiveAdjustCaptions ? 'pointer-events-auto' : 'pointer-events-none'
            } ${
              onCaptionPositionChange && !isEditingThisOnScreen
                ? 'cursor-grab active:cursor-grabbing'
                : ''
            } ${
              cs.alignment === 'left'
                ? 'justify-start'
                : cs.alignment === 'right'
                  ? 'justify-end'
                  : 'justify-center'
            }`}
          >
            {/* Interactive On-Video Hover Toolbar (Drag to Move / Click to Edit Text Live) */}
            {canInteractiveAdjustCaptions && !isEditingThisOnScreen && (
              <div className="opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute -top-7 left-1/2 -translate-x-1/2 z-40 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-black/85 border border-[#10B981]/50 text-[10px] text-emerald-200 whitespace-nowrap shadow-lg">
                {onCaptionPositionChange && (
                  <span className="inline-flex items-center gap-1">
                    <Move className="w-2.5 h-2.5 text-[#F5C451]" />
                    Drag to position
                  </span>
                )}
                {onSegmentsChange && (
                  <button
                    type="button"
                    onClick={startInlineTextEdit}
                    className="inline-flex items-center gap-1 pl-1.5 border-l border-white/20 text-[#F5C451] hover:text-white font-semibold"
                  >
                    <Edit3 className="w-2.5 h-2.5" />
                    Edit text live
                  </button>
                )}
              </div>
            )}

            {isEditingThisOnScreen ? (
              <div
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                className="w-full max-w-[95%] p-2 rounded-xl bg-[#050C08]/95 border-2 border-[#10B981] shadow-2xl space-y-1.5"
              >
                <div className="flex items-center justify-between text-[10px] text-emerald-300 font-mono">
                  <span>
                    LIVE ON-SCREEN CAPTION EDIT ({formatTimecode(activeCaptionGroup.segment.start - clip.startTime, true)} →{' '}
                    {formatTimecode(activeCaptionGroup.segment.end - clip.startTime, true)})
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={commitInlineTextEdit}
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded bg-[#059669] text-white font-semibold hover:bg-[#10B981]"
                    >
                      <Check className="w-3 h-3" /> Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingOnScreenSegId(null)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 hover:text-white"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                <input
                  type="text"
                  autoFocus
                  value={editingOnScreenText}
                  onChange={(e) => setEditingOnScreenText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitInlineTextEdit();
                    if (e.key === 'Escape') setEditingOnScreenSegId(null);
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#09150F] border border-[#D4AF37]/45 text-white text-sm font-medium focus:outline-none focus:border-[#10B981]"
                />
              </div>
            ) : (
            <div
              dir={
                isRtlText(activeCaptionGroup.group.map((w) => w.word).join(' ')) ? 'rtl' : 'ltr'
              }
              style={{
                fontFamily: getCanvasFontStack(
                  cs.fontFamily,
                  activeCaptionGroup.group.map((w) => w.word).join(' ')
                ),
                fontSize: `${wysiwygMetrics.fontSizePx}px`,
                fontWeight: cs.fontWeight,
                fontStyle: cs.italic ? 'italic' : 'normal',
                letterSpacing: `${wysiwygMetrics.letterSpacingPx}px`,
                lineHeight: cs.lineSpacing || 1.22,
                borderRadius: `${wysiwygMetrics.radiusPx}px`,
                padding: `${wysiwygMetrics.padY}px ${wysiwygMetrics.padX}px`,
                backgroundColor:
                  cs.backgroundOpacity > 0.02
                    ? hexToRgba(cs.backgroundColor, cs.backgroundOpacity)
                    : 'transparent',
                paintOrder: 'stroke fill',
                textShadow:
                  cs.shadow && shadowAlpha > 0.01
                    ? `0 ${Math.max(1, Math.round(2 * wysiwygMetrics.domScale))}px ${Math.max(
                        2,
                        Math.round((cs.shadowBlur ?? 10) * wysiwygMetrics.domScale)
                      )}px ${hexToRgba(cs.shadowColor || '#000000', shadowAlpha)}, 0 1px 2px ${hexToRgba(
                        cs.shadowColor || '#000000',
                        Math.min(1, shadowAlpha * 1.1)
                      )}`
                    : 'none',
                WebkitTextStroke:
                  wysiwygMetrics.strokePx > 0 && strokeAlpha > 0.01
                    ? `${wysiwygMetrics.strokePx}px ${hexToRgba(cs.strokeColor, strokeAlpha)}`
                    : undefined,
              }}
              className={`inline-block max-w-full ${
                canInteractiveAdjustCaptions
                  ? 'ring-1 ring-transparent group-hover:ring-[#10B981]/65 transition-shadow'
                  : ''
              } ${
                cs.animation === 'pop'
                  ? 'animate-caption-pop'
                  : cs.animation === 'slide'
                    ? 'animate-caption-slide'
                    : cs.animation === 'fade'
                      ? 'animate-caption-fade'
                      : ''
              }`}
            >
              {activeCaptionGroup.group.map((w, idx) => {
                const isActive = cs.wordLevelHighlight && idx === activeCaptionGroup.activeIdx;
                const isKaraokeLit =
                  cs.wordLevelHighlight &&
                  (cs.animation === 'karaoke' || cs.animation === 'typewriter') &&
                  idx <= activeCaptionGroup.activeIdx;
                const isTypewriterHidden =
                  cs.wordLevelHighlight &&
                  cs.animation === 'typewriter' &&
                  idx > activeCaptionGroup.activeIdx;

                const transformMode = cs.textTransform || (cs.uppercase ? 'uppercase' : 'none');
                const displayWord =
                  transformMode === 'uppercase' || cs.uppercase
                    ? w.word.toUpperCase()
                    : transformMode === 'lowercase'
                      ? w.word.toLowerCase()
                      : transformMode === 'capitalize'
                        ? w.word.charAt(0).toUpperCase() + w.word.slice(1).toLowerCase()
                        : w.word;

                const needBreak = idx > 0 && idx % Math.max(1, cs.wordsPerLine) === 0;
                const speed = cs.animationSpeed ?? 1.0;
                const waveAmp = (cs.waveAmplitude ?? 7) * Math.max(0.55, wysiwygMetrics.domScale);
                const activeScale = cs.activeWordScale ?? 1.1;
                const glowRadius = Math.max(
                  2,
                  Math.round((cs.glowIntensity ?? 14) * Math.max(0.55, wysiwygMetrics.domScale))
                );

                // Continuous 60fps sinusoidal wave displacement when Waving Animation is enabled
                const waveY =
                  cs.animation === 'wave'
                    ? Math.sin(relTime * 6.2 * speed + idx * 0.9) *
                      (isActive ? waveAmp * 0.85 : waveAmp * 0.45)
                    : 0;
                const waveRot =
                  cs.animation === 'wave'
                    ? Math.cos(relTime * 6.2 * speed + idx * 0.9) * (isActive ? 2.8 : 1.2)
                    : 0;

                let wordTransform = 'none';
                if (cs.animation === 'wave') {
                  const sc = isActive ? activeScale : 1;
                  wordTransform = `translateY(${waveY.toFixed(1)}px) rotate(${waveRot.toFixed(1)}deg) scale(${sc})`;
                } else if (isActive) {
                  if (cs.animation === 'bounce') {
                    wordTransform = `translateY(-${Math.round(waveAmp * 0.65)}px) scale(${activeScale})`;
                  } else if (
                    cs.animation === 'pop' ||
                    cs.animation === 'karaoke' ||
                    cs.animation === 'typewriter'
                  ) {
                    wordTransform = `scale(${activeScale})`;
                  } else if (cs.animation === 'glow' || cs.animation === 'neon_pulse') {
                    wordTransform = `scale(${Math.max(1.04, activeScale)})`;
                  }
                }

                const hasActivePill =
                  isActive && (cs.activeWordBgOpacity ?? 0) > 0.02 && Boolean(cs.activeWordBgColor);
                const pillBg = hasActivePill
                  ? hexToRgba(cs.activeWordBgColor || '#10B981', cs.activeWordBgOpacity ?? 0.9)
                  : undefined;

                const wordColor =
                  isActive || isKaraokeLit
                    ? hexToRgba(cs.highlightColor, highlightAlpha)
                    : hexToRgba(cs.textColor, textAlpha);

                const showWordGlow =
                  isActive &&
                  glowAlpha > 0.02 &&
                  (cs.glowIntensity ?? 14) > 0 &&
                  (cs.animation === 'glow' ||
                    cs.animation === 'neon_pulse' ||
                    cs.animation === 'wave' ||
                    cs.glowOpacity !== undefined);

                return (
                  <React.Fragment key={w.id}>
                    {needBreak ? <br /> : null}
                    <span
                      key={isActive ? `${w.id}_active` : w.id}
                      style={{
                        color: wordColor,
                        opacity: isTypewriterHidden ? 0 : 1,
                        marginRight: `${wysiwygMetrics.wordGapPx}px`,
                        backgroundColor: pillBg,
                        padding: hasActivePill
                          ? `${Math.max(1, Math.round(2 * wysiwygMetrics.domScale))}px ${Math.max(
                              4,
                              Math.round(6 * wysiwygMetrics.domScale)
                            )}px`
                          : undefined,
                        borderRadius: hasActivePill
                          ? `${Math.max(3, Math.round(6 * wysiwygMetrics.domScale))}px`
                          : undefined,
                        transform: wordTransform,
                        textShadow: showWordGlow
                          ? `0 0 ${glowRadius}px ${hexToRgba(cs.highlightColor, glowAlpha)}, 0 0 ${Math.round(
                              glowRadius * 0.45
                            )}px ${hexToRgba(cs.highlightColor, glowAlpha)}, 0 2px 6px ${hexToRgba(
                              cs.shadowColor || '#000000',
                              shadowAlpha
                            )}`
                          : undefined,
                      }}
                      className={`inline-block ${
                        cs.animation === 'wave'
                          ? ''
                          : isActive && cs.animation === 'bounce'
                            ? 'animate-caption-bounce'
                            : isActive && cs.animation === 'shake'
                              ? 'animate-caption-shake'
                              : isActive && cs.animation === 'flip'
                                ? 'animate-caption-flip'
                                : 'transition-all duration-75'
                      }`}
                    >
                      {displayWord}
                    </span>
                  </React.Fragment>
                );
              })}
            </div>
            )}
          </div>
          );
        })()}
      </div>

      {/* High-End Transport Controls (Play/Pause, Frame-Step, Scrubber, Loop Line, Speed, Audio & Fullscreen) */}
      {showControls && (
        <div className="w-full mt-3 flex flex-wrap items-center gap-2 px-1">
          <button
            onClick={() => void togglePlay()}
            aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
            className="studio-btn-primary flex items-center justify-center h-9 w-9 rounded-lg text-white shrink-0"
          >
            {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
          </button>

          <button
            onClick={handleRestart}
            aria-label="Restart clip"
            title="Restart clip from 0:00"
            className="flex items-center justify-center h-9 w-8 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-zinc-300 shrink-0 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          {/* Frame-by-Frame Precision Step (-40ms / +40ms) for exact word-onset & H.264 frame inspection */}
          <div className="inline-flex rounded-lg overflow-hidden border border-[#D4AF37]/20 bg-[#0E1913] shrink-0">
            <button
              type="button"
              onClick={() => {
                const next = Math.max(0, Number((relTime - 0.04).toFixed(3)));
                setRelTime(next);
                onTimeUpdate?.(next);
                if (videoRef.current) {
                  videoRef.current.pause();
                  setIsPlaying(false);
                  videoRef.current.currentTime = showingRendered ? next : clip.startTime + next;
                }
              }}
              title="Step back 1 frame (-40ms)"
              className="h-9 w-7 flex items-center justify-center text-zinc-300 hover:bg-[#14241B] hover:text-white transition-colors"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                const next = Math.min(clipDuration, Number((relTime + 0.04).toFixed(3)));
                setRelTime(next);
                onTimeUpdate?.(next);
                if (videoRef.current) {
                  videoRef.current.pause();
                  setIsPlaying(false);
                  videoRef.current.currentTime = showingRendered ? next : clip.startTime + next;
                }
              }}
              title="Step forward 1 frame (+40ms)"
              className="h-9 w-7 flex items-center justify-center text-zinc-300 hover:bg-[#14241B] hover:text-white border-l border-[#D4AF37]/15 transition-colors"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <input
            type="range"
            min={0}
            max={clipDuration}
            step={0.02}
            value={Math.min(clipDuration, relTime)}
            onChange={(e) => {
              const val = Number(e.target.value);
              seekToClipRelative(val);
            }}
            className="flex-1 min-w-[80px] accent-[#10B981] h-1.5 bg-[#132219] rounded-lg cursor-pointer"
          />

          <span className="font-mono text-xs text-zinc-300 tabular-nums whitespace-nowrap shrink-0">
            {formatTimecode(relTime, true)} / {formatTimecode(clipDuration, true)}
          </span>

          {/* Loop Active Caption Line Toggle */}
          {clipSegments.length > 0 && !showingRendered && (
            <button
              type="button"
              onClick={() => setLoopActiveLine((v) => !v)}
              title="Loop current caption line playback continuously while fine-tuning its timing"
              className={`h-9 px-2 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 transition-colors ${
                loopActiveLine
                  ? 'bg-[#059669]/30 border-[#10B981] text-emerald-200'
                  : 'bg-[#0E1913] hover:bg-[#14241B] border-[#D4AF37]/20 text-zinc-300'
              }`}
            >
              <Repeat className="w-3.5 h-3.5 text-[#F5C451]" />
              <span className="hidden sm:inline">Loop Line</span>
            </button>
          )}

          {/* Playback Speed Selector */}
          <select
            value={playbackRate}
            onChange={(e) => setPlaybackRate(Number(e.target.value))}
            title="Preview playback speed"
            className="h-9 px-1.5 rounded-lg bg-[#0E1913] border border-[#D4AF37]/20 font-mono text-[11px] text-[#F5C451] shrink-0"
          >
            <option value={0.5} className="bg-[#0C1510]">0.5×</option>
            <option value={0.75} className="bg-[#0C1510]">0.75×</option>
            <option value={1} className="bg-[#0C1510]">1.0×</option>
            <option value={1.25} className="bg-[#0C1510]">1.25×</option>
            <option value={1.5} className="bg-[#0C1510]">1.5×</option>
            <option value={2} className="bg-[#0C1510]">2.0×</option>
          </select>

          <button
            onClick={() => setIsMuted((m) => !m)}
            aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            className="flex items-center justify-center h-9 w-8 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-zinc-300 shrink-0 transition-colors"
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => {
              const target = containerRef.current || videoRef.current;
              if (!target) return;
              if (document.fullscreenElement) {
                void document.exitFullscreen().catch(() => {});
              } else if (target.requestFullscreen) {
                void target.requestFullscreen().catch(() => {});
              }
            }}
            title="Toggle Fullscreen Preview"
            aria-label="Toggle Fullscreen Preview"
            className="flex items-center justify-center h-9 w-8 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-zinc-300 shrink-0 transition-colors"
          >
            <Maximize className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* LIVE AUDIO WAVEFORM & INTERACTIVE CAPTION SYNC DOCK (Directly below video player) */}
      {canInteractiveAdjustCaptions && !showingRendered && (
        <div className="w-full mt-3 rounded-xl bg-[#07130D] border border-[#10B981]/30 p-3 space-y-2.5 shadow-lg">
          {/* Header Bar: Title + One-Click Auto-Sync to Voice Audio + Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                <AudioWaveform className="w-3.5 h-3.5 text-[#10B981]" />
                Live Audio Waveform &amp; Caption Sync
              </span>
              <span className="text-[11px] text-zinc-400">
                · Drag captions on screen or timeline · Click caption to edit
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={resyncingLive}
                onClick={async () => {
                  setResyncingLive(true);
                  try {
                    if (onResyncAudio) {
                      await onResyncAudio();
                    } else {
                      const res = await api.resyncAudioCaptions(project.id, clip.id, true);
                      const updatedClip = res.project.clips.find((c) => c.id === clip.id);
                      if (updatedClip?.customSegments && onSegmentsChange) {
                        onSegmentsChange(updatedClip.customSegments);
                      }
                    }
                    await loadClipAudioWaveform();
                  } finally {
                    setResyncingLive(false);
                  }
                }}
                title="Run acoustic speech-onset detection & elastic duration calibration to lock all captions to real voice audio"
                className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-[#059669] hover:bg-[#10B981] text-white text-[11px] font-semibold transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {resyncingLive ? (
                  <Loader2 className="w-3 h-3 animate-spin text-[#FEF3C7]" />
                ) : (
                  <Sparkles className="w-3 h-3 text-[#FEF3C7]" />
                )}
                {resyncingLive ? 'Locking to Voice...' : 'Re-Sync to Audio'}
              </button>

              <button
                type="button"
                onClick={() => setShowLiveSyncDock((v) => !v)}
                className="h-7 px-2 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-[10px] font-medium text-zinc-300 whitespace-nowrap shrink-0"
              >
                {showLiveSyncDock ? 'Hide Sync Bar' : 'Show Sync Bar'}
              </button>
            </div>
          </div>

          {showLiveSyncDock && (
            <>
              {/* 1. Zoom, Expand, Snap & Line Edit Toolbar + Zoomable Scrollable Voice Waveform & Time Ruler */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-400 font-mono">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>
                      TIMELINE ({clipSegments.length} lines · drag edges to trim)
                    </span>
                    <span className="text-emerald-300 tabular-nums">
                      · {relTime.toFixed(2)}s / {clipDuration.toFixed(2)}s
                    </span>
                  </div>

                  {/* Zoom (1x–8x), Expand Height & Magnetic Snap Controls */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="inline-flex items-center rounded-md overflow-hidden border border-[#D4AF37]/25 bg-[#09130D]">
                      <button
                        type="button"
                        onClick={() => setTimelineZoom((z) => Math.max(1, Number((z - 0.5).toFixed(1))))}
                        title="Zoom out timeline"
                        className="px-1.5 py-1 text-zinc-300 hover:bg-[#13261C] hover:text-white"
                      >
                        <ZoomOut className="w-3 h-3" />
                      </button>
                      {([1, 2, 4, 8] as const).map((presetZ) => (
                        <button
                          key={presetZ}
                          type="button"
                          onClick={() => setTimelineZoom(presetZ)}
                          className={`px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                            Math.abs(timelineZoom - presetZ) < 0.25
                              ? 'bg-[#059669] text-white'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {presetZ === 1 ? 'Fit' : `${presetZ}x`}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setTimelineZoom((z) => Math.min(8, Number((z + 0.5).toFixed(1))))}
                        title="Zoom in timeline"
                        className="px-1.5 py-1 text-zinc-300 hover:bg-[#13261C] hover:text-white"
                      >
                        <ZoomIn className="w-3 h-3" />
                      </button>
                    </div>

                    <input
                      type="range"
                      min={1}
                      max={8}
                      step={0.5}
                      value={timelineZoom}
                      onChange={(e) => setTimelineZoom(Number(e.target.value))}
                      title={`Timeline Zoom: ${timelineZoom}x`}
                      aria-label="Timeline Zoom"
                      className="w-16 accent-[#10B981] h-1 bg-[#132219] rounded cursor-pointer hidden sm:block"
                    />

                    <button
                      type="button"
                      onClick={() => setSnapEnabled((v) => !v)}
                      title="Toggle magnetic snapping to playhead, speech islands, and neighboring captions"
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold transition-colors ${
                        snapEnabled
                          ? 'bg-[#059669]/25 border-[#10B981]/60 text-emerald-200'
                          : 'bg-[#0E1913] border-white/10 text-zinc-400'
                      }`}
                    >
                      <Magnet className="w-3 h-3 text-[#F5C451]" />
                      Snap {snapEnabled ? 'ON' : 'OFF'}
                    </button>

                    <button
                      type="button"
                      onClick={() => setTimelineExpanded((v) => !v)}
                      title={timelineExpanded ? 'Switch to compact timeline height' : 'Expand timeline height for detailed editing'}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#D4AF37]/25 bg-[#0E1913] hover:bg-[#15261D] text-[10px] font-semibold text-zinc-200 transition-colors"
                    >
                      {timelineExpanded ? (
                        <>
                          <Minimize2 className="w-3 h-3 text-[#F5C451]" />
                          Compact
                        </>
                      ) : (
                        <>
                          <Maximize2 className="w-3 h-3 text-[#F5C451]" />
                          Expand
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Structural Segment Action Bar: Split at Playhead (S), Merge with Next, Delete Line + Shortcut Hint */}
                {onSegmentsChange && (
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        disabled={!focusedSyncSegment && !activeCaptionGroup?.segment}
                        onClick={handleSplitAtPlayhead}
                        title="Split active caption line at current playhead (Shortcut: S)"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#0E1F16] hover:bg-[#152E21] disabled:opacity-40 border border-[#10B981]/35 font-semibold text-emerald-200 transition-colors"
                      >
                        <Scissors className="w-3 h-3 text-[#F5C451]" />
                        Split at Playhead (S)
                      </button>
                      <button
                        type="button"
                        disabled={
                          !focusedSyncSegment ||
                          clipSegments.findIndex((s) => s.id === focusedSyncSegment.id) >= clipSegments.length - 1
                        }
                        onClick={handleMergeWithNext}
                        title="Merge selected caption line with the next caption line"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#0E1913] hover:bg-[#14241B] disabled:opacity-40 border border-[#D4AF37]/25 font-medium text-zinc-200 transition-colors"
                      >
                        <Merge className="w-3 h-3 text-[#10B981]" />
                        Merge with Next
                      </button>
                      <button
                        type="button"
                        disabled={!focusedSyncSegment || clipSegments.length <= 1}
                        onClick={handleDeleteFocusedLine}
                        title="Delete focused caption line"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-rose-950/35 hover:bg-rose-900/45 disabled:opacity-40 border border-rose-500/30 font-medium text-rose-200 transition-colors"
                      >
                        <Trash2 className="w-3 h-3 text-rose-400" />
                        Delete Line
                      </button>
                    </div>
                    <span className="font-mono text-[9px] text-zinc-500 hidden md:inline">
                      Shortcuts: Space = Play/Pause · S = Split · [ / ] = ±100ms
                    </span>
                  </div>
                )}

                {/* Horizontal Scroll Container for Zoomed Time Ruler + Waveform + Caption Track */}
                <div
                  ref={timelineScrollRef}
                  className="w-full overflow-x-auto rounded-lg bg-[#040B07] border border-[#10B981]/25"
                >
                  <div
                    style={{ width: `${timelineZoom * 100}%`, minWidth: '100%' }}
                    className="relative"
                  >
                    {/* Clickable Time Ruler */}
                    {(() => {
                      const visibleDur = clipDuration / Math.max(1, timelineZoom);
                      const tickStep =
                        visibleDur <= 6
                          ? 0.5
                          : visibleDur <= 15
                            ? 1
                            : visibleDur <= 35
                              ? 2
                              : visibleDur <= 90
                                ? 5
                                : 10;
                      const ticks: number[] = [];
                      for (let t = 0; t <= clipDuration + 0.001; t += tickStep) {
                        ticks.push(Number(t.toFixed(2)));
                      }
                      return (
                        <div
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            const clickRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(100, rect.width)));
                            seekToClipRelative(clickRatio * clipDuration);
                          }}
                          title="Click anywhere on the time ruler to seek"
                          className="relative h-5 w-full border-b border-[#10B981]/20 bg-[#06110B] cursor-pointer select-none overflow-hidden"
                        >
                          {ticks.map((t) => {
                            const pct = Math.min(99.5, (t / clipDuration) * 100);
                            return (
                              <div
                                key={t}
                                style={{ left: `${pct}%` }}
                                className="absolute top-0 bottom-0 flex items-center pl-1 border-l border-white/15 pointer-events-none"
                              >
                                <span className="font-mono text-[9px] text-zinc-400 tabular-nums whitespace-nowrap">
                                  {formatTimecode(t, tickStep < 1)}
                                </span>
                              </div>
                            );
                          })}
                          {/* Ruler Playhead Marker */}
                          <div
                            style={{ left: `${Math.max(0, Math.min(100, (relTime / clipDuration) * 100))}%` }}
                            className="absolute top-0 bottom-0 w-0.5 bg-[#F5C451] z-20 pointer-events-none"
                          />
                        </div>
                      );
                    })()}

                    {/* Inner Waveform & Caption Segments Track (Expanded h-32 vs Compact h-16) */}
                    <div
                      ref={waveformTrackRef}
                      onClick={(e) => {
                        if (timelineDragState) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const clickRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(100, rect.width)));
                        seekToClipRelative(clickRatio * clipDuration);
                      }}
                      className={`relative ${timelineExpanded ? 'h-32' : 'h-16'} w-full overflow-hidden cursor-pointer select-none transition-[height] duration-150`}
                    >
                      {/* Acoustic Speech Island Highlights */}
                      {speechIslands.map((isl, idx) => {
                        const leftPct = Math.max(0, Math.min(100, (isl.start / clipDuration) * 100));
                        const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((isl.end - isl.start) / clipDuration) * 100));
                        return (
                          <div
                            key={`isl_${idx}`}
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            className="absolute inset-y-0 bg-[#10B981]/[0.06] border-x border-[#10B981]/15 pointer-events-none"
                          />
                        );
                      })}

                      {/* Voice Peak Waveform Bars */}
                      <div className="absolute inset-0 flex items-end justify-between px-0.5 pb-1 pt-5 gap-[1px] pointer-events-none">
                        {(waveformPeaks.length > 0 ? waveformPeaks : Array.from({ length: 100 }, () => 25)).map(
                          (peak, idx, arr) => {
                            const barTime = ((idx + 0.5) / arr.length) * clipDuration;
                            const isPassed = barTime <= relTime;
                            const isVoicePeak = peak >= 28;
                            return (
                              <div
                                key={idx}
                                style={{ height: `${Math.max(10, Math.min(100, peak))}%` }}
                                className={`flex-1 rounded-t-[1px] transition-colors ${
                                  isPassed
                                    ? isVoicePeak
                                      ? 'bg-[#10B981]/75'
                                      : 'bg-[#10B981]/30'
                                    : isVoicePeak
                                      ? 'bg-[#D4AF37]/55'
                                      : 'bg-zinc-700/40'
                                }`}
                              />
                            );
                          }
                        )}
                      </div>

                      {/* Draggable Caption Phrase Blocks on top of Waveform */}
                      {clipSegments.map((seg) => {
                        const relStart = Math.max(0, seg.start - clip.startTime);
                        const relEnd = Math.min(clipDuration, Math.max(relStart + 0.15, seg.end - clip.startTime));
                        const leftPct = Math.max(0, Math.min(99, (relStart / clipDuration) * 100));
                        const widthPct = Math.max(1.5, Math.min(100 - leftPct, ((relEnd - relStart) / clipDuration) * 100));
                        const isFocused = focusedSyncSegment?.id === seg.id;
                        const isPlayingNow = activeCaptionGroup?.segmentId === seg.id;

                        return (
                          <div
                            key={seg.id}
                            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedSyncSegId(seg.id);
                              seekToClipRelative(relStart + 0.02);
                            }}
                            onPointerDown={(e) => {
                              if (!onSegmentsChange) return;
                              e.stopPropagation();
                              setSelectedSyncSegId(seg.id);
                              setTimelineDragState({
                                segId: seg.id,
                                mode: 'move',
                                initialClientX: e.clientX,
                                initialStart: seg.start,
                                initialEnd: seg.end,
                              });
                            }}
                            title={`${seg.text} (${relStart.toFixed(2)}s → ${relEnd.toFixed(2)}s)\nDrag body to move · Drag left/right edges to trim`}
                            className={`absolute top-1.5 bottom-1.5 rounded-md border flex items-center justify-between overflow-hidden transition-colors ${
                              onSegmentsChange ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
                            } ${
                              isPlayingNow
                                ? 'bg-[#059669]/75 border-[#F5C451] text-white z-20 shadow-md'
                                : isFocused
                                  ? 'bg-[#10B981]/45 border-[#10B981] text-emerald-100 z-10'
                                  : 'bg-[#0F2419]/75 border-[#10B981]/35 text-zinc-200 hover:bg-[#143323]/85'
                            }`}
                          >
                            {/* Left Edge Start Trim Handle */}
                            {onSegmentsChange && (
                              <div
                                onPointerDown={(e) => {
                                  e.stopPropagation();
                                  setSelectedSyncSegId(seg.id);
                                  setTimelineDragState({
                                    segId: seg.id,
                                    mode: 'start',
                                    initialClientX: e.clientX,
                                    initialStart: seg.start,
                                    initialEnd: seg.end,
                                  });
                                }}
                                title="Drag left edge to adjust caption start time"
                                className="w-1.5 h-full bg-[#F5C451]/70 hover:bg-[#F5C451] cursor-ew-resize shrink-0"
                              />
                            )}

                            <div className="flex-1 min-w-0 px-1.5 flex flex-col justify-center overflow-hidden">
                              <span
                                className={`text-[10px] font-medium select-none ${
                                  timelineExpanded ? 'line-clamp-2 leading-tight' : 'truncate'
                                }`}
                              >
                                {seg.text}
                              </span>
                              {timelineExpanded && (
                                <span className="font-mono text-[8px] text-emerald-200/80 tabular-nums mt-0.5 truncate">
                                  {relStart.toFixed(2)}s–{relEnd.toFixed(2)}s · {seg.words.length}w
                                </span>
                              )}
                            </div>

                            {/* Right Edge End Trim Handle */}
                            {onSegmentsChange && (
                              <div
                                onPointerDown={(e) => {
                                  e.stopPropagation();
                                  setSelectedSyncSegId(seg.id);
                                  setTimelineDragState({
                                    segId: seg.id,
                                    mode: 'end',
                                    initialClientX: e.clientX,
                                    initialStart: seg.start,
                                    initialEnd: seg.end,
                                  });
                                }}
                                title="Drag right edge to adjust caption end time"
                                className="w-1.5 h-full bg-[#F5C451]/70 hover:bg-[#F5C451] cursor-ew-resize shrink-0"
                              />
                            )}
                          </div>
                        );
                      })}

                      {/* Live Playhead Vertical Indicator */}
                      <div
                        style={{ left: `${Math.max(0, Math.min(100, (relTime / clipDuration) * 100))}%` }}
                        className="absolute inset-y-0 w-0.5 bg-[#F5C451] shadow-[0_0_8px_#F5C451] z-30 pointer-events-none"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* 2. Per-Word Live Timing Handles for Focused Caption Line */}
              {focusedSyncSegment && onSegmentsChange && (
                <div className="p-2 rounded-lg bg-[#0A1811] border border-[#D4AF37]/20 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                    <span className="font-semibold text-emerald-300 truncate max-w-[65%]">
                      Active Line Words: &ldquo;{focusedSyncSegment.text}&rdquo;
                    </span>
                    <span className="font-mono text-zinc-400 tabular-nums">
                      {Math.max(0, focusedSyncSegment.start - clip.startTime).toFixed(2)}s →{' '}
                      {Math.max(0, focusedSyncSegment.end - clip.startTime).toFixed(2)}s (drag dividers between words or ±30ms)
                    </span>
                  </div>

                  <div
                    ref={wordLaneRef}
                    className="flex flex-wrap items-center gap-1 pt-0.5"
                  >
                    {focusedSyncSegment.words.map((w, wIdx) => {
                      const absNow = clip.startTime + relTime;
                      const isWordSpeaking = absNow >= w.start - 0.02 && absNow <= w.end + 0.02;
                      const relWStart = Math.max(0, w.start - clip.startTime);
                      const relWEnd = Math.max(0, w.end - clip.startTime);

                      const nudgeSingleWord = (deltaSec: number) => {
                        commitSegmentsUpdate((list) =>
                          list.map((seg) => {
                            if (seg.id !== focusedSyncSegment.id) return seg;
                            const words = seg.words.map((item) => ({ ...item }));
                            const cur = words[wIdx];
                            if (!cur) return seg;
                            const dur = Math.max(0.06, cur.end - cur.start);
                            const nextStart = Number(
                              Math.max(seg.start, Math.min(seg.end - 0.06, cur.start + deltaSec)).toFixed(3)
                            );
                            const nextEnd = Number(Math.min(seg.end, nextStart + dur).toFixed(3));
                            cur.start = nextStart;
                            cur.end = nextEnd;
                            if (wIdx > 0 && words[wIdx - 1].end > nextStart) {
                              words[wIdx - 1].end = nextStart;
                            }
                            if (wIdx + 1 < words.length && words[wIdx + 1].start < nextEnd) {
                              words[wIdx + 1].start = nextEnd;
                            }
                            return clampSegmentWords({ ...seg, words });
                          })
                        );
                      };

                      return (
                        <React.Fragment key={w.id || `${focusedSyncSegment.id}_w_${wIdx}`}>
                          <div
                            onClick={() => seekToClipRelative(relWStart)}
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] cursor-pointer transition-colors ${
                              isWordSpeaking
                                ? 'bg-[#059669]/35 border-[#F5C451] text-white font-semibold'
                                : 'bg-[#0E1D15] border-[#10B981]/25 text-zinc-200 hover:border-[#10B981]/60'
                            }`}
                          >
                            <span>{w.word}</span>
                            <span className="font-mono text-[9px] text-zinc-400 tabular-nums">
                              {relWStart.toFixed(2)}s-{relWEnd.toFixed(2)}s
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                nudgeSingleWord(-0.03);
                              }}
                              title="Shift this word 30ms earlier"
                              className="px-1 rounded bg-black/40 hover:bg-black/70 text-[9px] font-mono text-zinc-300"
                            >
                              -30ms
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                nudgeSingleWord(0.03);
                              }}
                              title="Shift this word 30ms later"
                              className="px-1 rounded bg-black/40 hover:bg-black/70 text-[9px] font-mono text-emerald-300"
                            >
                              +30ms
                            </button>
                          </div>

                          {/* Draggable Word Boundary Handle between wordIdx and wordIdx + 1 */}
                          {wIdx < focusedSyncSegment.words.length - 1 && (
                            <div
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                setWordBoundaryDrag({
                                  segId: focusedSyncSegment.id,
                                  wordIdx: wIdx,
                                  initialClientX: e.clientX,
                                  initialBoundaryTime: w.end,
                                });
                              }}
                              title="Drag left or right to adjust boundary timing between these two words"
                              className="h-6 w-2 rounded bg-[#D4AF37]/30 hover:bg-[#F5C451] cursor-ew-resize flex items-center justify-center text-[9px] text-black font-bold select-none"
                            >
                              ⋮
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 3. Live Tap-to-Sync Buttons + Quick Nudge (-100ms/-50ms/+50ms/+100ms) + Ripple Shift From Here Onward */}
              {onSegmentsChange && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#10B981]/15">
                  {/* Tap-to-Sync while video plays */}
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={handleTapStampStart}
                      title="Stamp active caption line's Start timestamp to the current audio playhead"
                      className="h-7 px-2.5 rounded-md bg-[#0E1F16] hover:bg-[#142E21] border border-[#10B981]/40 text-[10px] font-semibold text-emerald-200 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <Clock className="w-3 h-3 text-[#10B981]" />
                      Stamp Start Now
                    </button>
                    <button
                      type="button"
                      onClick={handleTapStampEndAndNext}
                      title="Stamp active caption line's End timestamp to current audio playhead and advance to next line"
                      className="h-7 px-2.5 rounded-md bg-[#0E1F16] hover:bg-[#142E21] border border-[#D4AF37]/40 text-[10px] font-semibold text-[#FEF3C7] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <Clock className="w-3 h-3 text-[#F5C451]" />
                      Stamp End &amp; Next
                    </button>
                    <button
                      type="button"
                      onClick={handleBringLineToPlayhead}
                      title="Snap active caption line (and following lines if Ripple is active) to start right at current playhead"
                      className="h-7 px-2 rounded-md bg-[#0E1913] hover:bg-[#14241B] border border-white/15 text-[10px] font-medium text-zinc-200 whitespace-nowrap shrink-0"
                    >
                      Snap to Playhead
                    </button>
                  </div>

                  {/* Scope Selector (Active Line | From Here Onward Ripple | All Captions) + Quick Nudge */}
                  <div className="flex flex-wrap items-center gap-1">
                    <div className="inline-flex rounded-md overflow-hidden border border-[#D4AF37]/25 bg-[#09130D]">
                      {(
                        [
                          ['active', 'Active Line'],
                          ['ripple', 'From Here Onward'],
                          ['all', 'All Lines'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setShiftScope(id)}
                          className={`px-2 py-1 text-[10px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                            shiftScope === id
                              ? 'bg-[#059669] text-white font-semibold'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {([-100, -50, 50, 100] as const).map((delta) => (
                      <button
                        key={delta}
                        type="button"
                        onClick={() => handleLiveNudgeTiming(delta)}
                        className="h-7 px-2 rounded-md bg-[#0E1913] hover:bg-[#15281E] border border-[#D4AF37]/25 font-mono text-[10px] font-semibold text-zinc-200 tabular-nums whitespace-nowrap shrink-0"
                      >
                        {delta > 0 ? `+${delta}ms` : `${delta}ms`}
                      </button>
                    ))}

                    <div className="inline-flex items-center gap-1">
                      <input
                        type="number"
                        step={10}
                        min={-10000}
                        max={10000}
                        value={customShiftMs}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (!Number.isNaN(v)) setCustomShiftMs(v);
                        }}
                        aria-label="Custom shift milliseconds"
                        className="w-16 h-7 px-1.5 rounded-md bg-[#09140E] border border-[#D4AF37]/30 font-mono text-[10px] text-[#F5C451] text-right tabular-nums focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleLiveNudgeTiming(customShiftMs)}
                        className="h-7 px-2 rounded-md bg-[#059669]/30 hover:bg-[#059669]/50 border border-[#10B981]/45 text-[10px] font-semibold text-emerald-200 whitespace-nowrap shrink-0"
                      >
                        Shift ms
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
