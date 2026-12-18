import type {
  AppSettings,
  AudioMixConfig,
  CaptionStyleConfig,
  ColorGradingConfig,
  FramingConfig,
  MotionGraphicsConfig,
  ProjectRecord,
} from './types.ts';

export const AUDIO_FILE_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.flac',
  '.opus',
  '.wma',
  '.amr',
  '.aiff',
  '.aif',
]);

export function isAudioFilenameOrMime(filename?: string, mimeType?: string): boolean {
  const lowerMime = (mimeType || '').toLowerCase().trim();
  if (lowerMime.startsWith('audio/')) {
    return true;
  }
  const lowerName = (filename || '').toLowerCase().trim();
  const dotIdx = lowerName.lastIndexOf('.');
  if (dotIdx >= 0) {
    const ext = lowerName.slice(dotIdx);
    if (AUDIO_FILE_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  return false;
}

export function isAudioProject(project?: ProjectRecord | null): boolean {
  if (!project) return false;
  if (project.mediaType === 'audio') return true;
  if (project.metadata?.codec === 'audio_only') return true;
  return isAudioFilenameOrMime(project.originalFilename, project.mimeType);
}

/**
 * Resolves and normalizes a Gemini-compatible MIME type from filename extension and/or raw file.type.
 * Ensures .mp3 maps to 'audio/mp3', .m4a maps to 'audio/mp4', .wav to 'audio/wav', .ogg to 'audio/ogg',
 * .aac to 'audio/aac', and video formats map to 'video/mp4', 'video/webm', 'video/quicktime', etc.
 */
export function resolveMediaMimeType(filename?: string, rawMimeType?: string): string {
  const cleanMime = (rawMimeType || '').toLowerCase().split(';')[0].trim();
  const lowerName = (filename || '').toLowerCase().trim();
  const dotIdx = lowerName.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : '';

  const extMimeMap: Record<string, string> = {
    '.mp3': 'audio/mp3',
    '.m4a': 'audio/mp4',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.aiff': 'audio/aiff',
    '.aif': 'audio/aiff',
    '.wma': 'audio/x-ms-wma',
    '.amr': 'audio/amr',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.mpeg': 'video/mpeg',
    '.mpg': 'video/mpeg',
    '.3gp': 'video/3gpp',
    '.flv': 'video/x-flv',
    '.wmv': 'video/x-ms-wmv',
    '.ts': 'video/mp2t',
    '.mts': 'video/mp2t',
    '.m2ts': 'video/mp2t',
    '.ogv': 'video/ogg',
  };

  // Normalize browser quirks in cleanMime first
  if (cleanMime === 'audio/mpeg' || cleanMime === 'audio/mp3' || cleanMime === 'audio/x-mp3') {
    return 'audio/mp3';
  }
  if (cleanMime === 'audio/m4a' || cleanMime === 'audio/x-m4a' || cleanMime === 'audio/mp4') {
    return 'audio/mp4';
  }
  if (cleanMime === 'audio/wav' || cleanMime === 'audio/x-wav' || cleanMime === 'audio/wave') {
    return 'audio/wav';
  }
  if (cleanMime === 'audio/aac' || cleanMime === 'audio/x-aac') {
    return 'audio/aac';
  }
  if (cleanMime === 'audio/ogg' || cleanMime === 'application/ogg') {
    return ext === '.ogv' ? 'video/ogg' : 'audio/ogg';
  }
  if (cleanMime === 'audio/flac' || cleanMime === 'audio/x-flac') {
    return 'audio/flac';
  }

  // If extension is known, prefer exact mapping when cleanMime is empty, generic, or mismatched
  if (ext && extMimeMap[ext]) {
    if (
      !cleanMime ||
      cleanMime === 'application/octet-stream' ||
      cleanMime === 'binary/octet-stream' ||
      (AUDIO_FILE_EXTENSIONS.has(ext) && !cleanMime.startsWith('audio/'))
    ) {
      return extMimeMap[ext];
    }
    return extMimeMap[ext];
  }

  if (cleanMime.startsWith('audio/') || cleanMime.startsWith('video/')) {
    return cleanMime;
  }

  return isAudioFilenameOrMime(filename, rawMimeType) ? 'audio/mp3' : 'video/mp4';
}

export interface CaptionPreset {
  id: string;
  name: string;
  description: string;
  config: CaptionStyleConfig;
}

export interface VisualStylePreset {
  id: string;
  name: string;
  description: string;
  grading: ColorGradingConfig;
}

export const SUPPORTED_LANGUAGES = [
  { code: 'auto', label: 'Auto-Detect Spoken Language' },
  { code: 'hinglish', label: 'Hinglish (Hindi + English · Latin Script)' },
  { code: 'roman_ur', label: 'Roman Urdu (اردو · Latin Script)' },
  { code: 'ur', label: 'Urdu (اردو · Nastaliq Script)' },
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'ar', label: 'Arabic (العربية)' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'tr', label: 'Turkish' },
  { code: 'pt', label: 'Portuguese' },
] as const;

export const CAPTION_FONTS = [
  'Fredoka',
  'Luckiest Guy',
  'Bangers',
  'Lilita One',
  'Baloo 2',
  'Titan One',
  'Righteous',
  'Plus Jakarta Sans',
  'Montserrat',
  'Poppins',
  'Bebas Neue',
  'Anton',
  'Oswald',
  'Outfit',
  'Syne',
  'Space Grotesk',
  'Sora',
  'Rubik',
  'Inter',
  'DM Sans',
  'Playfair Display',
  'Cinzel',
  'JetBrains Mono',
  'DejaVu Sans',
  'Liberation Sans',
  'Liberation Sans Narrow',
  'Liberation Serif',
  'Noto Sans',
  'Noto Nastaliq Urdu',
  'Noto Sans Arabic',
  'Noto Sans Devanagari',
] as const;

export const CAPTION_FONT_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  fonts: readonly string[];
}> = [
  {
    id: 'cartoon',
    label: 'Cartoon & Display',
    fonts: ['Fredoka', 'Luckiest Guy', 'Bangers', 'Lilita One', 'Baloo 2', 'Titan One', 'Righteous'],
  },
  {
    id: 'kinetic',
    label: 'Bold Kinetic',
    fonts: ['Montserrat', 'Bebas Neue', 'Anton', 'Oswald', 'Plus Jakarta Sans', 'Poppins', 'Rubik', 'Outfit', 'Syne'],
  },
  {
    id: 'clean',
    label: 'Clean Readability',
    fonts: ['Inter', 'DM Sans', 'Space Grotesk', 'Sora', 'Playfair Display', 'Cinzel', 'JetBrains Mono', 'DejaVu Sans', 'Liberation Sans', 'Liberation Sans Narrow', 'Liberation Serif', 'Noto Sans'],
  },
  {
    id: 'scripts',
    label: 'Urdu / Arabic / Hindi Scripts',
    fonts: ['Noto Nastaliq Urdu', 'Noto Sans Arabic', 'Noto Sans Devanagari'],
  },
];

export function isRtlScriptText(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0590-\u05FF]/.test(
    text
  );
}

export function hasDevanagariScriptText(text: string): boolean {
  return /[\u0900-\u097F]/.test(text);
}

export function getCanvasFontStack(fontFamily?: string, sampleText = ''): string {
  const primary = (fontFamily || 'Plus Jakarta Sans').replace(/"/g, '').trim() || 'Plus Jakarta Sans';
  if (isRtlScriptText(sampleText)) {
    const urduOrArabic = primary.toLowerCase().includes('urdu')
      ? '"Noto Nastaliq Urdu", "Noto Sans Arabic"'
      : '"Noto Sans Arabic", "Noto Nastaliq Urdu"';
    return `"${primary}", ${urduOrArabic}, "Noto Sans", system-ui, sans-serif`;
  }
  if (hasDevanagariScriptText(sampleText)) {
    return `"${primary}", "Noto Sans Devanagari", "Noto Sans", system-ui, sans-serif`;
  }
  return `"${primary}", "Plus Jakarta Sans", "Noto Sans Arabic", "Noto Nastaliq Urdu", "Noto Sans Devanagari", system-ui, -apple-system, sans-serif`;
}

export const CAPTION_PRESETS: CaptionPreset[] = [
  {
    id: 'hormozi-bold',
    name: 'Hormozi Bold',
    description: 'High-impact bold uppercase chunks with yellow emphasis highlights and heavy black outline.',
    config: {
      presetId: 'hormozi-bold',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 38,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#FACC15',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#000000',
      strokeWidth: 4,
      shadow: true,
      position: 'bottom',
      verticalOffset: 74,
      alignment: 'center',
      lineSpacing: 1.15,
      animation: 'pop',
      wordsPerLine: 3,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'mrbeast-dynamic',
    name: 'MrBeast Dynamic',
    description: 'Punchy pop-in captions with vibrant green accent on the active spoken word.',
    config: {
      presetId: 'mrbeast-dynamic',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 40,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#22C55E',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#000000',
      strokeWidth: 5,
      shadow: true,
      position: 'middle',
      verticalOffset: 64,
      alignment: 'center',
      lineSpacing: 1.1,
      animation: 'pop',
      wordsPerLine: 2,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'minimal-white',
    name: 'Minimal White',
    description: 'Clean understated white subtitles with subtle drop shadow for editorial clarity.',
    config: {
      presetId: 'minimal-white',
      enabled: true,
      fontFamily: 'DM Sans',
      fontSize: 26,
      fontWeight: 600,
      textColor: '#F8FAFC',
      highlightColor: '#FFFFFF',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#09090D',
      strokeWidth: 1,
      shadow: true,
      position: 'bottom',
      verticalOffset: 84,
      alignment: 'center',
      lineSpacing: 1.3,
      animation: 'fade',
      wordsPerLine: 6,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: false,
    },
  },
  {
    id: 'modern-podcast',
    name: 'Modern Podcast',
    description: 'Soft charcoal backdrop with crisp typography and purple active-word tracking.',
    config: {
      presetId: 'modern-podcast',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 30,
      fontWeight: 700,
      textColor: '#F4F5F8',
      highlightColor: '#A78BFA',
      backgroundColor: '#0B0C12',
      backgroundOpacity: 0.78,
      strokeColor: '#000000',
      strokeWidth: 0,
      shadow: false,
      position: 'bottom',
      verticalOffset: 78,
      alignment: 'center',
      lineSpacing: 1.25,
      animation: 'karaoke',
      wordsPerLine: 5,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'karaoke-highlight',
    name: 'Karaoke Highlight',
    description: 'Real-time word-by-word electric blue fill synchronized directly to speech cadence.',
    config: {
      presetId: 'karaoke-highlight',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 34,
      fontWeight: 700,
      textColor: '#CBD5E1',
      highlightColor: '#38BDF8',
      backgroundColor: '#09090D',
      backgroundOpacity: 0.65,
      strokeColor: '#000000',
      strokeWidth: 2,
      shadow: true,
      position: 'bottom',
      verticalOffset: 76,
      alignment: 'center',
      lineSpacing: 1.2,
      animation: 'karaoke',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'neon-glow',
    name: 'Neon Glow',
    description: 'Luminous violet glow framing high-energy spoken keywords against dark footage.',
    config: {
      presetId: 'neon-glow',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 34,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#C084FC',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#6D28D9',
      strokeWidth: 3,
      shadow: true,
      position: 'bottom',
      verticalOffset: 74,
      alignment: 'center',
      lineSpacing: 1.18,
      animation: 'glow',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'colorful-animated',
    name: 'Colorful Animated',
    description: 'Expressive coral highlight pop designed for storytelling and entertainment reels.',
    config: {
      presetId: 'colorful-animated',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 36,
      fontWeight: 800,
      textColor: '#FFFBEB',
      highlightColor: '#FB7185',
      backgroundColor: '#18181B',
      backgroundOpacity: 0.55,
      strokeColor: '#000000',
      strokeWidth: 3,
      shadow: true,
      position: 'bottom',
      verticalOffset: 72,
      alignment: 'center',
      lineSpacing: 1.15,
      animation: 'pop',
      wordsPerLine: 3,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'cinematic-subtitles',
    name: 'Cinematic Subtitles',
    description: 'Refined serif letterforms anchored cleanly in the lower film safe zone.',
    config: {
      presetId: 'cinematic-subtitles',
      enabled: true,
      fontFamily: 'Liberation Serif',
      fontSize: 25,
      fontWeight: 500,
      textColor: '#F3F0E8',
      highlightColor: '#FDE68A',
      backgroundColor: '#000000',
      backgroundOpacity: 0.35,
      strokeColor: '#000000',
      strokeWidth: 1,
      shadow: true,
      position: 'bottom',
      verticalOffset: 86,
      alignment: 'center',
      lineSpacing: 1.35,
      animation: 'fade',
      wordsPerLine: 7,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: false,
    },
  },
  {
    id: 'clean-educational',
    name: 'Clean Educational',
    description: 'High-readability boxed captions built for tutorials, courses, and explainers.',
    config: {
      presetId: 'clean-educational',
      enabled: true,
      fontFamily: 'DM Sans',
      fontSize: 28,
      fontWeight: 700,
      textColor: '#FFFFFF',
      highlightColor: '#60A5FA',
      backgroundColor: '#0F172A',
      backgroundOpacity: 0.88,
      strokeColor: '#000000',
      strokeWidth: 0,
      shadow: false,
      position: 'bottom',
      verticalOffset: 80,
      alignment: 'center',
      lineSpacing: 1.3,
      animation: 'slide',
      wordsPerLine: 5,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'gaming-style',
    name: 'Gaming Style',
    description: 'Condensed esports monospace styling with crisp amber active-word highlights.',
    config: {
      presetId: 'gaming-style',
      enabled: true,
      fontFamily: 'JetBrains Mono',
      fontSize: 32,
      fontWeight: 800,
      textColor: '#F8FAFC',
      highlightColor: '#F59E0B',
      backgroundColor: '#09090D',
      backgroundOpacity: 0.72,
      strokeColor: '#000000',
      strokeWidth: 3,
      shadow: true,
      position: 'bottom',
      verticalOffset: 75,
      alignment: 'center',
      lineSpacing: 1.15,
      animation: 'pop',
      wordsPerLine: 3,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'gradient-captions',
    name: 'Gradient Captions',
    description: 'Electric indigo-blue highlight sweep over clean bold typography.',
    config: {
      presetId: 'gradient-captions',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 34,
      fontWeight: 800,
      textColor: '#E2E8F0',
      highlightColor: '#818CF8',
      backgroundColor: '#09090D',
      backgroundOpacity: 0.5,
      strokeColor: '#1E1B4B',
      strokeWidth: 3,
      shadow: true,
      position: 'bottom',
      verticalOffset: 74,
      alignment: 'center',
      lineSpacing: 1.2,
      animation: 'karaoke',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'bold-center-screen',
    name: 'Bold Center-Screen',
    description: 'Large dead-center rapid-fire words optimized for maximum mobile retention.',
    config: {
      presetId: 'bold-center-screen',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 44,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#3B82F6',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#000000',
      strokeWidth: 5,
      shadow: true,
      position: 'middle',
      verticalOffset: 50,
      alignment: 'center',
      lineSpacing: 1.08,
      animation: 'pop',
      wordsPerLine: 2,
      maxLines: 1,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'loki-emerald-gold',
    name: 'Loki Emerald Gold',
    description: 'Signature obsidian-emerald backdrop with radiant gold active-word glow.',
    config: {
      presetId: 'loki-emerald-gold',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 38,
      fontWeight: 800,
      textColor: '#F8FAFC',
      highlightColor: '#F5C451',
      backgroundColor: '#07140E',
      backgroundOpacity: 0.78,
      strokeColor: '#040A07',
      strokeWidth: 2,
      shadow: true,
      position: 'bottom',
      verticalOffset: 84,
      alignment: 'center',
      lineSpacing: 1.18,
      animation: 'glow',
      wordsPerLine: 5,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'netflix-editorial',
    name: 'Netflix Cinema Editorial',
    description: 'Ultra-clean broadcast film typography with warm ivory word focus and zero box clutter.',
    config: {
      presetId: 'netflix-editorial',
      enabled: true,
      fontFamily: 'DM Sans',
      fontSize: 34,
      fontWeight: 600,
      textColor: '#F4F4F5',
      highlightColor: '#FDE68A',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#09090B',
      strokeWidth: 2.5,
      shadow: true,
      position: 'bottom',
      verticalOffset: 88,
      alignment: 'center',
      lineSpacing: 1.24,
      animation: 'fade',
      wordsPerLine: 7,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'apple-keynote',
    name: 'Apple Keynote Glass',
    description: 'Sleek translucent dark plate with precision geometric lettering and crisp mint emphasis.',
    config: {
      presetId: 'apple-keynote',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 35,
      fontWeight: 700,
      textColor: '#FFFFFF',
      highlightColor: '#34D399',
      backgroundColor: '#0B0F14',
      backgroundOpacity: 0.68,
      strokeColor: '#000000',
      strokeWidth: 1,
      shadow: true,
      position: 'bottom',
      verticalOffset: 85,
      alignment: 'center',
      lineSpacing: 1.2,
      animation: 'slide',
      wordsPerLine: 6,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'studio-karaoke-pro',
    name: 'Studio Karaoke Pro',
    description: 'High-end creator bounce with sweeping karaoke highlight and bold crisp strokes.',
    config: {
      presetId: 'studio-karaoke-pro',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 42,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#FBBF24',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#050709',
      strokeWidth: 4,
      shadow: true,
      position: 'bottom',
      verticalOffset: 80,
      alignment: 'center',
      lineSpacing: 1.12,
      animation: 'pop',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
    },
  },
  {
    id: 'ocean-wave-flow',
    name: 'Waving Flow Studio',
    description: 'Smooth sinusoidal waving words synchronized to voiceover rhythm with radiant gold-emerald glow.',
    config: {
      presetId: 'ocean-wave-flow',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 38,
      fontWeight: 800,
      textColor: '#F8FAFC',
      highlightColor: '#34D399',
      backgroundColor: '#06130E',
      backgroundOpacity: 0.72,
      strokeColor: '#030806',
      strokeWidth: 2.5,
      shadow: true,
      position: 'bottom',
      verticalOffset: 82,
      alignment: 'center',
      lineSpacing: 1.2,
      animation: 'wave',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
      animationSpeed: 1.15,
      waveAmplitude: 8,
      activeWordScale: 1.12,
      glowIntensity: 16,
      wordLeadInMs: 40,
    },
  },
  {
    id: 'viral-pill-bounce',
    name: 'Viral Active-Pill Bounce',
    description: 'Elastic word bounce with a high-contrast rounded pill box behind every spoken word.',
    config: {
      presetId: 'viral-pill-bounce',
      enabled: true,
      fontFamily: 'Plus Jakarta Sans',
      fontSize: 40,
      fontWeight: 800,
      textColor: '#FFFFFF',
      highlightColor: '#050A07',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#050A07',
      strokeWidth: 3.5,
      shadow: true,
      position: 'bottom',
      verticalOffset: 79,
      alignment: 'center',
      lineSpacing: 1.16,
      animation: 'bounce',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
      animationSpeed: 1.2,
      waveAmplitude: 9,
      activeWordScale: 1.1,
      activeWordBgColor: '#F5C451',
      activeWordBgOpacity: 0.96,
      wordLeadInMs: 40,
    },
  },
  {
    id: 'cartoon-pop',
    name: 'Cartoon Pop (Fredoka)',
    description: 'Chunky rounded Fredoka cartoon lettering with juicy yellow pop highlights and crisp outline.',
    config: {
      presetId: 'cartoon-pop',
      enabled: true,
      fontFamily: 'Fredoka',
      fontSize: 42,
      fontWeight: 700,
      textColor: '#FFFFFF',
      highlightColor: '#FDE047',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#09090B',
      strokeWidth: 4.5,
      shadow: true,
      shadowColor: '#000000',
      shadowBlur: 12,
      position: 'bottom',
      verticalOffset: 78,
      alignment: 'center',
      lineSpacing: 1.15,
      animation: 'bounce',
      wordsPerLine: 3,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
      animationSpeed: 1.15,
      waveAmplitude: 8,
      activeWordScale: 1.14,
      wordLeadInMs: 35,
    },
  },
  {
    id: 'comic-bang',
    name: 'Comic Bang (Luckiest Guy)',
    description: 'Bold comic-book headline lettering with emerald pill box and arcade energy.',
    config: {
      presetId: 'comic-bang',
      enabled: true,
      fontFamily: 'Luckiest Guy',
      fontSize: 40,
      fontWeight: 700,
      textColor: '#FFFBEB',
      highlightColor: '#050A07',
      backgroundColor: '#000000',
      backgroundOpacity: 0,
      strokeColor: '#000000',
      strokeWidth: 4.5,
      shadow: true,
      shadowColor: '#000000',
      shadowBlur: 10,
      position: 'bottom',
      verticalOffset: 77,
      alignment: 'center',
      lineSpacing: 1.14,
      animation: 'pop',
      wordsPerLine: 3,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: true,
      wordLevelHighlight: true,
      activeWordScale: 1.15,
      activeWordBgColor: '#FACC15',
      activeWordBgOpacity: 0.96,
      wordLeadInMs: 35,
    },
  },
  {
    id: 'sticker-wave',
    name: 'Cartoon Sticker (Lilita One)',
    description: 'Playful Lilita One display captions with waving rhythm and cyan-gold creator contrast.',
    config: {
      presetId: 'sticker-wave',
      enabled: true,
      fontFamily: 'Lilita One',
      fontSize: 41,
      fontWeight: 700,
      textColor: '#FFFFFF',
      highlightColor: '#38BDF8',
      backgroundColor: '#090D16',
      backgroundOpacity: 0.52,
      strokeColor: '#000000',
      strokeWidth: 4,
      shadow: true,
      position: 'bottom',
      verticalOffset: 80,
      alignment: 'center',
      lineSpacing: 1.18,
      animation: 'wave',
      wordsPerLine: 4,
      maxLines: 2,
      timingOffsetMs: 0,
      uppercase: false,
      wordLevelHighlight: true,
      animationSpeed: 1.15,
      waveAmplitude: 8,
      activeWordScale: 1.12,
      wordLeadInMs: 35,
    },
  },
];

export const VISUAL_STYLE_PRESETS: VisualStylePreset[] = [
  {
    id: 'podcast',
    name: 'Professional Podcast',
    description: 'Balanced studio skin tones with gentle contrast and crisp detail.',
    grading: {
      stylePresetId: 'podcast',
      brightness: 0.02,
      contrast: 1.08,
      saturation: 1.05,
      temperature: 0.04,
      highlights: 0.02,
      shadows: -0.02,
      sharpness: 0.4,
      exposure: 0.02,
      aiEnhance: true,
    },
  },
  {
    id: 'cinematic',
    name: 'Cinematic',
    description: 'Filmic shadow depth, warm highlights, and rich controlled saturation.',
    grading: {
      stylePresetId: 'cinematic',
      brightness: -0.03,
      contrast: 1.18,
      saturation: 0.94,
      temperature: 0.06,
      highlights: -0.04,
      shadows: -0.08,
      sharpness: 0.3,
      exposure: -0.02,
      aiEnhance: true,
    },
  },
  {
    id: 'modern-social',
    name: 'Modern Social Media',
    description: 'Bright, punchy mobile-ready vibrancy built to stand out in vertical feeds.',
    grading: {
      stylePresetId: 'modern-social',
      brightness: 0.04,
      contrast: 1.14,
      saturation: 1.18,
      temperature: 0.02,
      highlights: 0.05,
      shadows: 0.03,
      sharpness: 0.6,
      exposure: 0.04,
      aiEnhance: true,
    },
  },
  {
    id: 'documentary',
    name: 'Documentary',
    description: 'Naturalistic true-to-life color fidelity with honest midtone contrast.',
    grading: {
      stylePresetId: 'documentary',
      brightness: 0,
      contrast: 1.06,
      saturation: 0.92,
      temperature: -0.02,
      highlights: -0.02,
      shadows: 0.02,
      sharpness: 0.25,
      exposure: 0,
      aiEnhance: false,
    },
  },
  {
    id: 'educational',
    name: 'Educational',
    description: 'Neutral daylight white balance with enhanced clarity for slides and faces.',
    grading: {
      stylePresetId: 'educational',
      brightness: 0.03,
      contrast: 1.05,
      saturation: 1.02,
      temperature: -0.03,
      highlights: 0.03,
      shadows: 0.04,
      sharpness: 0.55,
      exposure: 0.03,
      aiEnhance: true,
    },
  },
  {
    id: 'minimalist',
    name: 'Minimalist',
    description: 'Soft desaturated tones with clean open shadows and airy brightness.',
    grading: {
      stylePresetId: 'minimalist',
      brightness: 0.04,
      contrast: 0.96,
      saturation: 0.82,
      temperature: 0,
      highlights: 0.04,
      shadows: 0.06,
      sharpness: 0.15,
      exposure: 0.02,
      aiEnhance: false,
    },
  },
  {
    id: 'gaming',
    name: 'Gaming',
    description: 'High-contrast crisp micro-sharpness with vibrant cool highlights.',
    grading: {
      stylePresetId: 'gaming',
      brightness: 0.01,
      contrast: 1.22,
      saturation: 1.24,
      temperature: -0.06,
      highlights: 0.06,
      shadows: -0.06,
      sharpness: 0.85,
      exposure: 0.02,
      aiEnhance: true,
    },
  },
  {
    id: 'luxury',
    name: 'Luxury',
    description: 'Deep obsidian blacks, warm amber luminance, and refined studio polish.',
    grading: {
      stylePresetId: 'luxury',
      brightness: -0.04,
      contrast: 1.2,
      saturation: 0.88,
      temperature: 0.09,
      highlights: 0.03,
      shadows: -0.1,
      sharpness: 0.35,
      exposure: -0.02,
      aiEnhance: true,
    },
  },
  {
    id: 'news-style',
    name: 'News-Style',
    description: 'Broadcast-calibrated neutral luminance with sharp studio presence.',
    grading: {
      stylePresetId: 'news-style',
      brightness: 0.02,
      contrast: 1.1,
      saturation: 1.04,
      temperature: -0.04,
      highlights: 0.02,
      shadows: 0.02,
      sharpness: 0.65,
      exposure: 0.02,
      aiEnhance: true,
    },
  },
  {
    id: 'colorful-entertainment',
    name: 'Colorful Entertainment',
    description: 'Lively color pop with lifted brightness and warm energetic grading.',
    grading: {
      stylePresetId: 'colorful-entertainment',
      brightness: 0.05,
      contrast: 1.15,
      saturation: 1.28,
      temperature: 0.05,
      highlights: 0.06,
      shadows: 0.04,
      sharpness: 0.5,
      exposure: 0.04,
      aiEnhance: true,
    },
  },
];

export function getCaptionPreset(id: string): CaptionStyleConfig {
  const found = CAPTION_PRESETS.find((p) => p.id === id) ?? CAPTION_PRESETS[0];
  return { ...found.config };
}

export function getVisualStylePreset(id: string): ColorGradingConfig {
  const found = VISUAL_STYLE_PRESETS.find((p) => p.id === id) ?? VISUAL_STYLE_PRESETS[0];
  return { ...found.grading };
}

export function createDefaultFraming(
  aspectRatio: FramingConfig['aspectRatio'] = '9:16',
  mode: FramingConfig['mode'] = 'ai_auto'
): FramingConfig {
  return {
    aspectRatio,
    mode,
    manualX: 0.5,
    manualY: 0.5,
    zoom: 1.0,
    focalKeyframes: [],
  };
}

export function createDefaultMotionGraphics(
  intensity: MotionGraphicsConfig['intensity'] = 'balanced',
  hookTitleText = '',
  speakerLabel = 'Speaker 1'
): MotionGraphicsConfig {
  if (intensity === 'minimal') {
    return {
      intensity,
      hookTitleEnabled: false,
      hookTitleText,
      hookDuration: 3,
      dynamicZoom: false,
      zoomAmount: 1.06,
      punchInOnEmphasis: false,
      cameraMovement: 'none',
      keywordCallouts: false,
      emphasizedKeywords: [],
      progressBar: 'bottom',
      progressBarColor: '#10B981',
      lowerThirdEnabled: false,
      speakerLabel,
      speakerRole: '',
      emojiReactions: false,
      animatedShapes: false,
      subtleTransitions: true,
      backgroundBlur: false,
      pipLayout: false,
    };
  }
  if (intensity === 'dynamic') {
    return {
      intensity,
      hookTitleEnabled: true,
      hookTitleText,
      hookDuration: 3.5,
      dynamicZoom: true,
      zoomAmount: 1.16,
      punchInOnEmphasis: true,
      cameraMovement: 'ken_burns',
      keywordCallouts: true,
      emphasizedKeywords: [],
      progressBar: 'top',
      progressBarColor: '#D4AF37',
      lowerThirdEnabled: true,
      speakerLabel,
      speakerRole: 'Featured Speaker',
      emojiReactions: true,
      animatedShapes: true,
      subtleTransitions: true,
      backgroundBlur: false,
      pipLayout: false,
    };
  }
  return {
    intensity: 'balanced',
    hookTitleEnabled: true,
    hookTitleText,
    hookDuration: 3,
    dynamicZoom: true,
    zoomAmount: 1.1,
    punchInOnEmphasis: true,
    cameraMovement: 'subtle_pan',
    keywordCallouts: true,
    emphasizedKeywords: [],
    progressBar: 'bottom',
    progressBarColor: '#D4AF37',
    lowerThirdEnabled: true,
    speakerLabel,
    speakerRole: '',
    emojiReactions: false,
    animatedShapes: false,
    subtleTransitions: true,
    backgroundBlur: false,
    pipLayout: false,
  };
}

export function createDefaultAudioMix(): AudioMixConfig {
  return {
    originalVolume: 1.0,
    musicTrackId: null,
    musicVolume: 0.18,
    fadeInSeconds: 1.0,
    fadeOutSeconds: 1.5,
    autoDucking: true,
    sfxOnHook: 'none',
  };
}

export function createNeutralColorGrading(): ColorGradingConfig {
  return {
    stylePresetId: 'original',
    brightness: 0,
    contrast: 1,
    saturation: 1,
    temperature: 0,
    highlights: 0,
    shadows: 0,
    sharpness: 0,
    exposure: 0,
    aiEnhance: false,
  };
}

export function createDisabledMotionGraphics(): MotionGraphicsConfig {
  return {
    intensity: 'minimal',
    hookTitleEnabled: false,
    hookTitleText: '',
    hookDuration: 0,
    dynamicZoom: false,
    zoomAmount: 1.0,
    punchInOnEmphasis: false,
    cameraMovement: 'none',
    keywordCallouts: false,
    emphasizedKeywords: [],
    progressBar: 'none',
    progressBarColor: '#10B981',
    lowerThirdEnabled: false,
    speakerLabel: '',
    speakerRole: '',
    emojiReactions: false,
    animatedShapes: false,
    subtleTransitions: false,
    backgroundBlur: false,
    pipLayout: false,
  };
}

export const DEFAULT_HOOK_SCORING_WEIGHTS = {
  openingHook: 20,
  curiosityInterest: 15,
  emotionalEngagement: 15,
  infoEntertainment: 15,
  storyCompleteness: 15,
  standaloneContext: 10,
  audioVisualQuality: 10,
} as const;

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const AI_MODEL_STORAGE_KEY = 'skadoosh_selected_ai_model_v1';

export interface AiModelOption {
  id: string;
  label: string;
  badge: string;
  description: string;
}

export const AI_MODEL_OPTIONS: AiModelOption[] = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite (Default)',
    badge: 'Default',
    description: 'Fast multimodal audio/video transcription & structured JSON captions',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'gemini-3.1-flash-lite',
    badge: 'Flash Lite',
    description: 'Low-latency Flash Lite model for rapid audio & video captioning',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'gemini-4-hydrogen (Gemini 4 Flash)',
    badge: 'Flash',
    description: 'Balanced multimodal reasoning & high-accuracy timestamps',
  },
  {
    id: 'gemini-3.5-transcribe',
    label: 'gemini-3.5-transcribe',
    badge: 'Speech ASR',
    description: 'Dedicated pre-recorded speech-to-text transcription model',
  },
  {
    id: 'gemini-4-neon',
    label: 'gemini-4-neon (Gemini 4 Pro)',
    badge: 'Pro',
    description: 'Pro-grade multimodal analysis, hook scoring & transcription',
  },
  {
    id: 'gemini-4-carbon',
    label: 'gemini-4-carbon',
    badge: 'Deep',
    description: 'Deep reasoning model for complex multi-speaker dialogue',
  },
];

/**
 * Normalizes a Gemini model identifier by stripping any leading `models/` prefix
 * and trimming surrounding whitespace so SDK calls never fail due to formatting.
 */
export function normalizeGeminiModelId(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return DEFAULT_GEMINI_MODEL;
  const cleaned = raw.trim().replace(/^(?:models\/)+/i, '').trim();
  return cleaned || DEFAULT_GEMINI_MODEL;
}

export function getPersistedAiModel(): string {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_GEMINI_MODEL;
  }
  try {
    const stored = window.localStorage.getItem(AI_MODEL_STORAGE_KEY);
    return normalizeGeminiModelId(stored);
  } catch {
    return DEFAULT_GEMINI_MODEL;
  }
}

export function setPersistedAiModel(modelId: string): string {
  const normalized = normalizeGeminiModelId(modelId);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(AI_MODEL_STORAGE_KEY, normalized);
      window.dispatchEvent(
        new CustomEvent('skadoosh-ai-model-change', { detail: { modelId: normalized } })
      );
    } catch {
      // Ignore storage quota errors
    }
  }
  return normalized;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  defaultLanguage: 'auto',
  defaultClipDuration: 60,
  defaultClipCount: 5,
  defaultAspectRatio: '9:16',
  defaultFramingMode: 'ai_auto',
  defaultCaptionPresetId: 'hormozi-bold',
  defaultStylePresetId: 'podcast',
  defaultMotionIntensity: 'balanced',
  defaultExportResolution: '1080p',
  defaultExportCodec: 'h264',
  defaultExportFps: 30,
  defaultAiModel: DEFAULT_GEMINI_MODEL,
  hookScoringWeights: { ...DEFAULT_HOOK_SCORING_WEIGHTS },
};

