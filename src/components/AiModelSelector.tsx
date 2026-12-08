import React, { useState, useEffect } from 'react';
import { Cpu, Check, Sparkles, Edit3 } from 'lucide-react';
import {
  AI_MODEL_OPTIONS,
  DEFAULT_GEMINI_MODEL,
  getPersistedAiModel,
  setPersistedAiModel,
  normalizeGeminiModelId,
} from '../../shared/presets.ts';

interface AiModelSelectorProps {
  value?: string;
  onChange?: (normalizedModelId: string) => void;
  compact?: boolean;
  className?: string;
  showDescription?: boolean;
}

const CUSTOM_OPTION_VALUE = '__custom_model_id__';

export const AiModelSelector: React.FC<AiModelSelectorProps> = ({
  value,
  onChange,
  compact = false,
  className = '',
  showDescription = false,
}) => {
  const [selectedModel, setSelectedModel] = useState<string>(() =>
    normalizeGeminiModelId(value || getPersistedAiModel())
  );

  const isPresetModel = (modelId: string) =>
    AI_MODEL_OPTIONS.some((opt) => opt.id.toLowerCase() === modelId.toLowerCase());

  const [isCustomMode, setIsCustomMode] = useState<boolean>(() => {
    const initial = normalizeGeminiModelId(value || getPersistedAiModel());
    return !isPresetModel(initial);
  });

  const [customInput, setCustomInput] = useState<string>(() => {
    const initial = normalizeGeminiModelId(value || getPersistedAiModel());
    return !isPresetModel(initial) ? initial : '';
  });

  // Keep synced with external value prop if passed
  useEffect(() => {
    if (value) {
      const normalized = normalizeGeminiModelId(value);
      setSelectedModel(normalized);
      if (!isPresetModel(normalized)) {
        setIsCustomMode(true);
        setCustomInput(normalized);
      }
    }
  }, [value]);

  // Keep synced across all mounted AiModelSelector instances via custom event & storage event
  useEffect(() => {
    const handleModelSync = (e: Event) => {
      const customEvent = e as CustomEvent<{ modelId?: string }>;
      const nextModel = normalizeGeminiModelId(
        customEvent.detail?.modelId || getPersistedAiModel()
      );
      setSelectedModel(nextModel);
      if (!isPresetModel(nextModel)) {
        setIsCustomMode(true);
        setCustomInput(nextModel);
      } else {
        setIsCustomMode(false);
      }
    };

    const handleStorage = (e: StorageEvent) => {
      if (e.key === 'skadoosh_selected_ai_model_v1' && e.newValue) {
        const nextModel = normalizeGeminiModelId(e.newValue);
        setSelectedModel(nextModel);
        if (!isPresetModel(nextModel)) {
          setIsCustomMode(true);
          setCustomInput(nextModel);
        } else {
          setIsCustomMode(false);
        }
      }
    };

    window.addEventListener('skadoosh-ai-model-change', handleModelSync);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener('skadoosh-ai-model-change', handleModelSync);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const commitModelSelection = (rawModelId: string) => {
    const normalized = setPersistedAiModel(rawModelId);
    setSelectedModel(normalized);
    onChange?.(normalized);
  };

  const handleSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    if (val === CUSTOM_OPTION_VALUE) {
      setIsCustomMode(true);
      if (!customInput.trim()) {
        setCustomInput(selectedModel || DEFAULT_GEMINI_MODEL);
      }
      return;
    }
    setIsCustomMode(false);
    commitModelSelection(val);
  };

  const handleCustomApply = () => {
    const trimmed = customInput.trim();
    if (!trimmed) {
      commitModelSelection(DEFAULT_GEMINI_MODEL);
      setIsCustomMode(false);
      return;
    }
    const normalized = normalizeGeminiModelId(trimmed);
    setCustomInput(normalized);
    commitModelSelection(normalized);
  };

  const activePreset = AI_MODEL_OPTIONS.find(
    (opt) => opt.id.toLowerCase() === selectedModel.toLowerCase()
  );

  const dropdownValue = isCustomMode
    ? CUSTOM_OPTION_VALUE
    : activePreset
      ? activePreset.id
      : CUSTOM_OPTION_VALUE;

  if (compact) {
    return (
      <div className={`flex items-center gap-2 ${className}`}>
        <div className="flex items-center gap-1.5 bg-zinc-900/90 border border-zinc-800 hover:border-zinc-700 rounded-xl px-2.5 py-1.5 transition-colors">
          <Cpu className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <label
            htmlFor="global-ai-model-select"
            className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400 shrink-0"
          >
            AI Model:
          </label>
          <select
            id="global-ai-model-select"
            value={dropdownValue}
            onChange={handleSelectChange}
            aria-label="AI Model"
            className="bg-transparent text-xs font-mono font-medium text-zinc-100 focus:outline-none cursor-pointer pr-1"
          >
            {AI_MODEL_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id} className="bg-zinc-900 text-zinc-100">
                {opt.label}
              </option>
            ))}
            <option value={CUSTOM_OPTION_VALUE} className="bg-zinc-900 text-amber-300">
              Custom Model ID...
            </option>
          </select>
        </div>

        {isCustomMode && (
          <div className="flex items-center gap-1 bg-zinc-900 border border-amber-500/40 rounded-xl px-2 py-1">
            <input
              type="text"
              value={customInput}
              onChange={(e) => setCustomInput(e.target.value)}
              onBlur={handleCustomApply}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleCustomApply();
                }
              }}
              placeholder="e.g. gemini-3.5-flash-lite"
              aria-label="Custom Gemini Model ID"
              className="bg-transparent text-xs font-mono text-amber-200 placeholder-zinc-500 focus:outline-none w-40"
            />
            <button
              type="button"
              onClick={handleCustomApply}
              title="Apply custom model ID"
              className="p-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 transition-colors"
            >
              <Check className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={`space-y-2 ${className}`}>
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor="panel-ai-model-select"
          className="text-xs font-medium text-zinc-400 flex items-center gap-1.5"
        >
          <Cpu className="w-3.5 h-3.5 text-amber-400" />
          <span>AI Model</span>
        </label>
        <span className="text-[11px] font-mono text-amber-400/90 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-md">
          {selectedModel}
        </span>
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <select
          id="panel-ai-model-select"
          value={dropdownValue}
          onChange={handleSelectChange}
          aria-label="AI Model"
          className="flex-1 bg-zinc-950 border border-zinc-800 hover:border-zinc-700 focus:border-amber-500/60 rounded-xl px-3 py-2 text-xs font-mono text-zinc-100 focus:outline-none transition-colors"
        >
          {AI_MODEL_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id} className="bg-zinc-900 text-zinc-100">
              {opt.label} — [{opt.badge}]
            </option>
          ))}
          <option value={CUSTOM_OPTION_VALUE} className="bg-zinc-900 text-amber-300">
            Custom Model ID (Type manually)...
          </option>
        </select>
      </div>

      {isCustomMode && (
        <div className="pt-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Edit3 className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={customInput}
                onChange={(e) => setCustomInput(e.target.value)}
                onBlur={handleCustomApply}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCustomApply();
                  }
                }}
                placeholder="Enter model ID (e.g. gemini-3.5-flash-lite)"
                aria-label="Custom Gemini Model ID"
                className="w-full bg-zinc-950 border border-amber-500/40 focus:border-amber-400 rounded-xl pl-8 pr-3 py-2 text-xs font-mono text-amber-200 placeholder-zinc-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={handleCustomApply}
              className="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs transition-colors flex items-center gap-1 shrink-0"
            >
              <Check className="w-3.5 h-3.5" />
              Apply
            </button>
          </div>
          <p className="text-[11px] text-zinc-500">
            Any leading <code className="text-zinc-400">models/</code> prefix is stripped automatically. Saved in browser localStorage.
          </p>
        </div>
      )}

      {showDescription && activePreset && !isCustomMode && (
        <p className="text-[11px] text-zinc-500 flex items-center gap-1.5">
          <Sparkles className="w-3 h-3 text-amber-400/70 shrink-0" />
          <span>{activePreset.description}</span>
        </p>
      )}
    </div>
  );
};
