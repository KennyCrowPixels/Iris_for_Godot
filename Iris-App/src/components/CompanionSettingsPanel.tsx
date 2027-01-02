import { useState, useRef } from "react";

// MAC-W2B: Companion Quip Mode — user-selectable commentary verbosity.
export type CompanionQuipMode = "off" | "simple" | "llm";

const COMPANION_QUIP_MODE_STORAGE_KEY = "iris.companion.quipMode.v1";
const DEFAULT_COMPANION_QUIP_MODE: CompanionQuipMode = "simple";

/** Read persisted quip mode from localStorage; returns default on missing/invalid. */
export function loadCompanionQuipMode(): CompanionQuipMode {
  if (typeof window === "undefined") return DEFAULT_COMPANION_QUIP_MODE;
  try {
    const raw = window.localStorage.getItem(COMPANION_QUIP_MODE_STORAGE_KEY);
    if (raw === "off" || raw === "simple" || raw === "llm") return raw;
  } catch {}
  return DEFAULT_COMPANION_QUIP_MODE;
}

/** Persist quip mode to localStorage. */
export function saveCompanionQuipMode(mode: CompanionQuipMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMPANION_QUIP_MODE_STORAGE_KEY, mode);
  } catch {}
}

// MAC-W2B: BMO-style charming quips grounded in the latest work-log entry.
const QUIP_PATTERNS = [
  { pattern: /\b(read|reading|inspect|inspecting|scan(ning)?|search(ing)?|fetch|fetching)\b/i, templates: ["Peeking at {target}…", "Reading {target} now…", "Looking over {target}…"] },
  { pattern: /\b(edit|editing|write|writing|patch|patching|apply|applying|save|saving|update|updating)\b/i, templates: ["Patching {target}…", "Making changes to {target}…", "Tweaking {target} a bit…"] },
  { pattern: /\b(run(ning)? (a )?tool|exec(ute|uting)?|command|shell|terminal|invoke)\b/i, templates: ["Running checks on {target}…", "Doing the legwork with {target}…", "Hands busy with {target}…"] },
  { pattern: /\b(error|failed|failure|exception|crash(ed)?|panic)\b/i, templates: ["Hmm, hit a snag — trying another angle…", "Oops! Reworking the approach…", "That didn't work. Let me pivot…"] },
  { pattern: /\b(verify|verifying|reviewer|check(ing)? (build|tests|work)|cargo test|tsc|npm run check)\b/i, templates: ["Running checks on {target}…", "Verifying everything's okay with {target}…", "Double-checking {target} now…"] },
  { pattern: /\b(search|searching|scan|scanning|lookup|web search|grep)\b/i, templates: ["Searching for clues about {target}…", "Scanning around for {target}…", "Looking up info on {target}…"] },
];

/** Extract a short filename or keyword from the entry text. */
function extractQuipTarget(text: string): string {
  const fileMatch = text.match(/\b[\w\-/]+\.(gd|cs|ts|tsx|js|jsx|py|rs|json|md)\b/i);
  if (fileMatch) return fileMatch[0];
  
  // Fallback to first meaningful word or phrase.
  const words = text.split(/\s+/).filter(w => w.length > 3 && !/^(the|and|for|with|that|this|from)$/i.test(w));
  if (words.length > 0) return words[0].replace(/[^\w\-]/g, "");
  
  return "it";
}

/** Pure helper: build a BMO-style quip from the latest work-log entry. */
export function buildSimpleCompanionQuip(
  state: string,
  latestEntryText?: string | null,
  seed?: number
): string {
  if (!latestEntryText || !latestEntryText.trim()) return "Just hanging out…";
  
  const text = String(latestEntryText).toLowerCase();
  const target = extractQuipTarget(String(latestEntryText));
  
  // Find matching pattern.
  for (const { pattern, templates } of QUIP_PATTERNS) {
    if (pattern.test(text)) {
      const idx = seed !== undefined && Number.isFinite(seed)
        ? ((Math.floor(seed) % templates.length) + templates.length) % templates.length
        : 0;
      return templates[idx].replace("{target}", target);
    }
  }
  
  // Default fallback.
  if (state === "thinking") return "Thinking it through…";
  if (state === "idle") return "Standing by…";
  return `Working on ${target}…`;
}

export const COMPANION_AVATAR_STATES = ["idle", "thinking", "reading", "editing", "running_tool", "recovering", "paused", "error"] as const;
export type CompanionAvatarState = (typeof COMPANION_AVATAR_STATES)[number];
export type CompanionAvatarMap = Partial<Record<CompanionAvatarState, string>>;

export type CompanionSettingsPanelProps = {
  companionName: string;
  onCompanionNameChange: (name: string) => void;
  personaPrompt: string;
  onPersonaPromptChange: (text: string) => void;
  onPersonaBlur?: () => void;
  onResetPersona?: () => void;
  onSave?: () => void;
  avatars: CompanionAvatarMap;
  onAvatarChange: (state: CompanionAvatarState, dataUrl: string | null) => void;
  completionSoundEnabled: boolean;
  onCompletionSoundChange: (enabled: boolean) => void;
  customChimeDataUrl?: string | null;
  onCustomChimeChange: (dataUrl: string | null) => void;
  savedHint?: string;
  /** MAC-W2B: Companion Quip Mode — user-selectable commentary verbosity. */
  quipMode: CompanionQuipMode;
  onQuipModeChange: (mode: CompanionQuipMode) => void;
};

export function sanitizeCompanionName(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return "Iris";
  return trimmed.length > 40 ? trimmed.slice(0, 40) : trimmed;
}

export function isValidAvatarDataUrl(raw: string): boolean {
  if (!raw || raw.trim().length === 0) return false;
  
  // Check for valid data URL format
  const dataUrlPattern = /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;
  if (dataUrlPattern.test(raw)) return true;
  
  // Check for safe relative asset path (no .., no javascript:)
  const lowerRaw = raw.toLowerCase();
  if (lowerRaw.includes("javascript:") || lowerRaw.includes("..")) return false;
  
  // Allow simple relative paths like /assets/avatar.png or assets/idle.gif
  const assetPathPattern = /^\/?[\w\-/.]+\.(png|jpeg|jpg|gif|webp)$/i;
  if (assetPathPattern.test(raw)) return true;
  
  return false;
}

export function CompanionSettingsPanel({
  companionName,
  onCompanionNameChange,
  personaPrompt,
  onPersonaPromptChange,
  onPersonaBlur,
  onSave,
  onResetPersona,
  avatars,
  onAvatarChange,
  completionSoundEnabled,
  onCompletionSoundChange,
  customChimeDataUrl,
  onCustomChimeChange,
  savedHint,
  quipMode,
  onQuipModeChange
}: CompanionSettingsPanelProps) {
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const chimeInputRef = useRef<HTMLInputElement>(null);
  const [uploadingState, setUploadingState] = useState<CompanionAvatarState | null>(null);
  const [uploadError, setUploadError] = useState<{ state: CompanionAvatarState; message: string } | null>(null);
  const [chimeError, setChimeError] = useState<string | null>(null);
  const [uploadingChime, setUploadingChime] = useState(false);

  const handleFileSelect = async (state: CompanionAvatarState, event: React.ChangeEvent<HTMLInputElement>) => {
    // Reset input immediately so re-uploading the same file works
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";

    if (!file) return;

    setUploadError(null);

    // Client-side size guard: 4 MB max
    if (file.size > 4 * 1024 * 1024) {
      setUploadError({ state, message: "Image must be under 4 MB" });
      return;
    }

    setUploadingState(state);
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      if (isValidAvatarDataUrl(dataUrl)) {
        try {
          await onAvatarChange(state, dataUrl);
        } catch (err) {
          setUploadError({ state, message: err instanceof Error ? err.message : "Failed to save avatar" });
        }
      } else {
        setUploadError({ state, message: "Invalid image format" });
      }
      setUploadingState(null);
    };
    reader.onerror = () => {
      setUploadError({ state, message: "Failed to read file" });
      setUploadingState(null);
    };
    reader.readAsDataURL(file);
  }

  const handleClearAvatar = (state: CompanionAvatarState) => {
    onAvatarChange(state, null);
  };

  const validateAudioDuration = (file: File): Promise<boolean> => {
    return new Promise((resolve) => {
      const audio = new Audio();
      audio.onerror = () => resolve(false);
      audio.onloadedmetadata = () => {
        resolve(audio.duration <= 5.0);
      };
      audio.src = URL.createObjectURL(file);
    });
  };

  const handleChimeUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    event.stopPropagation();
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";

    if (!file) return;

    setChimeError(null);

    // Size guard: 1.5 MB max
    if (file.size > 1_572_864) {
      setChimeError("Sound file must be under 1.5 MB");
      return;
    }

    // Duration guard: <= 5.0s
    setUploadingChime(true);
    const isValidDuration = await validateAudioDuration(file);
    if (!isValidDuration) {
      setChimeError("Sound must be 5 seconds or shorter");
      setUploadingChime(false);
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      onCustomChimeChange(dataUrl);
      setUploadingChime(false);
    };
    reader.onerror = () => {
      setChimeError("Failed to read audio file");
      setUploadingChime(false);
    };
    reader.readAsDataURL(file);
  };

  const handleResetChime = () => {
    onCustomChimeChange(null);
    setChimeError(null);
  };

  return (
    <div className="companion-settings-panel">
      {/* Section 1: Companion Identity */}
      <section className="companion-section">
        <h3>Companion Identity</h3>
        
        <div className="companion-field">
          <label htmlFor="companion-name">Companion Name</label>
          <input
            id="companion-name"
            type="text"
            value={companionName}
            onChange={(e) => onCompanionNameChange(e.target.value)}
            onBlur={(e) => onCompanionNameChange(sanitizeCompanionName(e.target.value))}
            maxLength={40}
            placeholder="Iris"
          />
        </div>

        <div className="companion-field">
          <label htmlFor="persona-prompt">Persona / Soul</label>
          <textarea
            id="persona-prompt"
            value={personaPrompt}
            onChange={(e) => onPersonaPromptChange(e.target.value)}
            onBlur={onPersonaBlur}
            rows={6}
            placeholder="Describe your companion's personality..."
          />
          {savedHint && <span className="companion-saved-hint">{savedHint}</span>}
          {onResetPersona && (
            <button type="button" onClick={onResetPersona} className="companion-btn-reset">
              Reset to Default
            </button>
          )}
          {onSave && (
            <button type="button" onClick={onSave} className="companion-btn-save">
              Save Profile
            </button>
          )}
        </div>

        {/* MAC-W2B: Companion Commentary selector. */}
        <div className="companion-field">
          <label htmlFor="quip-mode-select">Companion Commentary</label>
          <select
            id="quip-mode-select"
            value={quipMode}
            onChange={(e) => onQuipModeChange(e.target.value as CompanionQuipMode)}
          >
            <option value="off">Off</option>
            <option value="simple">Simple (Built-in — zero extra VRAM)</option>
            <option value="llm">Smart Sidecar (Fast Helper LLM)</option>
          </select>
        </div>
      </section>

      {/* Section 2: Avatar & Icon Slots */}
      <section className="companion-section">
        <h3>Avatar & Icon Slots (Image / GIF)</h3>
        
        <div className="companion-avatar-grid">
          {COMPANION_AVATAR_STATES.map((state) => (
            <div key={state} className="companion-avatar-slot">
              <div className="companion-avatar-preview">
                {avatars[state] ? (
                  <img src={avatars[state]} alt={`${state} avatar`} />
                ) : (
                  <div className="companion-orb-placeholder"></div>
                )}
              </div>
              
              <input
                ref={(el) => { fileInputRefs.current[state] = el; }}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                onChange={(e) => handleFileSelect(state, e)}
                style={{ display: "none" }}
              />
              
              <div className="companion-avatar-actions">
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); fileInputRefs.current[state]?.click(); }}
                  disabled={uploadingState === state}
                >
                  {uploadingState === state ? "Uploading..." : "Upload"}
                </button>
                
                {avatars[state] && (
                  <button
                    type="button"
                    onClick={() => handleClearAvatar(state)}
                    className="companion-btn-clear"
                  >
                    Clear
                  </button>
                )}
              </div>
              
              <span className="companion-avatar-label">{state}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Section 3: Presence & Chime */}
      <section className="companion-section">
        <h3>Presence & Chime</h3>
        
        <div className="companion-field">
          <label className="companion-toggle-label">
            <input
              type="checkbox"
              checked={completionSoundEnabled}
              onChange={(e) => onCompletionSoundChange(e.target.checked)}
            />
            <span>Play completion chime</span>
          </label>
        </div>

        <div className="companion-field">
          <label htmlFor="custom-chime-upload">Custom Chime Sound</label>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); chimeInputRef.current?.click(); }}
              disabled={uploadingChime}
            >
              {uploadingChime ? "Uploading..." : "Upload sound"}
            </button>
            {customChimeDataUrl && (
              <button type="button" onClick={handleResetChime}>
                Reset to default beep
              </button>
            )}
          </div>
          <input
            id="custom-chime-upload"
            ref={chimeInputRef}
            type="file"
            accept="audio/wav,audio/mpeg,audio/ogg,audio/mp4,.wav,.mp3,.ogg,.m4a"
            onChange={handleChimeUpload}
            style={{ display: "none" }}
          />
          <p style={{ marginTop: 6, marginBottom: 0, fontSize: 11, color: "#888" }}>
            Max 1.5 MB, 5 seconds or shorter. WAV, MP3, OGG, or M4A format.
          </p>
        </div>

        {chimeError && (
          <p className="companion-upload-error" role="alert">
            {chimeError}
          </p>
        )}

        {uploadError && (
          <p className="companion-upload-error" role="alert">
            {COMPANION_AVATAR_STATES.find((s) => s === uploadError.state)?.replace("_", " ") ?? uploadError.state}: {uploadError.message}
          </p>
        )}
      </section>
    </div>
  );
}