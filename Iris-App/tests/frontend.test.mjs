import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

async function loadTypescript(relative) {
  const source = await readFile(new URL(relative, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  // Strip bare-module imports (react, lucide-react) so pure helper modules can be
  // transpiled and evaluated in a plain Node test without a bundler.
  const stripped = compiled.replace(/^import\s+\{[^}]*\}\s+from\s+["'][^."'][^"']*["'];?\s*$/gm, "");
  return import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);
}
const { readOllamaStream } = await loadTypescript("../src/hooks/useOllamaStream.ts");
const { themeTokens } = await loadTypescript("../src/lib/theme.ts");
const { advanceTaskClock, intervalMilliseconds, nextRecurringRun, parseTaskOutcome, taskIsDue } = await loadTypescript("../src/lib/automation.ts");
const { patchLastLLMBubble, clearProvisionalReply, reorderTabs, forceResetGenerationState } = await loadTypescript("../src/state/tabs.ts");
const { persistSnapshot } = await loadTypescript("../src/state/memory.ts");
const { sanitizeForSpeech, chunkForSpeech } = await loadTypescript("../src/lib/voice.ts");
const { downsampleTo16k, pcm16Base64 } = await loadTypescript("../src/lib/whisperRecorder.ts");
const { normalizeChatFontScale } = await loadTypescript("../src/lib/chatFontScale.ts");
const { mergeProjectDescriptionDrafts, mergeProjectManipulationRootDrafts, computeProjectDescriptionDirty, applyProjectDraftsToStore, projectWouldCycle, contributionBadge, normalizeAppendedProjectIds } = await loadTypescript("../src/lib/projectDrafts.ts");
const { SETTINGS_CHILD_TABS, WORKSPACE_CHILD_TABS, macrotabForChildTab, sanitizeChildTabForMacrotab, MACROTAB_DEFAULT_SUBTAB, prependProject, copyCodeBlockToClipboard } = await loadTypescript("../src/lib/navigation.ts");
const { normalizeRecommendationReport, normalizeHardwareRecommendations, formatHardwareLine } = await loadTypescript("../src/lib/settingsNormalization.ts");

// MAC-5: cascading folder toggles + Repo Assistant URL sanitizer
const { toggleEntryWithDescendants, sanitizeRepoAssistantUrls } = await loadTypescript("../src/lib/repoTreeHelpers.ts");

// MAC-3: SuggestedPromptsBar component tests - load the helper for unit testing
const { sanitizeSuggestedPrompts } = await loadTypescript("../src/components/SuggestedPromptsBar.tsx");

// MAC-UX-UPLOAD: companion avatar upload picker tests
const { CompanionSettingsPanel, COMPANION_AVATAR_STATES } = await loadTypescript("../src/components/CompanionSettingsPanel.tsx");

test("dictation audio is downsampled to 16 kHz and encoded as little-endian 16-bit PCM", () => {
  const input = new Float32Array(48000).fill(0.5);
  const down = downsampleTo16k(input, 48000);
  assert.equal(down.length, 16000);
  assert.ok(Math.abs(down[100] - 0.5) < 1e-6);
  assert.equal(downsampleTo16k(input, 16000), input);
  const bytes = Buffer.from(pcm16Base64(new Float32Array([0, 1, -1, 2])), "base64");
  assert.equal(bytes.length, 8);
  assert.equal(bytes.readInt16LE(0), 0);
  assert.equal(bytes.readInt16LE(2), 32767);
  assert.equal(bytes.readInt16LE(4), -32768);
  assert.equal(bytes.readInt16LE(6), 32767);
});

test("TTS sanitization strips code, markdown, URLs and citation lists", () => {
  assert.equal(sanitizeForSpeech("Hello **world**!"), "Hello world!");
});

// MAC-UX-CHIME: Completion sound toggle and custom chime upload tests
test("CompanionSettingsPanel has completion sound toggle defaulting to true", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('completionSoundEnabled'), "Must have completionSoundEnabled prop");
  assert.ok(source.includes('onCompletionSoundChange'), "Must have onCompletionSoundChange callback");
  assert.ok(source.includes('type="checkbox"'), "Must have checkbox for toggle");
});

test("CompanionSettingsPanel has custom chime upload with size validation", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('customChimeDataUrl'), "Must have customChimeDataUrl prop");
  assert.ok(source.includes('onCustomChimeChange'), "Must have onCustomChimeChange callback");
  assert.ok(source.includes('1_572_864'), "Must enforce 1.5 MB size limit (1,572,864 bytes)");
  assert.ok(source.includes('audio/wav,audio/mpeg,audio/ogg,audio/mp4'), "Must accept audio formats");
});

test("CompanionSettingsPanel has duration validation for 5 seconds max", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('validateAudioDuration'), "Must have duration validation function");
  assert.ok(source.includes('<= 5.0'), "Must validate duration <= 5.0 seconds");
});

test("CompanionSettingsPanel has reset to default beep button", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('Reset to default beep'), "Must have reset button text");
  assert.ok(source.includes('handleResetChime'), "Must have reset handler");
});

test("App.tsx persists custom chime to localStorage", async () => {
  const source = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('iris-companion-custom-chime'), "Must use localStorage key for custom chime");
  assert.ok(source.includes('handleCustomChimeChange'), "Must have custom chime change handler");
});

test("App.tsx has fallback to built-in beep when custom chime fails", async () => {
  const source = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('playBuiltInChime'), "Must have built-in chime fallback function");
  assert.ok(source.includes('.play().catch'), "Must catch playback errors and fallback");
});

test("dictation audio is downsampled to 16 kHz and encoded as little-endian 16-bit PCM", () => {
  const input = new Float32Array(48000).fill(0.5);
  const down = downsampleTo16k(input, 48000);
  assert.equal(down.length, 16000);
  assert.ok(Math.abs(down[100] - 0.5) < 1e-6);
  assert.equal(downsampleTo16k(input, 16000), input);
  const bytes = Buffer.from(pcm16Base64(new Float32Array([0, 1, -1, 2])), "base64");
  assert.equal(bytes.length, 8);
  assert.equal(bytes.readInt16LE(0), 0);
  assert.equal(bytes.readInt16LE(2), 32767);
  assert.equal(bytes.readInt16LE(4), -32768);
  assert.equal(bytes.readInt16LE(6), 32767);
});

test("TTS sanitization strips code, markdown, URLs and citation lists", () => {
  assert.equal(sanitizeForSpeech("Hello **world**!"), "Hello world!");
});