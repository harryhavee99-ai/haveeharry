import React, { useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Loader2,
  AlertCircle,
  Play,
  RefreshCw,
  Search,
  ArrowRight,
  UploadCloud,
  Captions,
  Download,
} from 'lucide-react';
import type { ClipRecord, NavPage, ProjectRecord } from '../../shared/types.ts';
import { getCanvasFontStack, isAudioProject } from '../../shared/presets.ts';
import {
  formatAssCanonical,
  formatJsonCanonical,
  formatSrtCanonical,
  formatTxtCanonical,
  formatVttCanonical,
  formatWordCase,
  getActiveWordGroupAtTime,
  getCanonicalCaptionStyle,
} from '../../shared/captionSync.ts';
import { formatDurationHuman, formatTimecode, formatTimestamp, isRtlText } from '../lib/format.ts';
import { AiModelSelector } from '../components/AiModelSelector.tsx';

interface AnalysisPageProps {
  project: ProjectRecord | null;
  onResumeOrStart: (projectId: string, restartHighlightsOnly?: boolean) => Promise<void>;
  onNavigate: (page: NavPage) => void;
}

export function AnalysisPage({ project, onResumeOrStart, onNavigate }: AnalysisPageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [triggering, setTriggering] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [mediaPlaying, setMediaPlaying] = useState(false);
  const [mediaCurrentTime, setMediaCurrentTime] = useState(0);

  React.useEffect(() => {
    setVideoError(false);
    setMediaPlaying(false);
    setMediaCurrentTime(0);
  }, [project?.id, project?.sourceUrl]);

  React.useEffect(() => {
    if (!mediaPlaying) return;
    let rafId = 0;
    const tick = () => {
      if (videoRef.current) {
        setMediaCurrentTime(videoRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [mediaPlaying]);

  const effectiveTranscript = useMemo(() => {
    if (!project) return [];
    const fullClip = project.clips.find((c) => c.isFullVideoCaption);
    if (fullClip?.customSegments && fullClip.customSegments.length > 0) {
      return fullClip.customSegments;
    }
    if (
      project.clips.length === 1 &&
      project.clips[0].customSegments &&
      project.clips[0].customSegments.length > 0
    ) {
      return project.clips[0].customSegments;
    }
    if (project.transcript && project.transcript.length > 0) {
      const editedMap = new Map<string, (typeof project.transcript)[number]>();
      for (const c of project.clips) {
        for (const seg of c.customSegments || []) {
          editedMap.set(seg.id, seg);
        }
      }
      if (editedMap.size > 0) {
        return project.transcript.map((s) => editedMap.get(s.id) || s);
      }
    }
    return project.transcript || [];
  }, [project]);

  const filteredTranscript = useMemo(() => {
    if (!project) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return effectiveTranscript;
    return effectiveTranscript.filter(
      (s) => s.text.toLowerCase().includes(q) || s.speaker.toLowerCase().includes(q)
    );
  }, [project, effectiveTranscript, searchQuery]);

  const canonicalClip = useMemo(
    () => (project ? project.clips.find((c) => c.isFullVideoCaption) || project.clips[0] || null : null),
    [project]
  );
  const canonicalStyle = useMemo(
    () => getCanonicalCaptionStyle(project, canonicalClip),
    [project, canonicalClip]
  );

  if (!project) {
    return (
      <div className="p-12 rounded-2xl studio-panel text-center">
        <h2 className="font-display text-lg font-semibold text-white">No Active Project Selected</h2>
        <p className="mt-1.5 text-sm text-zinc-400">
          Upload a video first to inspect the AI transcription, scene detection, and highlight pipeline.
        </p>
        <button
          onClick={() => onNavigate('upload')}
          className="mt-5 studio-btn-primary inline-flex items-center gap-2 h-10 px-5 rounded-lg text-sm font-medium text-white"
        >
          <UploadCloud className="w-4 h-4" /> Upload Video
        </button>
      </div>
    );
  }

  const completedStages = project.pipelineStages.filter((s) => s.status === 'completed').length;
  const overallProgress = Math.round(
    project.pipelineStages.reduce((sum, s) => sum + s.progress, 0) /
      Math.max(1, project.pipelineStages.length)
  );

  const activeCaptionGroup = getActiveWordGroupAtTime(
    effectiveTranscript,
    canonicalStyle,
    0,
    Math.max(0, mediaCurrentTime)
  );
  const activeCaptionSegment =
    activeCaptionGroup?.segment ||
    effectiveTranscript.find(
      (s) => mediaCurrentTime >= s.start - 0.05 && mediaCurrentTime <= s.end + 0.1
    ) ||
    null;

  const jumpToTime = (sec: number) => {
    if (videoRef.current && !videoError) {
      try {
        videoRef.current.currentTime = sec;
        setMediaCurrentTime(sec);
        void videoRef.current.play().catch(() => {});
      } catch {
        // ignore seek errors when media is not yet ready
      }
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

  const handleDownloadSubtitle = (format: 'srt' | 'vtt' | 'txt' | 'json' | 'ass') => {
    if (effectiveTranscript.length === 0) return;
    const baseName = (project.name || 'captions').replace(/[^a-zA-Z0-9-_]/g, '_') || 'captions';
    const dummyClip: ClipRecord =
      canonicalClip ||
      ({
        id: project.id,
        projectId: project.id,
        title: project.name,
        startTime: 0,
        endTime: project.metadata?.duration || 30,
        captionStyle: canonicalStyle,
        framing: { aspectRatio: project.analysisConfig.aspectRatio },
      } as ClipRecord);

    if (format === 'srt') {
      triggerDownloadFile(
        formatSrtCanonical({
          project,
          clip: dummyClip,
          segments: effectiveTranscript,
          style: canonicalStyle,
        }),
        `${baseName}.srt`,
        'text/plain;charset=utf-8'
      );
    } else if (format === 'vtt') {
      triggerDownloadFile(
        formatVttCanonical({
          project,
          clip: dummyClip,
          segments: effectiveTranscript,
          style: canonicalStyle,
        }),
        `${baseName}.vtt`,
        'text/vtt;charset=utf-8'
      );
    } else if (format === 'txt') {
      triggerDownloadFile(
        formatTxtCanonical({
          project,
          clip: dummyClip,
          segments: effectiveTranscript,
          style: canonicalStyle,
          includeTimestamps: true,
        }),
        `${baseName}.txt`,
        'text/plain;charset=utf-8'
      );
    } else if (format === 'json') {
      triggerDownloadFile(
        formatJsonCanonical({
          project,
          clip: dummyClip,
          segments: effectiveTranscript,
          style: canonicalStyle,
        }),
        `${baseName}.json`,
        'application/json;charset=utf-8'
      );
    } else if (format === 'ass') {
      triggerDownloadFile(
        formatAssCanonical({
          project,
          clip: dummyClip,
          segments: effectiveTranscript,
          style: canonicalStyle,
        }),
        `${baseName}.ass`,
        'text/plain;charset=utf-8'
      );
    }
  };

  const handleAction = async (highlightsOnly = false) => {
    setTriggering(true);
    try {
      await onResumeOrStart(project.id, highlightsOnly);
    } finally {
      setTriggering(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold text-white truncate">
            AI Video Intelligence Pipeline
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-400 tabular-nums">
            <span className="text-zinc-200 font-medium">{project.name}</span>
            <span aria-hidden="true">·</span>
            <span>{project.metadata ? formatDurationHuman(project.metadata.duration) : 'Probing...'}</span>
            <span aria-hidden="true">·</span>
            <span>
              {completedStages} of {project.pipelineStages.length} stages completed ({overallProgress}%)
            </span>
            {project.detectedLanguage && (
              <>
                <span aria-hidden="true">·</span>
                <span>Language: {project.detectedLanguage}</span>
              </>
            )}
            {project.processingJobId && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-[11px] text-zinc-500">
                  Job {project.processingJobId.slice(0, 8)}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <AiModelSelector compact />
          {(project.status === 'failed' || project.status === 'uploaded') && (
            <button
              onClick={() => void handleAction(false)}
              disabled={triggering}
              className="studio-btn-primary inline-flex items-center gap-2 h-10 px-4 rounded-lg text-sm font-medium text-white whitespace-nowrap"
            >
              {triggering ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              {project.status === 'failed' ? 'Retry Processing' : 'Start AI Analysis'}
            </button>
          )}
          {project.status === 'ready' && (
            <>
              {project.analysisConfig.mode === 'captions_only' ? (
                <button
                  onClick={() => onNavigate('captions')}
                  className="studio-btn-primary inline-flex items-center gap-2 h-10 px-4 rounded-lg text-sm font-semibold text-white whitespace-nowrap"
                >
                  <Captions className="w-4 h-4 text-[#FEF3C7]" />
                  Open Caption Studio &amp; Download
                  <ArrowRight className="w-4 h-4 text-[#FEF3C7]" />
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void handleAction(true)}
                    disabled={triggering}
                    className="inline-flex items-center gap-2 h-10 px-3.5 rounded-lg bg-[#0E1913] hover:bg-[#14241B] border border-[#D4AF37]/20 text-xs font-medium text-zinc-200 whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-[#F5C451]" />
                    Re-Select Highlights
                  </button>
                  <button
                    onClick={() => onNavigate('clips')}
                    className="studio-btn-primary inline-flex items-center gap-2 h-10 px-4 rounded-lg text-sm font-semibold text-white whitespace-nowrap"
                  >
                    View {project.clips.length} Clips
                    <ArrowRight className="w-4 h-4 text-[#FEF3C7]" />
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {project.errorMessage && (
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-sm text-red-200">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-red-100">
                Processing failed{project.failedStage ? ` at stage: ${project.failedStage}` : ''}
              </div>
              <p className="mt-0.5 text-red-200/90">{project.errorMessage}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <AiModelSelector compact />
            <button
              onClick={() => void handleAction(false)}
              disabled={triggering}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-400/35 text-xs font-semibold text-white whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${triggering ? 'animate-spin' : ''}`} />
              Retry From Failed Stage
            </button>
          </div>
        </div>
      )}

      {/* Stage Checkpoints + Source Player */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* 7-Stage Pipeline Progress */}
        <div className="xl:col-span-5 p-5 rounded-xl studio-panel space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-white">
              Background Processing Stages
            </h2>
            <span className="font-mono text-xs text-[#F5C451] tabular-nums">
              {overallProgress}%
            </span>
          </div>

          <div className="h-2 rounded-full bg-[#132219] overflow-hidden">
            <div
              style={{ width: `${overallProgress}%` }}
              className="h-full bg-gradient-to-r from-[#059669] via-[#10B981] to-[#D4AF37] transition-[width] duration-300"
            />
          </div>

          <div className="space-y-3 pt-1">
            {project.pipelineStages.map((stage) => (
              <div
                key={stage.key}
                className="flex items-start gap-3 py-2 border-b border-[#D4AF37]/10 last:border-b-0"
              >
                <div className="mt-0.5 shrink-0">
                  {stage.status === 'completed' && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  )}
                  {stage.status === 'running' && (
                    <Loader2 className="w-4 h-4 text-[#F5C451] animate-spin" />
                  )}
                  {stage.status === 'failed' && (
                    <AlertCircle className="w-4 h-4 text-red-400" />
                  )}
                  {stage.status === 'pending' && <Circle className="w-4 h-4 text-zinc-600" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-zinc-100">{stage.label}</span>
                    <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                      {stage.progress}%
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-400 leading-relaxed">{stage.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Right: Source Video/Audio + Timestamped Transcript */}
        <div className="xl:col-span-7 space-y-5">
          {(project.sourceUrl || project.audioUrl || project.browserProxyStatus === 'transcoding' || project.thumbnailUrl) && (
            <div className="rounded-xl studio-panel overflow-hidden">
              {isAudioProject(project) ? (
                <div className="p-5 bg-gradient-to-br from-[#06150E] via-[#091D14] to-[#040B08] space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-[#059669]/25 border border-[#10B981]/40 text-[11px] font-semibold text-emerald-300">
                      Audio Stream · Live Synchronized Captions
                    </span>
                    <span className="font-mono text-xs text-[#F5C451] tabular-nums">
                      {formatTimestamp(mediaCurrentTime)} /{' '}
                      {project.metadata ? formatDurationHuman(project.metadata.duration) : 'Audio'}
                    </span>
                  </div>

                  {/* Live Synchronized Subtitle Teleprompter Overlay for Audio */}
                  <div className="min-h-[76px] rounded-xl bg-[#040A07]/95 border border-[#D4AF37]/35 px-4 py-3 flex flex-col items-center justify-center text-center">
                    {activeCaptionGroup ? (
                      <p
                        dir={isRtlText(activeCaptionGroup.group.map((w) => w.word).join(' ')) ? 'rtl' : 'ltr'}
                        style={{
                          fontFamily: getCanvasFontStack(
                            canonicalStyle.fontFamily,
                            activeCaptionGroup.group.map((w) => w.word).join(' ')
                          ),
                          fontWeight: canonicalStyle.fontWeight,
                          fontStyle: canonicalStyle.italic ? 'italic' : 'normal',
                          backgroundColor:
                            canonicalStyle.backgroundOpacity > 0.04
                              ? canonicalStyle.backgroundColor
                              : undefined,
                          WebkitTextStroke:
                            canonicalStyle.strokeWidth > 0
                              ? `${Math.min(2, canonicalStyle.strokeWidth * 0.4)}px ${canonicalStyle.strokeColor}`
                              : undefined,
                        }}
                        className="text-base px-3 py-1 rounded-lg leading-snug inline-block"
                      >
                        {activeCaptionGroup.group.map((w, idx) => {
                          const isWordActive =
                            canonicalStyle.wordLevelHighlight && idx === activeCaptionGroup.activeIdx;
                          const label = formatWordCase(w.word, canonicalStyle);
                          const needBreak =
                            idx > 0 && idx % Math.max(1, canonicalStyle.wordsPerLine || 4) === 0;
                          return (
                            <React.Fragment key={w.id || idx}>
                              {needBreak && <br />}
                              <span
                                style={{
                                  color: isWordActive
                                    ? canonicalStyle.highlightColor
                                    : canonicalStyle.textColor,
                                  backgroundColor:
                                    isWordActive && (canonicalStyle.activeWordBgOpacity ?? 0) > 0.05
                                      ? canonicalStyle.activeWordBgColor
                                      : isWordActive
                                        ? 'rgba(245, 196, 81, 0.16)'
                                        : 'transparent',
                                }}
                                className={`inline-block mx-0.5 px-1 rounded ${
                                  isWordActive ? 'font-extrabold scale-105' : ''
                                }`}
                              >
                                {label}
                              </span>
                            </React.Fragment>
                          );
                        })}
                      </p>
                    ) : project.status === 'analyzing' ? (
                      <span className="inline-flex items-center gap-2 text-xs text-[#F5C451]">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Transcribing audio &amp; syncing phrase timestamps...
                      </span>
                    ) : (
                      <span className="text-xs text-zinc-400">
                        {project.transcript.length > 0
                          ? 'Play audio to watch synchronized captions highlight live'
                          : 'Waiting for audio transcription...'}
                      </span>
                    )}
                  </div>

                  <audio
                    ref={videoRef as React.RefObject<HTMLAudioElement | null>}
                    src={project.audioUrl || project.sourceUrl}
                    controls
                    preload="metadata"
                    onPlay={() => setMediaPlaying(true)}
                    onPause={() => setMediaPlaying(false)}
                    onEnded={() => setMediaPlaying(false)}
                    onTimeUpdate={(e) => setMediaCurrentTime(e.currentTarget.currentTime)}
                    className="w-full h-10"
                  />
                </div>
              ) : (
                <div className="aspect-video bg-black relative">
                  {project.sourceUrl && !videoError ? (
                    <>
                      <video
                        ref={videoRef}
                        src={project.sourceUrl}
                        poster={project.thumbnailUrl}
                        controls
                        playsInline
                        preload="metadata"
                        onPlay={() => setMediaPlaying(true)}
                        onPause={() => setMediaPlaying(false)}
                        onEnded={() => setMediaPlaying(false)}
                        onTimeUpdate={(e) => setMediaCurrentTime(e.currentTarget.currentTime)}
                        onError={() => setVideoError(true)}
                        className="w-full h-full object-contain"
                      />
                      {activeCaptionGroup && (
                        <div className="pointer-events-none absolute inset-x-4 bottom-12 z-20 flex justify-center">
                          <div
                            dir={isRtlText(activeCaptionGroup.group.map((w) => w.word).join(' ')) ? 'rtl' : 'ltr'}
                            style={{
                              fontFamily: getCanvasFontStack(
                                canonicalStyle.fontFamily,
                                activeCaptionGroup.group.map((w) => w.word).join(' ')
                              ),
                              fontWeight: canonicalStyle.fontWeight,
                              fontStyle: canonicalStyle.italic ? 'italic' : 'normal',
                              backgroundColor:
                                canonicalStyle.backgroundOpacity > 0.04
                                  ? canonicalStyle.backgroundColor
                                  : 'rgba(5, 10, 7, 0.78)',
                              WebkitTextStroke:
                                canonicalStyle.strokeWidth > 0
                                  ? `${Math.min(2, canonicalStyle.strokeWidth * 0.35)}px ${canonicalStyle.strokeColor}`
                                  : undefined,
                            }}
                            className="px-4 py-2 rounded-xl border border-[#D4AF37]/40 text-center shadow-2xl max-w-[92%]"
                          >
                            <p className="text-sm sm:text-base leading-snug">
                              {activeCaptionGroup.group.map((w, idx) => {
                                const isWordActive =
                                  canonicalStyle.wordLevelHighlight && idx === activeCaptionGroup.activeIdx;
                                const label = formatWordCase(w.word, canonicalStyle);
                                const needBreak =
                                  idx > 0 && idx % Math.max(1, canonicalStyle.wordsPerLine || 4) === 0;
                                return (
                                  <React.Fragment key={w.id || idx}>
                                    {needBreak && <br />}
                                    <span
                                      style={{
                                        color: isWordActive
                                          ? canonicalStyle.highlightColor
                                          : canonicalStyle.textColor,
                                        backgroundColor:
                                          isWordActive && (canonicalStyle.activeWordBgOpacity ?? 0) > 0.05
                                            ? canonicalStyle.activeWordBgColor
                                            : isWordActive
                                              ? 'rgba(245, 196, 81, 0.18)'
                                              : 'transparent',
                                      }}
                                      className={`inline-block mx-0.5 px-1 rounded ${
                                        isWordActive ? 'font-extrabold scale-105' : ''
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
                      {project.thumbnailUrl && (
                        <img
                          src={project.thumbnailUrl}
                          alt={project.name}
                          className="absolute inset-0 w-full h-full object-cover opacity-35"
                        />
                      )}
                      <div className="relative z-10 px-4 py-2.5 rounded-lg bg-black/75 border border-[#D4AF37]/25 text-xs text-zinc-200 max-w-md">
                        {project.browserProxyStatus === 'transcoding'
                          ? 'Converting source video to browser-playable H.264 preview in background — AI analysis continues at full speed.'
                          : 'Browser cannot decode the raw source codec directly; generated MP4 clips are encoded in standard H.264/AAC.'}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Timestamped Verbatim Transcript */}
          <div className="rounded-xl studio-panel overflow-hidden">
            <div className="p-4 border-b border-[#D4AF37]/12 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-sm font-semibold text-white">
                  Timestamped Speech Transcript
                </h2>
                <p className="text-xs text-zinc-400 tabular-nums">
                  {effectiveTranscript.length} segments · Click any line to seek playback
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {effectiveTranscript.length > 0 &&
                  (['srt', 'vtt', 'txt', 'json', 'ass'] as const).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => handleDownloadSubtitle(fmt)}
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-[#0E1913] hover:bg-[#15261D] border border-[#D4AF37]/25 font-mono text-[11px] font-semibold text-[#F5C451]"
                    >
                      <Download className="w-3 h-3 text-emerald-400" />.{fmt.toUpperCase()}
                    </button>
                  ))}
                <div className="relative w-full sm:w-52">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search spoken words..."
                    className="w-full h-8 pl-8 pr-3 rounded-lg bg-[#0C1510] border border-[#D4AF37]/18 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-[#D4AF37]"
                  />
                </div>
              </div>
            </div>

            <div className="max-h-[380px] overflow-y-auto divide-y divide-[#D4AF37]/8">
              {filteredTranscript.length === 0 ? (
                <div className="p-8 text-center text-xs text-zinc-500">
                  {project.status === 'analyzing'
                    ? 'Speech-to-text transcription is running in chunks...'
                    : 'No transcript segments available yet.'}
                </div>
              ) : (
                filteredTranscript.map((seg) => {
                  const isCurrent = activeCaptionSegment?.id === seg.id;
                  return (
                    <button
                      key={seg.id}
                      onClick={() => jumpToTime(seg.start)}
                      className={`w-full text-left px-4 py-3 transition-colors flex items-start gap-3 ${
                        isCurrent
                          ? 'bg-[#059669]/20 border-l-2 border-l-[#F5C451]'
                          : 'hover:bg-[#059669]/10'
                      }`}
                    >
                      <span className="font-mono text-[11px] text-[#F5C451] tabular-nums shrink-0 mt-0.5 flex items-center gap-1">
                        <Play className="w-3 h-3" />
                        {formatTimecode(seg.start)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] font-medium text-emerald-300/80">
                          {seg.speaker} · {formatTimestamp(seg.start)} – {formatTimestamp(seg.end)}
                        </div>
                        <p
                          dir={isRtlText(seg.text) ? 'rtl' : 'ltr'}
                          className="mt-0.5 text-sm text-zinc-200 leading-relaxed"
                        >
                          {seg.text}
                        </p>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Detected Visual Keyframes & Speaker Framing Map */}
          {project.scenes.length > 0 && (
            <div className="p-4 rounded-xl studio-panel">
              <h2 className="font-display text-sm font-semibold text-white mb-3">
                Visual Keyframes & Active Speaker Coordinates
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {project.scenes.slice(0, 8).map((sc, i) => (
                  <button
                    key={`${sc.time}-${i}`}
                    onClick={() => jumpToTime(sc.time)}
                    className="text-left group rounded-lg overflow-hidden bg-[#0C1510] border border-[#D4AF37]/15 hover:border-[#D4AF37]/60 transition-colors"
                  >
                    <div className="aspect-video bg-black relative overflow-hidden">
                      {sc.keyframeUrl && (
                        <img
                          src={sc.keyframeUrl}
                          alt={sc.description || `Scene at ${formatTimecode(sc.time)}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      )}
                      {sc.speakerX !== undefined && sc.speakerY !== undefined && (
                        <div
                          style={{
                            left: `${sc.speakerX * 100}%`,
                            top: `${sc.speakerY * 100}%`,
                          }}
                          className="absolute w-3.5 h-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[#D4AF37] bg-[#059669]/40"
                        />
                      )}
                    </div>
                    <div className="p-2">
                      <div className="font-mono text-[11px] text-[#F5C451] tabular-nums">
                        {formatTimecode(sc.time)}
                      </div>
                      {sc.description && (
                        <div className="text-[11px] text-zinc-500 truncate mt-0.5">
                          {sc.description}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
