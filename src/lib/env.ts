/**
 * Safely resolves the configured Gemini API key across browser (Vite / Vercel)
 * and Node environments without throwing ReferenceErrors if `process` is undefined.
 */
export function getFrontendGeminiApiKey(): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env;
    const fromVite = metaEnv?.VITE_GEMINI_API_KEY || metaEnv?.GEMINI_API_KEY;
    if (fromVite && fromVite.trim().length > 10 && fromVite.trim() !== 'MY_GEMINI_API_KEY') {
      return fromVite.trim();
    }
  } catch {
    // ignore
  }

  try {
    if (typeof process !== 'undefined' && process?.env) {
      const fromProcess = process.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
      if (fromProcess && fromProcess.trim().length > 10 && fromProcess.trim() !== 'MY_GEMINI_API_KEY') {
        return fromProcess.trim();
      }
    }
  } catch {
    // ignore
  }

  return '';
}

export function isFrontendGeminiConfigured(): boolean {
  return getFrontendGeminiApiKey().length > 10;
}
