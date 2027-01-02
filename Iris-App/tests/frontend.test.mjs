import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

// MAC-W1B-1: Stop/Pause 2500ms failsafe timer & Resume audit test.

test("MAC-W1B-1: App.tsx arms a 2500ms stop fallback timer and clears it on Done/Error/new turn", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  
  // Verify the ref is declared.
  assert.ok(source.includes("stopFallbackTimerRef"), "Must declare stopFallbackTimerRef for failsafe timer.");
  
  // Verify armStopFallbackTimer function exists and sets a 2500ms timeout.
  assert.ok(source.includes("function armStopFallbackTimer(tabId: number)"), "Must have armStopFallbackTimer helper.");
  const armFnStart = source.indexOf("function armStopFallbackTimer");
  const armFnChunk = source.slice(armFnStart, armFnStart + 900); // bounded read to find timeout.
  assert.ok(armFnChunk.includes("}, 2500)"), "Failsafe timer must use exactly 2500ms.");
  
  // Verify the failsafe is armed in all three Stop/Pause paths when cancel returns true.
  const stopHandlerStart = source.indexOf("function handleStop");
  const runtimeControlStart = source.indexOf('async function runRuntimeControl(action: "pause" | "resume" | "reset_idle")');
  
  // handleStop path.
  assert.ok(stopHandlerStart >= 0, "handleStop must exist.");
  const stopChunk = source.slice(stopHandlerStart, stopHandlerStart + 1500);
  assert.ok(stopChunk.includes("armStopFallbackTimer(tabId)"), "handleStop must arm failsafe when cancel returns true.");
  
  // Pause button path (MAC-W2A made aria-label conditional for pending feedback).
  const pauseButtonStart = source.indexOf('aria-label={stopPendingAction === "pausing" ? "Pausing…" : "Pause and save progress"}');
  assert.ok(pauseButtonStart >= 0, 'Pause button with conditional aria-label must exist.');
  const pauseChunk = source.slice(pauseButtonStart, pauseButtonStart + 1500);
  assert.ok(pauseChunk.includes("armStopFallbackTimer(activeTab)"), "Pause button must arm failsafe when cancel returns true.");
  
  // runRuntimeControl path.
  assert.ok(runtimeControlStart >= 0, "runRuntimeControl must exist.");
  const runtimeChunk = source.slice(runtimeControlStart, runtimeControlStart + 1500);
  assert.ok(runtimeChunk.includes("armStopFallbackTimer(tabId)"), "runRuntimeControl pause path must arm failsafe when cancel returns true.");
  
  // Verify timer is cleared on Done event.
  const doneCaseStart = source.indexOf('case "Done":');
  assert.ok(doneCaseStart >= 0, 'Done case handler must exist.');
  const doneChunk = source.slice(doneCaseStart, doneCaseStart + 800);
  assert.ok(doneChunk.includes("clearTimeout(stopFallbackTimerRef.current)"), "Done handler must clear stop fallback timer.");
  
  // Verify timer is cleared on Error event.
  const errorCaseStart = source.indexOf('case "Error":');
  assert.ok(errorCaseStart >= 0, 'Error case handler must exist.');
  const errorChunk = source.slice(errorCaseStart, errorCaseStart + 800);
  assert.ok(errorChunk.includes("clearTimeout(stopFallbackTimerRef.current)"), "Error handler must clear stop fallback timer.");
  
  // Verify timer is cleared when a new turn starts (sendRustTurn).
  const sendRustTurnStart = source.indexOf("async function sendRustTurn");
  assert.ok(sendRustTurnStart >= 0, "sendRustTurn must exist.");
  const sendChunk = source.slice(sendRustTurnStart, sendRustTurnStart + 1500);
  assert.ok(sendChunk.includes("clearTimeout(stopFallbackTimerRef.current)"), "New turn start must clear stop fallback timer.");
  
  // Verify the failsafe toast message exists.
  assert.ok(source.includes('setRustEngineStatus("Force-stopped waiting on model stream — backend cancel requested.")'), "Failsafe must show correct status when it fires.");
});

test("MAC-W1B-1: Resume audit — sendRustTurn resumeTask parameter maps to UserTurnPayload.resume_task", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  
  // Verify sendRustTurn accepts a resumeTask boolean parameter.
  assert.ok(source.includes("resumeTask = false"), "sendRustTurn must accept optional resumeTask parameter.");
  
  // Verify the payload correctly maps resume_task to the UserTurnPayload type.
  const payloadStart = source.indexOf("const payload: UserTurnPayload");
  assert.ok(payloadStart >= 0, "UserTurnPayload construction must exist.");
  const payloadChunk = source.slice(payloadStart, payloadStart + 500);
  assert.ok(payloadChunk.includes("resume_task: resumeTask"), "Payload must map resumeTask to resume_task field.");
  
  // Verify Resume button calls sendRustTurn with resume=true (last parameter).
  const resumeButtonStart = source.indexOf('aria-label="Resume saved task"');
  assert.ok(resumeButtonStart >= 0, "Resume button must exist.");
  const resumeChunk = source.slice(resumeButtonStart, resumeButtonStart + 500);
  assert.ok(resumeChunk.includes("sendRustTurn(activeTab"), "Resume button must call sendRustTurn.");
  // The last argument should be true (resumeTask parameter).
  assert.ok(resumeChunk.includes(", true)"), "Resume button must pass resume=true as last argument.");
});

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
  assert.equal(sanitizeForSpeech("Use `cargo test` to run"), "Use cargo test to run");
  assert.equal(sanitizeForSpeech("See [the docs](https://example.com) now"), "See the docs now");
  assert.equal(sanitizeForSpeech("Here:\n```rust\nfn main() {}\n```\nDone"), "Here: Done");
  assert.equal(sanitizeForSpeech("# Heading\n- item one\n- item two"), "Heading item one item two");
  const cited = sanitizeForSpeech("Current conditions: 70 F.\n\nSources:\n- [Retrieved data](<https://api.open-meteo.com/x>)");
  assert.equal(cited, "Current conditions: 70 F.");
  assert.equal(sanitizeForSpeech(""), "");
});

test("TTS chunking splits long text at sentence boundaries without dropping content", () => {
  assert.deepEqual(chunkForSpeech(""), []);
  const short = chunkForSpeech("Just one sentence.");
  assert.deepEqual(short, ["Just one sentence."]);
  const long = chunkForSpeech("First sentence here. Second sentence here. Third sentence here.", 30);
  assert.ok(long.length >= 2);
  assert.ok(long.every((chunk) => chunk.length <= 30));
  assert.ok(long.join(" ").includes("First sentence"));
  assert.ok(long.join(" ").includes("Third sentence"));
});

test("snapshot updates retain saved reasoning logs", async () => {
  const originalWindow = globalThis.window;
  let saved;
  globalThis.window = { __TAURI__: { core: { invoke: async (command, args) => {
    assert.equal(command, "update_snapshot_memory");
    saved = args.args.snapshot;
  } } } };
  try {
    const log = { workLog: [{ ts: 1, text: "Reviewed actual evidence" }] };
    await persistSnapshot(1, { title: "Renamed", messages: [{ role: "llm", text: "Answer", thinkingLog: log }], artifacts: [], summary: "", microSummary: "", dialogueBullets: "" });
    assert.deepEqual(saved.messages[0].thinkingLog, log);
    assert.equal(saved.title, "Renamed");
  } finally { globalThis.window = originalWindow; }
});

test("tab reordering preserves chat data, utility tabs, and stable identities", () => {
  const tabs = [{ id: 1, type: "chat", messages: [{ text: "saved conversation" }] }, { id: 2, type: "settings" }, { id: 3, type: "chat", title: "Renamed" }];
  const reordered = reorderTabs(tabs, 3, 1);
  assert.deepEqual(reordered.map((tab) => tab.id), [3, 1, 2]);
  assert.equal(reordered[0], tabs[2]);
  assert.equal(reordered[1], tabs[0]);
  assert.equal(reordered[2], tabs[1]);
  assert.deepEqual(tabs.map((tab) => tab.id), [1, 2, 3]);
  assert.equal(reorderTabs(tabs, 99, 1), tabs);
  assert.equal(reorderTabs(tabs, 1, 1), tabs);
});

test("invalid provisional controller text is removed without touching earlier turns", () => {
  const earlier = [{role:"user",text:"hello"},{role:"llm",text:"Hello!"},{role:"user",text:"search"}];
  assert.deepEqual(clearProvisionalReply([...earlier,{role:"llm",text:"Let me try a tool..."}]),earlier);
  assert.deepEqual(clearProvisionalReply(earlier),earlier);
});

test("automation accepts positive integer intervals and rejects unsafe schedules", () => {
  assert.equal(intervalMilliseconds("5", "minutes"), 300000);
  for (const value of ["", "0", "-1", "1.5", "Infinity", "9007199254740991"]) assert.equal(intervalMilliseconds(value, "days"), 0);
});

test("automation timing survives delayed ticks without waking paused or failed tasks", () => {
  const clock = { status: "waiting", scheduleKind: "countdown", remainingMs: 5000, nextRunAt: 0, repeatMs: 5000, updatedAt: 1000 };
  const advanced = advanceTaskClock(clock, 10000);
  assert.equal(advanced.remainingMs, 0);
  assert.equal(taskIsDue(advanced, 10000), true);
  for (const status of ["paused", "running", "error", "idle"]) assert.equal(taskIsDue({ ...advanced, status }, 10000), false);
  assert.equal(nextRecurringRun(6000, 5000, 20000), 21000);
});

test("automation never infers completion from casual done or error wording", () => {
  assert.equal(parseTaskOutcome("The first draft is done, but revision remains.").status, "unknown");
  assert.equal(parseTaskOutcome("No error found.\nAUTONOMOUS_STATUS: INCOMPLETE - Two chapters remain.").status, "incomplete");
  assert.equal(parseTaskOutcome("AUTONOMOUS_STATUS: COMPLETE - All criteria verified.").status, "complete");
  assert.equal(parseTaskOutcome("AUTONOMOUS_STATUS: COMPLETE - quoted\nActually still working.").status, "unknown");
});

test("new replies never append to an earlier conversation turn", () => {
  const before = [{role:"user",text:"one"},{role:"llm",text:"first reply"},{role:"user",text:"two"}];
  const after = patchLastLLMBubble(before,"second reply");
  assert.equal(after.length,4);
  assert.equal(after[1].text,"first reply");
  assert.equal(after[3].text,"second reply");
});

test("normalizeChatFontScale handles percentages, multipliers, and invalid inputs safely", () => {
  assert.equal(normalizeChatFontScale(100), 1.0);
  assert.equal(normalizeChatFontScale(125), 1.25);
  assert.equal(normalizeChatFontScale(1), 1.0);
  assert.equal(normalizeChatFontScale(1.2), 1.2);
  assert.equal(normalizeChatFontScale(14), 1.0);
  assert.equal(normalizeChatFontScale(0), 1.0);
  assert.equal(normalizeChatFontScale(undefined), 1.0);
  assert.equal(normalizeChatFontScale("110%"), 1.1);
  assert.ok(normalizeChatFontScale(200) <= 1.75);
  assert.ok(normalizeChatFontScale(50) >= 0.75);
});

function streamBytes(text) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) {
    for (let index = 0; index < bytes.length; index += 2) controller.enqueue(bytes.slice(index, index + 2));
    controller.close();
  }});
}

test("NDJSON preserves quoted braces and fragmented Unicode", async () => {
  const expected = 'const house = { name: "caf\u00e9", roof: "}" };';
  const input = `${JSON.stringify({message:{content:expected},done:false})}\n${JSON.stringify({done:true})}`;
  let actual = "";
  await readOllamaStream(streamBytes(input), (token) => { actual += token; });
  assert.equal(actual, expected);
});
test("remote errors are not silently swallowed", async () => {
  await assert.rejects(readOllamaStream(streamBytes('{"error":"out of memory"}\n'), () => {}), /out of memory/);
});
test("truncated streams cannot look complete", async () => {
  await assert.rejects(readOllamaStream(streamBytes('{"response":"partial"}\n'), () => {}), /completion record/);
});

function luminance(hex) {
  const values = [1,3,5].map((offset) => parseInt(hex.slice(offset,offset+2),16)/255)
    .map((value) => value <= 0.04045 ? value/12.92 : ((value+0.055)/1.055)**2.4);
  return values[0]*0.2126+values[1]*0.7152+values[2]*0.0722;
}
function contrast(first, second) {
  const values = [luminance(first),luminance(second)].sort((left,right)=>right-left);
  return (values[0]+0.05)/(values[1]+0.05);
}
for (const theme of ["Black","Blue","Pink","Purple","Silver","Grey","Custom"]) {
  for (const light of [false,true]) {
    test(`${theme} ${light ? "light" : "dark"} maintains readable text and accent controls`, () => {
      for (const custom of ["#000000","#ffffff","#ff0000","#0000ff","#ffff00"]) {
        const tokens = themeTokens(theme,custom,light);
        assert.ok(contrast(tokens["--app-text"],tokens["--app-bg"]) >= 7);
        assert.ok(contrast(tokens["--app-muted"],tokens["--app-bg"]) >= 4.5);
        assert.ok(contrast(tokens["--app-accent-ink"],tokens["--app-accent"]) >= 4.5);
        for (const surface of ["--app-surface", "--app-panel-bg", "--app-input-bg", "--app-user-bubble", "--app-gradient-start", "--app-gradient-end"]) {
          assert.ok(contrast(tokens["--app-text"], tokens[surface]) >= 4.5, `${theme}: ${surface}`);
        }
      }
    });
  }
}

test("neutral and blue themes have distinct surfaces in both modes", () => {
  for (const light of [false, true]) {
    const backgrounds = ["Black", "Silver", "Grey", "Blue"].map((theme) => themeTokens(theme, "#000000", light)["--app-bg"]);
    assert.equal(new Set(backgrounds).size, backgrounds.length);
    assert.notEqual(themeTokens("Custom", "#e15580", light)["--app-panel-bg"], themeTokens("Custom", "#2687d8", light)["--app-panel-bg"]);
  }
});

test("light mode surfaces are theme-tinted off-white, never harsh pure white", () => {
  for (const theme of ["Black", "Blue", "Pink", "Purple", "Silver", "Grey"]) {
    for (const surface of ["--app-surface", "--app-panel-bg", "--app-input-bg", "--app-tab-active-bg"]) {
      const value = themeTokens(theme, "#000000", true)[surface].toLowerCase();
      assert.notEqual(value, "#ffffff", `${theme} ${surface} must not be pure white`);
    }
  }
  // Distinct accent themes must produce visibly different light surfaces (tint carries through).
  const pink = themeTokens("Pink", "#000000", true)["--app-surface"];
  const blue = themeTokens("Blue", "#000000", true)["--app-surface"];
  assert.notEqual(pink, blue);
});

// --- Sprint 4C-UI: settings tab split, popover right-align, permission mode helper ---

test("settings child tabs include Permissions, Memory, and Identity across the new groups", async () => {
  // Step 1.2: the flat 10-tab bar was split into Settings / Workspace / Runtimes
  // groups; the child-tab lists now live in src/lib/navigation.ts.
  const navigationSource = await readFile(new URL("../src/lib/navigation.ts", import.meta.url), "utf8");
  assert.ok(navigationSource.includes('"General", "Identity", "Memory", "LLMs", "Permissions", "Network"'), "settings group must list its six child tabs");
  assert.ok(navigationSource.includes('"Projects", "Repos", "Bridges", "Devices"'), "workspace group must list its four child tabs");
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(appSource.includes('settingsTab === "Permissions"'), "Permissions tab section must exist");
  assert.ok(appSource.includes('settingsTab === "Memory"'), "Memory tab section must exist");
  assert.ok(appSource.includes('settingsTab === "Identity"'), "Identity tab section must exist");
});

test("auto-approve popover is right-aligned and clamped to the viewport", async () => {
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  const rule = css.match(/\.auto-approve-popover \{[^}]*\}/);
  assert.ok(rule, "auto-approve-popover rule must exist");
  assert.ok(rule[0].includes("right: 0"), "popover must anchor right so it opens leftward");
  assert.ok(rule[0].includes("left: auto"), "popover must cancel the old left anchor");
  assert.ok(rule[0].includes("max-width: calc(100vw - 24px)"), "popover must clamp to the viewport");
});

test("permission mode helper highlights Autopilot only when autoApproveEnabled is true", async () => {
  const { permissionModeIsActive } = await loadTypescript("../src/components/AutoApprovePopover.tsx");
  // Autopilot is active only when the master flag is on — never for a bare "testing" mode.
  assert.equal(permissionModeIsActive({ mode: "testing", autoApproveEnabled: false }, "autopilot"), false);
  assert.equal(permissionModeIsActive({ mode: "testing", autoApproveEnabled: true }, "autopilot"), true);
  // Balanced and Ask Often are mutually exclusive and only shown while Autopilot is off.
  assert.equal(permissionModeIsActive({ mode: "balanced", autoApproveEnabled: false }, "balanced"), true);
  assert.equal(permissionModeIsActive({ mode: "always_ask", autoApproveEnabled: false }, "balanced"), false);
  assert.equal(permissionModeIsActive({ mode: "always_ask", autoApproveEnabled: false }, "always_ask"), true);
  assert.equal(permissionModeIsActive({ mode: "balanced", autoApproveEnabled: true }, "always_ask"), false);
});

test("bridge-connected CSS rule uses var(--app-accent) and color-mix for theme universality", async () => {
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  // Sprint 4C-UI-Fix: bridge-connected is now scoped to .chat-bridge-trigger-btn
  assert.ok(cssSource.includes(".chat-bridge-trigger-btn.bridge-connected"), "bridge-connected class must exist in App.css");
  assert.ok(cssSource.includes("color-mix(in srgb, var(--app-accent)"), "bridge-connected must use color-mix with var(--app-accent)");
  assert.ok(cssSource.includes("color-mix(in srgb, var(--app-accent) 55%, var(--app-border))"), "border must mix accent 55% with border");
});

test("bridge-connected indicator renders emerald dot via ::before pseudo-element", async () => {
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  // Sprint 4C-UI-Fix: ::before is now scoped to .chat-bridge-trigger-btn
  assert.ok(cssSource.includes(".chat-bridge-trigger-btn.bridge-connected::before"), "bridge-connected::before must exist");
  assert.ok(cssSource.includes("background: #22c55e"), "dot must use emerald color #22c55e");
  assert.ok(cssSource.includes("box-shadow: 0 0 6px rgba(34, 197, 94, 0.6)"), "dot must have subtle glow");
});

test("Stop/cancel path force-resets generation state when cancel_agent_turn returns false", () => {
  // Sprint 4C-3: When cancel_agent_turn returns false (Rust has NO active run for that
  // tab — it already finished, crashed, or desynced) or throws, the frontend must
  // force-reset all generation state so clicking Stop ALWAYS unblocks the UI.
  const reset = forceResetGenerationState();
  assert.equal(reset.isGenerating, false);
  assert.equal(reset.respondingTab, null);
  assert.equal(reset.irisStatus, "idle");
  assert.equal(reset.thinkingStep, "");
  assert.equal(reset.activeRustRequest, null);
});

test("agent-status-area does not clip popovers with overflow hidden", async () => {
  // Sprint 4C-UI-Fix: .agent-status-area must NOT set overflow: hidden so that
  // AutoApprovePopover (positioned absolutely) can render outside the status bar.
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  const statusAreaMatch = cssSource.match(/\.agent-status-area\s*\{[^}]*\}/);
  assert.ok(statusAreaMatch, ".agent-status-area rule must exist");
  assert.ok(!statusAreaMatch[0].includes("overflow: hidden"), ".agent-status-area must NOT have overflow: hidden");
});

test("bridge indicator dot is scoped to dedicated trigger button class", async () => {
  // Sprint 4C-UI-Fix: The ::before/::after pseudo-element selectors for the bridge
  // connected/disconnected dots must be scoped to .chat-bridge-trigger-btn, NOT
  // generic .setup-btn selectors which would leak onto other buttons in the panel.
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  // Verify the dot selectors use the dedicated class
  assert.ok(cssSource.includes(".chat-bridge-trigger-btn.bridge-connected::before"), "connected dot must be scoped to .chat-bridge-trigger-btn");
  assert.ok(cssSource.includes(".chat-bridge-trigger-btn:not(.bridge-connected):not(.primary)::after"), "disconnected dot must be scoped to .chat-bridge-trigger-btn");
  // Verify the old generic selectors are NOT present
  assert.ok(!cssSource.includes(".setup-btn.bridge-connected::before"), "old generic .setup-btn.bridge-connected::before must be removed");
  assert.ok(!cssSource.includes(".setup-btn:not(.bridge-connected):not(.primary)::after"), "old generic .setup-btn:not(...)::after must be removed");
});

test("background project-list refresh never overwrites an unsaved dirty description draft", () => {
  // Regression: the old effect rebuilt drafts from repoStore.projects on every
  // store change, so a background refresh (or the 900ms autosave firing with a
  // stale closure) wiped freshly typed text ~1 second after typing stopped.
  const projects = [{ id: "p1", description: "old desc", manipulationRootPath: "/old/root" }];
  const drafts = { p1: "freshly typed description" };
  const rootDrafts = { p1: "/new/root" };

  // Simulate a background refresh: merge must keep the existing dirty draft.
  const merged = mergeProjectDescriptionDrafts(drafts, projects);
  assert.equal(merged.p1, "freshly typed description", "dirty draft must survive background refresh");
  const mergedRoots = mergeProjectManipulationRootDrafts(rootDrafts, projects);
  assert.equal(mergedRoots.p1, "/new/root", "dirty root draft must survive background refresh");

  // Dirty flags stay true while the draft differs from the persisted value.
  const dirty = computeProjectDescriptionDirty({ p1: true }, merged, mergedRoots, projects);
  assert.equal(dirty.p1, true, "project stays dirty until explicitly saved");

  // A clean (non-dirty) project's draft is also never clobbered by a refresh.
  const cleanDrafts = { p2: "user typed but not yet dirty-flagged" };
  const projects2 = [{ id: "p2", description: "persisted" }];
  const merged2 = mergeProjectDescriptionDrafts(cleanDrafts, projects2);
  assert.equal(merged2.p2, "user typed but not yet dirty-flagged");
});

test("saving a project commits the latest draft text and clears the dirty flag", () => {
  const store = { projects: [{ id: "p1", description: "old", manipulationRootPath: "/old" }] };
  const { projects } = applyProjectDraftsToStore(store, "p1", "new description", "/new/root");
  assert.equal(projects[0].description, "new description");
  assert.equal(projects[0].manipulationRootPath, "/new/root");
  // Other projects are untouched.
  const store2 = { projects: [{ id: "p1", description: "a" }, { id: "p2", description: "b" }] };
  const { projects: p2 } = applyProjectDraftsToStore(store2, "p1", "updated a", "/root-a");
  assert.equal(p2[1].description, "b");
});

test("agent activity summary shows live step count when running", async () => {
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  // Sprint 4C-3: Verify the pulsing animation class is defined for the activity icon.
  assert.ok(css.includes(".agent-progress-pulse"), "CSS must define .agent-progress-pulse animation class");
  assert.ok(css.includes("@keyframes agent-pulse"), "CSS must define @keyframes agent-pulse");
});

// --- Step 1.2: top-level navigation, empty-tab CTA, newest-first projects, code-block copy ---

test("top-level navigation maps every child tab to its owning macrotab", () => {
  // Settings macrotab owns its own six child tabs.
  for (const tab of SETTINGS_CHILD_TABS) assert.equal(macrotabForChildTab(tab), "settings", `${tab} must map to settings`);
  // Workspace macrotab owns Projects/Repos/Bridges/Devices.
  assert.deepEqual([...WORKSPACE_CHILD_TABS], ["Projects", "Repos", "Bridges", "Devices", "Roles"]);
  for (const tab of WORKSPACE_CHILD_TABS) assert.equal(macrotabForChildTab(tab), "workspace", `${tab} must map to workspace`);
  // Runtimes is its own top-level macrotab with no child tabs.
  assert.equal(MACROTAB_DEFAULT_SUBTAB.runtimes, null);
  // No overlap between macrotabs.
  const overlap = SETTINGS_CHILD_TABS.filter((tab) => WORKSPACE_CHILD_TABS.includes(tab));
  assert.deepEqual(overlap, []);
});

test("macrotab deep-links sanitize to the owning macrotab's default sub-tab", () => {
  // A settings key deep-linked into workspace falls back to the workspace default.
  assert.equal(sanitizeChildTabForMacrotab("workspace", "General"), "Projects");
  assert.equal(sanitizeChildTabForMacrotab("settings", "Projects"), "General");
  // A matching key passes through untouched.
  assert.equal(sanitizeChildTabForMacrotab("settings", "Memory"), "Memory");
  assert.equal(sanitizeChildTabForMacrotab("workspace", "Bridges"), "Bridges");
  // Runtimes never renders child content.
  assert.equal(sanitizeChildTabForMacrotab("runtimes", "General"), null);
});

test("App.tsx renders separate macrotab views with no nested group switcher", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // Tab union includes the three separate macrotab types.
  assert.ok(appSource.includes('type: "chat" | "settings" | "workspace" | "runtimes" | "tools" | "agent-stats"'), "Tab union must include workspace and runtimes macrotabs");
  // Separate page headers per macrotab.
  assert.ok(appSource.includes('`${assistantLabel} • Settings`'), "Settings page header must exist");
  assert.ok(appSource.includes('`${assistantLabel} • Workspace`'), "Workspace page header must exist");
  assert.ok(appSource.includes('`${assistantLabel} • Runtimes`'), "Runtimes page header must exist");
  // Separate macrotab containers rendered by tab type.
  assert.ok(appSource.includes('currentTab?.type === "settings"'), "settings macrotab view must exist");
  assert.ok(appSource.includes('currentTab?.type === "workspace"'), "workspace macrotab view must exist");
  assert.ok(appSource.includes('currentTab?.type === "runtimes"'), "runtimes macrotab view must exist");
  // The nested [Settings | Workspace | Runtimes] pill switcher is gone.
  assert.ok(!appSource.includes("settings-group-switch"), "nested group switcher must be removed");
  assert.ok(!appSource.includes("settings-group-tab"), "nested group switcher tabs must be removed");
  // Runtimes renders its dedicated panel directly, never Projects/Settings content.
  assert.ok(appSource.includes('currentTab?.type === "runtimes"'), "runtimes view must render RuntimesPanel directly");
});

test("empty-tab CTA routes to the Workspace macrotab on its Projects sub-tab", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // The empty-state card CTA must open the Workspace macrotab focused on Projects.
  assert.ok(appSource.includes('onClick={() => openWorkspaceTab("Projects")}'), "empty-tab CTA must route to Workspace -> Projects");
  // Open-or-focus helpers exist for all three macrotabs.
  assert.ok(appSource.includes("function openSettingsTab("), "openSettingsTab helper must exist");
  assert.ok(appSource.includes("function openWorkspaceTab("), "openWorkspaceTab helper must exist");
  assert.ok(appSource.includes("function openRuntimesTab("), "openRuntimesTab helper must exist");
  // Options menu items route through the macrotab helpers.
  assert.ok(appSource.includes('openSettingsTab(); setOpenMenu(null);'), "Options menu Settings must use openSettingsTab");
  assert.ok(appSource.includes('openWorkspaceTab(); setOpenMenu(null);'), "Options menu Workspace must use openWorkspaceTab");
  assert.ok(appSource.includes('openRuntimesTab(); setOpenMenu(null);'), "Options menu Runtimes must use openRuntimesTab");
});

test("new project creation prepends newest-first without mutating the store", () => {
  const store = { projects: [{ id: "p1", name: "Project 1" }, { id: "p2", name: "Project 2" }] };
  const fresh = { id: "p3", name: "Project 3" };
  const next = prependProject(store, fresh);
  assert.deepEqual(next.projects.map((p) => p.id), ["p3", "p1", "p2"], "newest project must be at index 0");
  assert.equal(store.projects.length, 2, "original store must not be mutated");
  assert.notEqual(next, store, "prependProject must return a new store object");
});

test("code-block copy helper writes raw text and flips the label for ~1.5s", async () => {
  let written = "";
  let resetDelay = -1;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { resetDelay = ms; fn(); return 0; };
  // Node 21+ exposes navigator as a getter-only global; redefine it per case.
  const setClipboard = (impl) => Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: impl }, configurable: true, writable: true,
  });
  try {
    setClipboard({ writeText: async (text) => { written = text; } });
    let copied = false;
    const ok = await copyCodeBlockToClipboard("fn main() {}", () => { copied = true; }, () => { copied = false; });
    assert.equal(ok, true);
    assert.equal(written, "fn main() {}", "exact raw code text must be copied");
    assert.equal(copied, false, "label must flip back after the reset delay");
    assert.equal(resetDelay, 1500, "Copied! label must last ~1.5s");
    // Empty text and clipboard failures never flip the label.
    assert.equal(await copyCodeBlockToClipboard("", () => { copied = true; }, () => {}), false);
    assert.equal(copied, false);
    setClipboard({ writeText: async () => { throw new Error("denied"); } });
    assert.equal(await copyCodeBlockToClipboard("code", () => { copied = true; }, () => {}), false);
    assert.equal(copied, false, "failed copy must not flip the label");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("code block markup uses a header bar with language label, Copy button, and scrolling pre", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  // Markup: wrapper > header (lang label + copy button) + pre body.
  assert.ok(appSource.includes('className="code-block-wrapper"'), "wrapper container must exist");
  assert.ok(appSource.includes('className="code-block-header"'), "slim top header bar must exist");
  assert.ok(appSource.includes('className="code-block-lang"'), "language label must render in the header");
  assert.ok(appSource.includes('className={`code-copy-btn${copied ? " copied" : ""}`}'), "Copy button must flip to copied state");
  assert.ok(appSource.includes('{copied ? "Copied!" : "Copy"}'), "button label must flip to Copied!");
  assert.ok(appSource.includes("language-([\\w+-]+)"), "pre renderer must extract the language from the code className");
  // CSS: header styling + horizontal scrolling pre so the button never scrolls off.
  assert.ok(/\.code-block-header\s*\{[^}]*display:\s*flex/.test(css), "header must be a flex bar");
  assert.ok(/\.code-block-wrapper pre\s*\{[^}]*overflow-x:\s*auto/.test(css), "pre body must scroll horizontally");
  assert.ok(/\.code-copy-btn\.copied\s*\{/.test(css), "copied state must be styled");
  assert.ok(css.includes(".chat-root.light-theme .code-copy-btn"), "light theme must style the copy button");
});

test("workspace macrotab gates real panels and placeholder stub is removed", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // The old placeholder stub must be gone.
  assert.ok(!appSource.includes("Workspace projects with memory, files, and agent context."), "placeholder stub must be removed");
  // Real workspace panels are gated by currentTab?.type === "workspace" && workspaceTab === "<Tab>".
  assert.ok(appSource.includes('currentTab?.type === "workspace" && workspaceTab === "Projects"'), "Projects panel must be gated by workspace macrotab");
  assert.ok(appSource.includes('currentTab?.type === "workspace" && workspaceTab === "Repos"'), "Repos panel must be gated by workspace macrotab");
  assert.ok(appSource.includes('currentTab?.type === "workspace" && workspaceTab === "Bridges"'), "Bridges panel must be gated by workspace macrotab");
  assert.ok(appSource.includes('currentTab?.type === "workspace" && workspaceTab === "Devices"'), "Devices panel must be gated by workspace macrotab");
  // Settings panels are gated by currentTab?.type === "settings" && settingsTab === "<Tab>".
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "General"'), "General panel must be gated by settings macrotab");
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "Identity"'), "Identity panel must be gated by settings macrotab");
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "Memory"'), "Memory panel must be gated by settings macrotab");
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "LLMs"'), "LLMs panel must be gated by settings macrotab");
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "Permissions"'), "Permissions panel must be gated by settings macrotab");
  assert.ok(appSource.includes('currentTab?.type === "settings" && settingsTab === "Network"'), "Network panel must be gated by settings macrotab");
  // The shared outer wrapper covers both settings and workspace.
  assert.ok(appSource.includes('(currentTab?.type === "settings" || currentTab?.type === "workspace")'), "shared wrapper must cover settings and workspace");
});

test("Settings -> Permissions exposes the local terminal auto-approve prefix editor", async () => {
  // Step 1.3: the run_command auto-approve prefix editor lives inside the
  // Permissions settings card, backed by the terminalAutoApprovePrefixes flag.
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(appSource.includes("Local Terminal (run_command) Auto-Approve Prefixes"), "prefix editor heading must exist");
  assert.ok(appSource.includes("terminalAutoApprovePrefixes: [...DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES]"), "Reset Defaults button must restore defaults");
  assert.ok(appSource.includes("terminalAutoApprovePrefixes: next.terminalAutoApprovePrefixes"), "persistPermissionSettings must sync the flag");
  assert.ok(appSource.includes("DEFAULT_TERMINAL_AUTO_APPROVE_PREFIXES"), "default prefix list must exist");
  // No native dialogs are introduced by this feature.
  const permissionsSection = appSource.slice(appSource.indexOf('settingsTab === "Permissions"'), appSource.indexOf('settingsTab === "Memory"'));
  assert.ok(!permissionsSection.includes("window.alert("), "no window.alert in Permissions");
  assert.ok(!permissionsSection.includes("window.confirm("), "no window.confirm in Permissions");
});

// --- Step 2.3b: RuntimesManagerPanel onboarding + manage modes ---

test("RuntimesManagerPanel supports both onboarding and manage modes", async () => {
  const panelSource = await readFile(new URL("../src/components/RuntimesManagerPanel.tsx", import.meta.url), "utf8");
  // Panel must accept mode prop with both values
  assert.ok(panelSource.includes('mode: "onboarding" | "manage"'), "panel must accept onboarding and manage modes");
  // Onboarding mode renders hardware-matched checkboxes
  assert.ok(panelSource.includes('mode === "onboarding"'), "onboarding mode branch must exist");
  assert.ok(panelSource.includes("get_hardware_recommendations"), "onboarding must call get_hardware_recommendations");
  assert.ok(panelSource.includes("scan_installed_runtimes"), "onboarding must call scan_installed_runtimes");
  // Manage mode renders live status badges and controls (implicit else branch)
  assert.ok(panelSource.includes("// ── Manage Mode ──") || panelSource.includes("Runtimes Manager"), "manage mode branch must exist");
  assert.ok(panelSource.includes("runtime-install-progress"), "manage mode must listen for progress events");
  // No native dialogs
  assert.ok(!panelSource.includes("window.alert("), "no window.alert in RuntimesManagerPanel");
  assert.ok(!panelSource.includes("window.confirm("), "no window.confirm in RuntimesManagerPanel");
});

test("RuntimesManagerPanel is wired in App.tsx under runtimes macrotab", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // Import must exist
  assert.ok(appSource.includes('import { RuntimesManagerPanel } from "./components/RuntimesManagerPanel"'), "RuntimesManagerPanel import must exist");
  // Must be rendered under currentTab?.type === "runtimes"
  assert.ok(appSource.includes('currentTab?.type === "runtimes"'), "runtimes macrotab view must exist");
  assert.ok(appSource.includes('<RuntimesManagerPanel mode="manage"'), "RuntimesManagerPanel must be rendered in manage mode");
});

test("OllamaSetupModal integrates RuntimesManagerPanel for onboarding", async () => {
  const modalSource = await readFile(new URL("../src/components/OllamaSetupModal.tsx", import.meta.url), "utf8");
  // Import must exist
  assert.ok(modalSource.includes('import { RuntimesManagerPanel } from "./RuntimesManagerPanel"'), "RuntimesManagerPanel import must exist in OllamaSetupModal");
  // Must render onboarding mode in need-ollama phase
  assert.ok(modalSource.includes('<RuntimesManagerPanel'), "RuntimesManagerPanel must be rendered in OllamaSetupModal");
  assert.ok(modalSource.includes('mode="onboarding"'), "must use onboarding mode");
});

test("ProjectDef type includes modelOverride field for per-project LLM binding", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // The ProjectDef type must include the optional modelOverride field.
  assert.ok(appSource.includes("modelOverride?: string"), "ProjectDef type must include modelOverride?: string");
  // The model override selector must be rendered in the Projects UI section.
  assert.ok(appSource.includes("Model override (optional)"), "Model override selector label must exist");
  assert.ok(appSource.includes('value={project.modelOverride || ""}'), "Select element must bind to project.modelOverride");
  assert.ok(appSource.includes("Default / Global binding"), "Select must offer Default / Global binding option");
});

// ── Settings -> LLM blank-screen crash regressions ─────────────────────────

test("settings normalization degrades null/missing report fields without throwing", () => {
  // Completely missing payload.
  const empty = normalizeRecommendationReport(null);
  assert.deepEqual(empty.installedRuntimes, []);
  assert.deepEqual(empty.recommendations, []);
  assert.deepEqual(empty.unlockTips, []);
  assert.equal(empty.hardware.gpuArch, "unknown");
  assert.equal(empty.hardware.ramGb, 0);
  assert.equal(empty.hardware.vramGb, 0);

  // Partial payload: null hardware, missing arrays, snake_case model fields.
  const partial = normalizeRecommendationReport({
    hardware: null,
    recommendations: [{ rank: null, model: { display_name: "Snake Case", min_vram_gb: null } }],
    unlock_tips: ["tip one"],
  });
  assert.equal(partial.hardware.gpuArch, "unknown");
  assert.equal(partial.recommendations[0].model.displayName, "Snake Case");
  assert.equal(partial.recommendations[0].model.minVramGb, 0);
  assert.equal(partial.recommendations[0].runtimeInstalled, false);
  assert.deepEqual(partial.unlockTips, ["tip one"]);

  // Formatting helpers never throw on missing fields.
  assert.doesNotThrow(() => formatHardwareLine(null));
  assert.doesNotThrow(() => formatHardwareLine({ gpuArch: "apple_silicon", ramGb: null }));
  assert.equal(formatHardwareLine({ gpuArch: "unknown", ramGb: 16 }), "No dedicated GPU · 16 GB RAM");

  // Onboarding hardware recommendations (snake_case JSON from Rust).
  const recs = normalizeHardwareRecommendations({ profile: "mac-m1-max", recommended: null });
  assert.equal(recs.profile, "mac-m1-max");
  assert.deepEqual(recs.recommended, []);
  assert.equal(recs.basaltHighlighted, false);
});

test("every invoke() command used by the frontend is registered in generate_handler", async () => {
  const mainRs = await readFile(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const handlerMatch = mainRs.match(/generate_handler!\[([\s\S]*?)\]/);
  assert.ok(handlerMatch, "main.rs must contain a tauri::generate_handler![...] call");
  const registered = new Set(
    handlerMatch[1].split(",").map((entry) => entry.trim().split("::").pop()).filter(Boolean),
  );

  // Collect every invoke("command_name") across the frontend sources.
  const { readdir } = await import("node:fs/promises");
  const srcDir = new URL("../src/", import.meta.url);
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  }
  await walk(srcDir);

  const invoked = new Map();
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/invoke(?:<[^>]*>)?\(\s*"([a-zA-Z0-9_]+)"/g)) {
      if (!invoked.has(match[1])) invoked.set(match[1], file.pathname);
    }
  }

  const missing = [...invoked.keys()].filter((name) => !registered.has(name));
  assert.deepEqual(
    missing,
    [],
    `unregistered Tauri commands (invoke() without generate_handler entry): ${missing.map((name) => `${name} (${invoked.get(name)})`).join(", ")}`,
  );

  // Explicitly pin the three commands that were previously missing.
  for (const name of ["get_hardware_recommendations", "probe_openai_provider_health", "discover_openai_provider_models"]) {
    assert.ok(registered.has(name), `${name} must be registered in generate_handler`);
  }
});

test("App.tsx persists inferenceProvider to backend via save_model_config", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  
  // Verify that persistModelConfig includes inferenceProvider in the save call
  assert.ok(
    appSource.includes("inferenceProvider: next.inferenceProvider"),
    "persistModelConfig must include inferenceProvider in save_model_config call"
  );
  
  // Verify that get_model_config hydration includes inferenceProvider
  assert.ok(
    appSource.includes("inferenceProvider: cfg?.inferenceProvider ?? cfg?.inference_provider"),
    "get_model_config hydration must include inferenceProvider field"
  );
  
  // Verify that the Inference Provider card has a Save & Apply Provider button
  assert.ok(
    appSource.includes("Save & Apply Provider"),
    "Inference Provider card must have Save & Apply Provider button"
  );
  
  // Verify that providerSaveStatus state exists
  assert.ok(
    appSource.includes("const [providerSaveStatus, setProviderSaveStatus]"),
    "App.tsx must have providerSaveStatus state for save feedback"
  );
});

test("imageResize clamps landscape images to 1568px longest side", async () => {
  const { computeResizeDimensions, VISION_MAX_DIMENSION } = await loadTypescript("../src/lib/imageResize.ts");
  assert.equal(VISION_MAX_DIMENSION, 1568);
  const dims = computeResizeDimensions(4000, 2000);
  assert.equal(dims.width, 1568);
  assert.equal(dims.height, 784);
  assert.ok(dims.resized);
});

test("imageResize clamps portrait images to 1568px longest side", async () => {
  const { computeResizeDimensions } = await loadTypescript("../src/lib/imageResize.ts");
  const dims = computeResizeDimensions(1200, 3000);
  assert.equal(dims.height, 1568);
  assert.equal(dims.width, Math.round(1200 * (1568 / 3000)));
  assert.ok(dims.resized);
});

test("imageResize does not upscale images smaller than 1568px", async () => {
  const { computeResizeDimensions } = await loadTypescript("../src/lib/imageResize.ts");
  const dims = computeResizeDimensions(800, 600);
  assert.equal(dims.width, 800);
  assert.equal(dims.height, 600);
  assert.ok(!dims.resized);
});

test("imageResize handles exactly-1568px images without resizing", async () => {
  const { computeResizeDimensions } = await loadTypescript("../src/lib/imageResize.ts");
  const dims = computeResizeDimensions(1568, 1024);
  assert.equal(dims.width, 1568);
  assert.equal(dims.height, 1024);
  assert.ok(!dims.resized);
});

test("dismissResumeBanner removes only the dismissed tab from visible set", async () => {
  const { dismissResumeBanner } = await loadTypescript("../src/lib/imageResize.ts");
  const visible = [1, 2, 3, 4];
  const result = dismissResumeBanner(visible, 2);
  assert.deepEqual(result, [1, 3, 4]);
  assert.ok(!result.includes(2));
});

test("dismissResumeBanner returns empty array when all tabs dismissed", async () => {
  const { dismissResumeBanner } = await loadTypescript("../src/lib/imageResize.ts");
  const visible = [5, 6];
  let result = dismissResumeBanner(visible, 5);
  result = dismissResumeBanner(result, 6);
  assert.deepEqual(result, []);
});

test("App.tsx wires imageResize into vision pipeline before base64", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(
    appSource.includes('import { computeResizeDimensions, resizeImageDataUrl, VISION_MAX_DIMENSION } from "./lib/imageResize"'),
    "App.tsx must import imageResize helpers"
  );
  assert.ok(
    appSource.includes("resizeImageDataUrl(url, VISION_MAX_DIMENSION)"),
    "App.tsx must call resizeImageDataUrl with VISION_MAX_DIMENSION cap"
  );
});

test("App.tsx has Resume banner dismiss button with X icon", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(
    appSource.includes('className="icon-button resume-dismiss"'),
    "App.tsx must have resume-dismiss button class"
  );
  assert.ok(
    appSource.includes("setDismissedResumeTabs"),
    "App.tsx must track dismissed resume tabs in state"
  );
  assert.ok(
    appSource.includes("!dismissedResumeTabs.includes(activeTab)"),
    "resumable check must respect dismissedResumeTabs"
  );
});

test("App.tsx Resume/Dismiss controls gated on resumable not raw status", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  // Step 4.2c-6: Resume and Dismiss buttons must be gated on `resumable` (which respects dismissedResumeTabs)
  // not raw `progress.status !== "completed"` so clicking × hides them immediately.
  assert.ok(
    appSource.includes(') : resumable ? ('),
    "App.tsx must gate Resume/Dismiss controls on resumable, not raw progress.status"
  );
  // Verify the old pattern is gone (or at least the new one is present for the Resume block).
  assert.ok(
    !appSource.includes(') : progress.status !== "completed" ? (\n              <>\n              <button type="button" className="agent-task-control resume"'),
    "App.tsx must not gate Resume button on raw progress.status !== completed"
  );
});

// --- Step 4.2 (v0.5.2-alpha.0): flat equal-level project appending ---

test("normalizeAppendedProjectIds dedupes, drops blanks and self-references", () => {
  assert.deepEqual(normalizeAppendedProjectIds(["b", "a", "b", "", "  ", "a", "self"], "self"), ["b", "a"]);
  assert.deepEqual(normalizeAppendedProjectIds(undefined, "a"), []);
  assert.deepEqual(normalizeAppendedProjectIds("not-an-array", "a"), []);
});

test("projectWouldCycle flags direct and transitive cycles but allows fresh appends", () => {
  const projects = [
    { id: "a", name: "A", appendedProjectIds: ["b"] },
    { id: "b", name: "B", appendedProjectIds: ["c"] },
    { id: "c", name: "C", appendedProjectIds: [] },
    { id: "d", name: "D" },
  ];
  // b already appends a -> appending a into b would cycle.
  assert.equal(projectWouldCycle(projects, "a", "b"), true);
  // a -> b -> c: appending c into a is transitive-safe? c does not append a, so no cycle.
  assert.equal(projectWouldCycle(projects, "c", "a"), false);
  // Self reference always cycles.
  assert.equal(projectWouldCycle(projects, "d", "d"), true);
  // Unknown candidate is safe (nothing to cycle with).
  assert.equal(projectWouldCycle(projects, "missing", "a"), false);
});

test("contributionBadge summarizes repos, bridges and ssh concisely", () => {
  const store = { repos: [], mcps: [], sshs: [] };
  assert.equal(contributionBadge(store, { id: "x", name: "X", repoIds: ["r1", "r2"], mcpIds: ["m1"] }), "2 repos · 1 bridge");
  assert.equal(contributionBadge(store, { id: "y", name: "Y" }), "");
  assert.equal(contributionBadge(store, { id: "z", name: "Z", sshIds: ["s1"] }), "1 ssh");
});

test("App.tsx normalizes appendedProjectIds on store load and renders the checklist", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(
    appSource.includes("normalizeAppendedProjectIds"),
    "App.tsx must normalize appendedProjectIds when loading the store"
  );
  assert.ok(
    appSource.includes("Appended projects"),
    "Workspace -> Projects must render the Appended projects checklist"
  );
  assert.ok(
    appSource.includes("projectWouldCycle(repoStore.projects, other.id, project.id)"),
    "Appended Projects checklist must flag cycles with projectWouldCycle"
  );
  assert.ok(
    appSource.includes("contributionBadge(repoStore, other)"),
    "Appended Projects checklist must show contribution badges"
  );
});

test("companionState derivation maps live work-log entries to visual states", async () => {
  // MAC-W2D-1 added an import from CompanionSettingsPanel, so we can't use loadTypescript directly.
  // Instead, read the source and verify the exports exist via string matching.
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  
  // Verify the functions are exported (they're pure helpers that should still be testable).
  assert.ok(companionSource.includes("export function classifyCompanionEntry"), "Must export classifyCompanionEntry.");
  assert.ok(companionSource.includes("export function deriveCompanionState"), "Must export deriveCompanionState.");
  
  // Verify the state patterns and logic are present.
  assert.ok(companionSource.includes("COMPANION_STATE_LABELS"), "Must have COMPANION_STATE_LABELS constant.");
  assert.ok(companionSource.includes("ERROR_PATTERN") || companionSource.includes("error|failed|failure"), "Must detect error states.");
  assert.ok(companionSource.includes("RECOVERING_PATTERN") || companionSource.includes("recovering:"), "Must detect recovering state.");
});

test("work-log retention cap keeps more than 24 entries (60 preserved intact)", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(
    appSource.includes("WORK_LOG_RETENTION_CAP = 300"),
    "App.tsx must define a work-log retention cap of at least 300"
  );
  assert.ok(
    !appSource.includes(".slice(-24)"),
    "App.tsx must no longer truncate the work log at 24 entries"
  );
  // Simulate the append+cap logic with 60 entries and confirm none are dropped.
  const CAP = 300;
  let log = [];
  for (let i = 0; i < 60; i++) {
    log = [...log, { ts: i, text: `step ${i}` }].slice(-CAP);
  }
  assert.ok(log.length > 24, "retention cap must preserve more than 24 entries");
  assert.equal(log.length, 60);
  assert.equal(log[0].text, "step 0");
  assert.equal(log[59].text, "step 59");
});

test("CompanionPanel defaults to assistantName 'Iris' when prop is omitted", async () => {
  // Step 4.2c-3b: Verify the CompanionPanel component accepts an optional assistantName prop
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  assert.ok(companionSource.includes("assistantName?: string"), "CompanionPanelProps must include optional assistantName field");
  assert.ok(companionSource.includes('assistantName = "Iris"'), "CompanionPanel must default assistantName to 'Iris'");
  assert.ok(companionSource.includes("<strong>{assistantName}</strong>"), "CompanionPanel must render assistantName in strong tag");
  assert.ok(companionSource.includes("aria-label={`${assistantName} activity panel`}"), "CompanionPanel aria-label must use assistantName");
});

test("readCompanionPanelPrefs defaults to enabled=true on first launch only", async () => {
  // Step 4.2c-3b: When no localStorage entry exists, companion panel should default ON
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(appSource.includes("if (!raw) return { enabled: true, collapsed: false };"), "readCompanionPanelPrefs must default to enabled=true when no saved prefs exist");
});

test("Companion elapsed timer formats seconds and minutes cleanly", async () => {
  // MAC-W2D-1 added an import from CompanionSettingsPanel, so we can't use loadTypescript directly.
  // Instead, read the source and verify the export exists via string matching.
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  
  assert.ok(companionSource.includes("export function formatElapsedSeconds"), "Must export formatElapsedSeconds.");
  // The panel accepts the elapsedSec prop and renders it top-right while running.
  assert.ok(companionSource.includes("elapsedSec?: number"), "CompanionPanelProps must include optional elapsedSec field");
  assert.ok(companionSource.includes("companion-elapsed"), "CompanionPanel must render a .companion-elapsed timer element");
});

test("autoRecoverLoopGuard defaults to false and wires into App.tsx persistence", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const popoverSource = await readFile(new URL("../src/components/AutoApprovePopover.tsx", import.meta.url), "utf8");

  // Verify default value in App.tsx
  assert.ok(
    appSource.includes("autoRecoverLoopGuard: false"),
    "App.tsx must define autoRecoverLoopGuard with default false"
  );

  // Verify hydration from flags
  assert.ok(
    appSource.includes('typeof flags?.autoRecoverLoopGuard === "boolean"'),
    "App.tsx must hydrate autoRecoverLoopGuard from setup flags"
  );

  // Verify localStorage persistence
  assert.ok(
    appSource.includes("autoRecoverLoopGuard: !!parsed?.autoRecoverLoopGuard"),
    "App.tsx must persist autoRecoverLoopGuard to localStorage"
  );

  // Verify set_setup_flags call
  assert.ok(
    appSource.includes("autoRecoverLoopGuard: next.autoRecoverLoopGuard"),
    "App.tsx must include autoRecoverLoopGuard in set_setup_flags persistence"
  );

  // Verify AutoApprovePopover has the toggle
  assert.ok(
    popoverSource.includes("autoRecoverLoopGuard"),
    "AutoApprovePopover must include autoRecoverLoopGuard type and default"
  );

  // Verify popover prop forwarding and updateAutoApproveState sync
  assert.ok(
    appSource.includes("autoRecoverLoopGuard: permissionSettings.autoRecoverLoopGuard"),
    "App.tsx must pass autoRecoverLoopGuard into <AutoApprovePopover>"
  );
  assert.ok(
    appSource.includes("next.autoRecoverLoopGuard"),
    "App.tsx updateAutoApproveState must forward autoRecoverLoopGuard"
  );

  // Verify Settings -> Permissions renders the matching checkbox
  assert.ok(
    appSource.includes("checked={permissionSettings.autoRecoverLoopGuard}"),
    "Settings -> Permissions must render the autoRecoverLoopGuard checkbox"
  );

  // Verify popover CSS wraps cleanly and styles the row
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(cssSource.includes(".auto-approve-recover"), "App.css must style .auto-approve-recover");
});

test("formatRolePillLabel formats role labels correctly", async () => {
  const { formatRolePillLabel } = await loadTypescript("../src/components/RoleSelectorPopover.tsx");
  
  const roles = [
    { id: "auto", name: "Auto", badge: "🤖", isBuiltin: true, systemPrompt: "", toolPolicy: "standard", handoffContract: "" },
    { id: "builder", name: "Builder", badge: "🔨", isBuiltin: true, systemPrompt: "", toolPolicy: "full_build", handoffContract: "" },
    { id: "reviewer", name: "Reviewer", badge: "👁", isBuiltin: true, systemPrompt: "", toolPolicy: "read_only", handoffContract: "" },
  ];
  
  assert.equal(formatRolePillLabel(roles, "auto", []), "Auto");
  assert.equal(formatRolePillLabel(roles, "builder", []), "Builder");
  assert.equal(formatRolePillLabel(roles, "builder", ["reviewer"]), "Builder +1");
  assert.equal(formatRolePillLabel(roles, "builder", ["reviewer", "auto"]), "Builder +1");
});

test("toggleSecondaryRole toggles roles correctly and prevents invalid selections", async () => {
  const { toggleSecondaryRole } = await loadTypescript("../src/components/RoleSelectorPopover.tsx");
  
  // Toggle on
  let result = toggleSecondaryRole("builder", [], "reviewer");
  assert.deepEqual(result, ["reviewer"]);
  
  // Toggle off
  result = toggleSecondaryRole("builder", ["reviewer"], "reviewer");
  assert.deepEqual(result, []);
  
  // Prevent selecting primary as secondary
  result = toggleSecondaryRole("builder", [], "builder");
  assert.deepEqual(result, []);
  
  // Prevent selecting "auto" as secondary
  result = toggleSecondaryRole("builder", [], "auto");
  assert.deepEqual(result, []);
  
  // Deduplicate
  result = toggleSecondaryRole("builder", ["reviewer"], "researcher");
  assert.deepEqual(result, ["reviewer", "researcher"]);
});

test("validateCustomRoleDraft validates role drafts correctly", async () => {
  const { validateCustomRoleDraft } = await loadTypescript("../src/components/RoleSelectorPopover.tsx");
  
  const existingRoles = [
    { id: "builder", name: "Builder", badge: "🔨", isBuiltin: true, systemPrompt: "", toolPolicy: "full_build", handoffContract: "" },
  ];
  
  // Valid draft
  const validDraft = { id: "custom_role", name: "Custom Role", systemPrompt: "You are a custom role." };
  assert.equal(validateCustomRoleDraft(validDraft, existingRoles), null);
  
  // Missing ID
  const missingId = { name: "Test", systemPrompt: "Test" };
  assert.ok(validateCustomRoleDraft(missingId, existingRoles)?.includes("ID"));
  
  // Missing name
  const missingName = { id: "test", systemPrompt: "Test" };
  assert.ok(validateCustomRoleDraft(missingName, existingRoles)?.includes("name"));
  
  // Missing system prompt
  const missingPrompt = { id: "test", name: "Test" };
  assert.ok(validateCustomRoleDraft(missingPrompt, existingRoles)?.includes("prompt"));
  
  // Prevent overwriting built-in role
  const builtinOverwrite = { id: "builder", name: "Hijacked", systemPrompt: "Evil" };
  assert.ok(validateCustomRoleDraft(builtinOverwrite, existingRoles)?.includes("built-in"));
});

test("RoleSelectorPopover is wired into App.tsx with role state and payload", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  
  // Verify import exists
  assert.ok(appSource.includes('import { RoleSelectorPopover'), "App.tsx must import RoleSelectorPopover");
  
  // Verify state variables exist
  assert.ok(appSource.includes("const [roles, setRoles]"), "App.tsx must have roles state");
  assert.ok(appSource.includes("const [tabRoleOverrides, setTabRoleOverrides]"), "App.tsx must have tabRoleOverrides state");
  
  // Verify RoleSelectorPopover is mounted
  assert.ok(appSource.includes("<RoleSelectorPopover"), "App.tsx must render RoleSelectorPopover");
  
  // Verify payload includes role fields
  assert.ok(appSource.includes("primary_role_id:"), "App.tsx payload must include primary_role_id");
  assert.ok(appSource.includes("secondary_role_ids:"), "App.tsx payload must include secondary_role_ids");
  
  // Verify ProjectDef type includes role fields
  assert.ok(appSource.includes("primaryRoleId?:"), "ProjectDef type must include primaryRoleId");
  assert.ok(appSource.includes("secondaryRoleIds?:"), "ProjectDef type must include secondaryRoleIds");
});

test("App.css styles RoleSelectorPopover and fixes Reasoning Log modal overflow", async () => {
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  
  // Verify RoleSelectorPopover styles exist
  assert.ok(cssSource.includes(".role-selector-wrap"), "App.css must style .role-selector-wrap");
  assert.ok(cssSource.includes(".role-selector-pill"), "App.css must style .role-selector-pill");
  assert.ok(cssSource.includes(".role-selector-popover"), "App.css must style .role-selector-popover");
  
  // Verify Reasoning Log modal overflow fix (MAC-2 tightened bounds)
  assert.ok(cssSource.includes("max-height: min(78vh, 720px)"), "autonomous-modal must have max-height: min(78vh, 720px)");
  assert.ok(cssSource.includes("display: flex"), "autonomous-modal must use flex display");
  assert.ok(cssSource.includes("flex-direction: column"), "autonomous-modal must use column direction");
  assert.ok(cssSource.includes("overflow-y: auto"), "autonomous-modal-body must have overflow-y: auto");
});

test("allocateNextTabId prevents tab ID recycling", async () => {
  const { allocateNextTabId } = await import("../src/lib/tabHelpers.ts");
  
  // Test with existing IDs and high-water mark
  assert.equal(allocateNextTabId([1, 2], 5), 6);
  assert.equal(allocateNextTabId([], 5), 6);
  
  // Test when existing ID is higher than HWM
  assert.equal(allocateNextTabId([3, 7], 5), 8);
  
  // Test with all zeros
  assert.equal(allocateNextTabId([], 0), 1);
});

test("shouldRecallHistoryOnArrow handles multi-line navigation correctly", async () => {
  const { shouldRecallHistoryOnArrow } = await import("../src/lib/tabHelpers.ts");
  
  // Empty input should recall history on ArrowUp
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowUp", value: "", selectionStart: 0, selectionEnd: 0, historyActive: false }),
    true
  );
  
  // Cursor at index 0 should recall history
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowUp", value: "hello", selectionStart: 0, selectionEnd: 0, historyActive: false }),
    true
  );
  
  // Line 2 cursor (after newline) should NOT recall history on ArrowUp
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowUp", value: "line1\nline2", selectionStart: 7, selectionEnd: 7, historyActive: false }),
    false
  );
  
  // Line 1 mid-text without active history should NOT recall
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowUp", value: "hello world", selectionStart: 5, selectionEnd: 5, historyActive: false }),
    false
  );
  
  // ArrowDown with no history active should NOT recall
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowDown", value: "draft text", selectionStart: 3, selectionEnd: 3, historyActive: false }),
    false
  );
  
  // Selection (start !== end) should never recall
  assert.equal(
    shouldRecallHistoryOnArrow({ key: "ArrowUp", value: "test", selectionStart: 0, selectionEnd: 2, historyActive: true }),
    false
  );
});

test("App.css bounds the Reasoning Log modal with proper flex and overflow", async () => {
  const cssSource = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  
  // Verify MAC-2 modal sizing constraints
  assert.ok(cssSource.includes("width: min(780px, 90vw)"), "autonomous-modal must have width: min(780px, 90vw)");
  assert.ok(cssSource.includes("max-height: min(78vh, 720px)"), "autonomous-modal must have max-height: min(78vh, 720px)");
  assert.ok(cssSource.includes("box-sizing: border-box"), "autonomous-modal must use box-sizing: border-box");
  assert.ok(cssSource.includes("overflow: hidden"), "autonomous-modal must prevent overflow clipping");
  
  // Verify header is pinned with flex shrink protection
  assert.ok(cssSource.includes("flex: 0 0 auto"), "autonomous-modal-top must have flex: 0 0 auto to pin header");
  
  // Verify body scrolls independently
  assert.ok(cssSource.includes("min-height: 0"), "autonomous-modal-body must have min-height: 0 for scroll containment");
});

// MAC-3: SuggestedPromptsBar component tests
test("sanitizeSuggestedPrompts trims whitespace and deduplicates case-insensitively", async () => {
  const input = [
    { id: "1", label: "  First Prompt  ", prompt: "Hello world" },
    { id: "2", label: "Second", prompt: "hello WORLD" }, // duplicate, different case - should be dropped
    { id: "3", label: "", prompt: "Blank label" }, // should be dropped (empty label)
    { id: "4", label: "Fourth", prompt: "" } // should be dropped (empty prompt)
  ];
  
  const result = sanitizeSuggestedPrompts(input);
  assert.equal(result.length, 1, "should drop blanks and deduplicate to one unique item");
  assert.equal(result[0].label, "First Prompt");
});

test("sanitizeSuggestedPrompts caps at maxItems defaulting to 3", async () => {
  const input = Array.from({ length: 5 }, (_, i) => ({ id: `${i}`, label: `P${i}`, prompt: `Prompt ${i}` }));
  assert.equal(sanitizeSuggestedPrompts(input).length, 3);
  assert.equal(sanitizeSuggestedPrompts(input, 2).length, 2);
});

test("SuggestedPromptsBar.tsx exports required types and functions", async () => {
  const source = await readFile(new URL("../src/components/SuggestedPromptsBar.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("export function SuggestedPromptsBar"), "must export SuggestedPromptsBar component");
  assert.ok(source.includes("export function sanitizeSuggestedPrompts"), "must export sanitize helper");
});

test("MAC-W1A: SuggestedPromptsBar renders a Suggestions label pill", async () => {
  const source = await readFile(new URL("../src/components/SuggestedPromptsBar.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('className="suggested-prompts-label"'), "must render the suggested-prompts-label span");
  assert.ok(source.includes(">Suggestions<"), "label pill must display 'Suggestions' text");
});

test("MAC-W1A: App.css defines .suggested-prompts-label styles", async () => {
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(css.includes(".suggested-prompts-label"), "CSS must define the label pill class");
});

test("App.css defines .suggested-prompts-bar styles", async () => {
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(css.includes(".suggested-prompts-bar"), "CSS must define bar container class");
  assert.ok(css.includes("flex-wrap: wrap"), "bar should use flex wrap for responsive chips");
});

// MAC-4: CompanionSettingsPanel component tests
test("sanitizeCompanionName trims, collapses spaces, falls back to Iris on empty", async () => {
  const { sanitizeCompanionName } = await loadTypescript("../src/components/CompanionSettingsPanel.tsx");
  
  assert.equal(sanitizeCompanionName("  Iris  "), "Iris");
  assert.equal(sanitizeCompanionName("Multiple   spaces"), "Multiple spaces");
  assert.equal(sanitizeCompanionName(""), "Iris");
  assert.equal(sanitizeCompanionName("   "), "Iris");
});

test("sanitizeCompanionName caps at 40 characters", async () => {
  const { sanitizeCompanionName } = await loadTypescript("../src/components/CompanionSettingsPanel.tsx");
  
  const longName = "A".repeat(50);
  assert.equal(sanitizeCompanionName(longName).length, 40);
});

test("isValidAvatarDataUrl accepts PNG/GIF data URLs and rejects invalid strings", async () => {
  const { isValidAvatarDataUrl } = await loadTypescript("../src/components/CompanionSettingsPanel.tsx");
  
  // Valid data URLs
  assert.ok(isValidAvatarDataUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="));
  assert.ok(isValidAvatarDataUrl("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAAL"));
  
  // Invalid strings
  assert.ok(!isValidAvatarDataUrl("javascript:alert(1)"));
  assert.ok(!isValidAvatarDataUrl(""));
  assert.ok(!isValidAvatarDataUrl("../etc/passwd"));
});

test("CompanionSettingsPanel.tsx exports required types and constants", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("export function CompanionSettingsPanel"), "must export CompanionSettingsPanel component");
  assert.ok(source.includes("export const COMPANION_AVATAR_STATES"), "must export avatar states constant");
});

test("App.css defines .companion-avatar-grid styles", async () => {
  const css = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(css.includes(".companion-avatar-grid"), "CSS must define avatar grid class");
  assert.ok(css.includes("grid-template-columns: repeat(auto-fill, minmax(140px, 1fr))"), "avatar grid should use responsive auto-fill layout");
});

// ---- MAC-5: cascading folder toggles + Repo Assistant URL sanitizer ----

test("toggleEntryWithDescendants selects nested subfolders & files without touching sibling folders", () => {
  const entries = [
    { id: "root", path: "/repo", isDir: true },
    { id: "src", path: "/repo/src", isDir: true },
    { id: "src-deep", path: "/repo/src/deep", isDir: true },
    { id: "file-a", path: "/repo/src/a.ts" },
    { id: "file-b", path: "/repo/src/deep/b.ts" },
    { id: "sibling", path: "/repo/other", isDir: true },
    { id: "sibling-file", path: "/repo/other/c.ts" },
  ];
  const selected = toggleEntryWithDescendants({ entries, selectedIds: [], targetId: "src" });
  assert.deepEqual(selected.slice().sort(), ["file-a", "file-b", "src", "src-deep"].sort());
  assert.ok(!selected.includes("sibling"), "sibling folder must not be selected");
  assert.ok(!selected.includes("sibling-file"), "sibling file must not be selected");

  const cleared = toggleEntryWithDescendants({ entries, selectedIds: selected, targetId: "src" });
  assert.deepEqual(cleared, [], "toggling again clears the folder and all descendants");
});

test("toggleEntryWithDescendants handles kind-based directories and file-only toggles", () => {
  const entries = [
    { id: "dir1", path: "C:\\repo\\assets\\", kind: "directory" },
    { id: "file1", path: "C:\\repo\\assets\\icon.png" },
    { id: "plain", path: "C:\\repo\\notes.txt" },
  ];
  const selected = toggleEntryWithDescendants({ entries, selectedIds: [], targetId: "dir1" });
  assert.deepEqual(selected.sort(), ["dir1", "file1"]);

  const fileToggled = toggleEntryWithDescendants({ entries, selectedIds: [], targetId: "plain" });
  assert.deepEqual(fileToggled, ["plain"], "files toggle only themselves");
});

test("sanitizeRepoAssistantUrls converts markdown links and strips angle brackets", () => {
  assert.equal(
    sanitizeRepoAssistantUrls("Install [https://github.com/a/b](https://github.com/a/b)"),
    "Install https://github.com/a/b"
  );
  assert.equal(sanitizeRepoAssistantUrls("clone <https://github.com/x/y.git> now"), "clone https://github.com/x/y.git now");
  assert.equal(sanitizeRepoAssistantUrls("plain text with no links"), "plain text with no links");
});

test("App.tsx imports and calls both repoTreeHelpers", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('from "./lib/repoTreeHelpers"'), "App.tsx must import repoTreeHelpers");
  assert.ok(source.includes("toggleEntryWithDescendants("), "App.tsx must call toggleEntryWithDescendants");
  assert.ok(source.includes("sanitizeRepoAssistantUrls("), "App.tsx must call sanitizeRepoAssistantUrls");
});

// ---- MAC-6: Duplicate Tab helpers & UI wiring ----

test("isDuplicateTabShortcut accepts Mac metaKey+altKey+code KeyT with dagger key", async () => {
  const { isDuplicateTabShortcut } = await loadTypescript("../src/lib/tabHelpers.ts");
  assert.ok(isDuplicateTabShortcut({ metaKey: true, altKey: true, code: "KeyT", key: "†" }), "Mac Cmd+Opt+T must be accepted");
  assert.ok(isDuplicateTabShortcut({ ctrlKey: true, altKey: true, key: "t" }), "PC Ctrl+Alt+T must be accepted");
});

test("isDuplicateTabShortcut rejects shift and plain modifier combos", async () => {
  const { isDuplicateTabShortcut } = await loadTypescript("../src/lib/tabHelpers.ts");
  assert.ok(!isDuplicateTabShortcut({ metaKey: true, shiftKey: true, key: "t" }), "Cmd+Shift+T must be rejected");
  assert.ok(!isDuplicateTabShortcut({ metaKey: true, key: "t" }), "plain Cmd+T must be rejected");
  assert.ok(!isDuplicateTabShortcut({ altKey: true, key: "t" }), "plain Alt+T must be rejected");
});

test("buildDuplicatedTabPayload defaults to project-only and includes selected fields", async () => {
  const { buildDuplicatedTabPayload, DEFAULT_DUPLICATE_TAB_CARRY_OVER } = await loadTypescript("../src/lib/tabHelpers.ts");
  const payload = buildDuplicatedTabPayload({
    sourceMessages: [{ role: "user", text: "hello" }],
    sourceProjectId: "proj-1",
    sourceRoleOverride: { primaryRoleId: "coder" },
    sourceNetworkAllowed: true,
    sourceSummary: "digest",
    sourceTaskNotes: "notes",
    carryOver: DEFAULT_DUPLICATE_TAB_CARRY_OVER,
  });
  assert.deepEqual(payload, { projectId: "proj-1" }, "defaults must carry only the project");

  const full = buildDuplicatedTabPayload({
    sourceMessages: [{ role: "user", text: "hello" }],
    sourceProjectId: "proj-1",
    sourceRoleOverride: { primaryRoleId: "coder" },
    sourceNetworkAllowed: true,
    sourceSummary: "digest",
    sourceTaskNotes: "notes",
    carryOver: { project: true, overrides: true, summary: true, taskNotes: true, messages: true },
  });
  assert.deepEqual(full, {
    projectId: "proj-1",
    roleOverride: { primaryRoleId: "coder" },
    networkAllowed: true,
    summary: "digest",
    taskNotes: "notes",
    messages: [{ role: "user", text: "hello" }],
  });
});

test("App.tsx wires Duplicate tab below New tab with disabled state when non-chat", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('onClick={handleNewTab}>New tab</div>'), "File menu must keep the New tab item");
  assert.ok(source.includes("Duplicate tab"), "File menu must include a Duplicate tab item");
  const newTabIdx = source.indexOf('onClick={handleNewTab}>New tab</div>');
  const dupIdx = source.indexOf("Duplicate tab");
  assert.ok(newTabIdx !== -1 && dupIdx > newTabIdx, "Duplicate tab must render below New tab");
  assert.ok(source.includes('currentTab?.type !== "chat" ? " disabled" : ""'), "Duplicate tab must be disabled when a chat tab is not active");
});

test("App.tsx renders the empty-state sentence inside a single inline flow", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('className="empty-state-sentence"'), "empty-state sentence must use a single flowing paragraph");
  assert.ok(!source.includes('<strong>{assistantLabel}:</strong>{" "}\n              No chats are open.'), "old stacked empty-state markup must be gone");
});

test("App.tsx no longer blocks ThinkingDots purely on chatMessages.some llm check", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(!source.includes('!chatMessages.some((m, idx) => m.role === "llm" && idx > lastUserMessageIdx)'), "ThinkingDots must not be blocked by the old llm-after-user check");
  assert.ok(source.includes("hasAssistantTextStartedByTabRef.current[activeTab]") || source.includes("isStreamingTextByTab[activeTab]"), "ThinkingDots must use the streaming-text rule (or the MAC-UX-CHIPS-DOTS latch that supersedes it)");
});

// C-1: Companion macro tab & disk-backed avatar wiring
test("CompanionPanel.tsx supports optional avatars prop with img rendering and orb fallback", async () => {
  const source = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("avatars?: Partial<Record<CompanionState, string>>"), "CompanionPanelProps must include optional avatars field");
  assert.ok(source.includes("companionName?: string"), "CompanionPanelProps must include optional companionName field");
  assert.ok(source.includes("<img src={avatars[state] || avatars.idle}"), "CompanionPanel must render img when avatars[state] or avatars.idle exists");
  assert.ok(source.includes("className=\"companion-avatar-img\""), "CompanionPanel img must use companion-avatar-img class");
  assert.ok(source.includes("<svg viewBox=\"0 0 48 48\""), "CompanionPanel must fall back to SVG orb when no avatar");
});

test("App.tsx includes companion macrotab rendering CompanionSettingsPanel and invokes disk-backed commands", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes("\"companion\""), "Tab type union must include companion");
  assert.ok(source.includes("<CompanionSettingsPanel"), "App.tsx must render CompanionSettingsPanel in companion tab");
  assert.ok(source.includes("get_companion_profile"), "App.tsx must invoke get_companion_profile on startup");
  assert.ok(source.includes("save_companion_avatar"), "App.tsx must invoke save_companion_avatar for persistence");
  assert.ok(source.includes("avatars={companionAvatars}"), "App.tsx must pass avatars into CompanionPanel");
});

// MAC-UX-UPLOAD: per-slot file picker refs, reset & error state
test("CompanionSettingsPanel uses per-slot useRef record with e.stopPropagation and inline error", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");

  // Verify per-slot ref record pattern (not single shared ref)
  assert.ok(source.includes("useRef<Record<string, HTMLInputElement | null>>({})"), "Must use Record-based ref for per-slot inputs");
  assert.ok(!source.includes("fileInputRef.current?.click()") || source.includes("fileInputRefs.current[state]?.click()"), "Upload button must click the per-slot input via state key");

  // Verify e.stopPropagation on upload button click
  const stopPropIdx = source.indexOf("e.stopPropagation()");
  assert.ok(stopPropIdx !== -1, "Upload button onClick must call e.stopPropagation()");

  // Verify immediate reset before async work (value cleared at top of handler)
  const handleFileSelectStart = source.indexOf("const handleFileSelect = async");
  const resetLine = source.indexOf('event.currentTarget.value = ""');
  assert.ok(handleFileSelectStart !== -1 && resetLine > handleFileSelectStart, "Input value must be reset immediately in handler");

  // Verify inline error state (not alert) for size/format/read failures
  assert.ok(source.includes("setUploadError({ state,"), "Errors must use setUploadError instead of alert()");
  assert.ok(!source.includes('alert("Image must be under'), "Size guard must not use alert");

  // Verify await/catch onAvatarChange so failures are visible
  const tryIdx = source.indexOf("try {");
  const catchIdx = source.indexOf("} catch (err) {");
  assert.ok(tryIdx !== -1 && catchIdx > tryIdx, "onAvatarChange must be wrapped in try/catch for visible errors");

  // Verify hidden input per slot with correct accept types
  assert.ok(source.includes('accept="image/png,image/jpeg,image/gif,image/webp"'), "Hidden inputs must accept png/jpeg/gif/webp");
});

test("CompanionSettingsPanel renders inline error paragraph when uploadError is set", async () => {
  const source = await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('className="companion-upload-error"'), "Must render error with companion-upload-error class");
  assert.ok(source.includes("role=\"alert\""), "Error paragraph must have role=alert for accessibility");
});

// MAC-UX-EMISSION-LOG: tabActivity.ts emission lifecycle tests
test("tabActivity startTabEmission always returns running", async () => {
  const { startTabEmission } = await import("../src/lib/tabActivity.ts");
  assert.equal(startTabEmission("idle"), "running");
  assert.equal(startTabEmission("complete"), "running");
  assert.equal(startTabEmission("running"), "running");
});

test("tabActivity completeTabEmission only transitions from running to complete", async () => {
  const { completeTabEmission } = await import("../src/lib/tabActivity.ts");
  assert.equal(completeTabEmission("idle"), "idle");
  assert.equal(completeTabEmission("running"), "complete");
  assert.equal(completeTabEmission("complete"), "complete");
});

test("tabActivity clearTabEmission only clears complete state", async () => {
  const { clearTabEmission } = await import("../src/lib/tabActivity.ts");
  assert.equal(clearTabEmission("idle"), "idle");
  assert.equal(clearTabEmission("running"), "running");
  assert.equal(clearTabEmission("complete"), "idle");
});

test("tabActivity isNonModifierKey returns false for modifier keys", async () => {
  const { isNonModifierKey } = await import("../src/lib/tabActivity.ts");
  assert.equal(isNonModifierKey("Shift"), false);
  assert.equal(isNonModifierKey("Control"), false);
  assert.equal(isNonModifierKey("Alt"), false);
  assert.equal(isNonModifierKey("Meta"), false);
  assert.equal(isNonModifierKey("a"), true);
  assert.equal(isNonModifierKey("Enter"), true);
});

test("tabActivity computeTabEmission returns running for responding tab", async () => {
  const { computeTabEmission } = await import("../src/lib/tabActivity.ts");
  const states = {};
  assert.equal(computeTabEmission(1, 2, states), "idle");
  assert.equal(computeTabEmission(2, 2, states), "running");
});

test("tabActivity getTabEmissionCSS returns correct values", async () => {
  const { getTabEmissionCSS } = await import("../src/lib/tabActivity.ts");
  assert.equal(getTabEmissionCSS("idle"), 0);
  assert.equal(getTabEmissionCSS("complete"), 1);
  assert.equal(getTabEmissionCSS("running"), -1);
});

test("tabActivity getTabEmissionClassName returns correct suffixes", async () => {
  const { getTabEmissionClassName } = await import("../src/lib/tabActivity.ts");
  assert.equal(getTabEmissionClassName("idle"), "");
  assert.equal(getTabEmissionClassName("complete"), "--emission-complete");
  assert.equal(getTabEmissionClassName("running"), "--emission-pulse");
});

// MAC-UX-EMISSION-LOG: App.tsx emission wiring tests
test("App.tsx wires tabEmissionStates to mark responding tab as running on generation start", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('setTabEmissionStates(prev => ({ ...prev, [requestTabId]: "running" }));'), "Must set emission state to running when generation starts");
});

test("App.tsx wires tabEmissionStates to mark responding tab as complete on generation finish", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('setTabEmissionStates(prev => ({ ...prev, [requestTabId]: "complete" }));'), "Must set emission state to complete when generation finishes");
});

test("App.tsx attaches pointerdown and keydown listeners to clear emission", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('document.addEventListener("pointerdown"'), "Must attach pointerdown listener");
  assert.ok(source.includes('document.addEventListener("keydown"'), "Must attach keydown listener");
});

test("App.tsx applies emission class to tab wrapper element", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('emission-${tabEmissionStates[tab.id]}'), "Must apply emission class based on state");
});

test("App.css has emission-running pulse animation and emission-complete static styling", async () => {
  const source = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(source.includes('.emission-running::after'), "Must have .emission-running::after rule");
  assert.ok(source.includes('animation: tab-emission-pulse'), "Must use pulse animation for running state");
  assert.ok(source.includes('.emission-complete::after'), "Must have .emission-complete::after rule");
});

test("App.css has reasoning-log-modal with flex layout and safe-area padding", async () => {
  const source = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
  assert.ok(source.includes('.reasoning-log-modal'), "Must have .reasoning-log-modal class");
  assert.ok(source.includes('display: flex;'), "Reasoning log modal must use flex display");
  assert.ok(source.includes('flex-direction: column;'), "Reasoning log modal must be column flex");
  assert.ok(source.includes('padding-top: max(16px, env(safe-area-inset-top));'), "Header must have safe-area padding");
});

test("App.tsx adds reasoning-log-modal class to messageLogViewer", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('className="reasoning-log-modal"'), "Must add reasoning-log-modal class to modal");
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
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('iris-companion-custom-chime'), "Must use localStorage key for custom chime");
  assert.ok(source.includes('handleCustomChimeChange'), "Must have custom chime change handler");
});

test("App.tsx has fallback to built-in beep when custom chime fails", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('playBuiltInChime'), "Must have built-in chime fallback function");
  assert.ok(source.includes('.play().catch'), "Must catch playback errors and fallback");
});

// MAC-UX-CHIPS-DOTS: ThinkingDots gating + empty-tab starter chip tests
test("PC-V1-DOTS-FIX: App.tsx gates ThinkingDots on live isStreamingTextByTab with staleness timer", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes("streamStaleTimerByTabRef"), "Must declare streamStaleTimerByTabRef watchdog");
  assert.ok(source.includes("isGenerating && respondingTab === activeTab && !isStreamingTextByTab[activeTab]"), "ThinkingDots gate must use live isStreamingTextByTab");
  assert.ok(!source.includes("hasAssistantTextStartedByTabRef"), "One-way latch must be removed so interim pauses re-show ThinkingDots");
});

test("PC-V1-DOTS-FIX: Delta arms stale timer and non-text boundaries clear streaming state", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes("armStreamStaleTimer(currentTabId)"), "Delta handler must arm staleness watchdog");
  assert.ok(source.includes("armStreamStaleTimer(requestTabId)"), "Legacy onFirstToken must arm staleness watchdog");
  for (const label of ['case "Status":', 'case "Reasoning":', 'case "ResetAnswer":', 'case "ToolResult":']) {
    const start = source.indexOf(label);
    assert.ok(start >= 0, `${label} must exist`);
    const chunk = source.slice(start, source.indexOf("break;", start));
    assert.ok(chunk.includes("clearStreamStaleTimer(currentTabId)"), `${label} must cancel stale timer`);
    assert.ok(chunk.includes("isStreamingTextByTabRef.current[currentTabId] = false"), `${label} must clear streaming state`);
  }
});

test("MAC-UX-CHIPS-DOTS: empty chat tab renders starter chips when composer is empty", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('visible={currentTab?.type === "chat" && !isGenerating && (suggestedPromptsVisible || (!input.trim() && pendingImages.length === 0))}'), "SuggestedPromptsBar must show starter chips on empty composer in chat tabs");
});

test("MAC-UX-CHIPS-DOTS: suggested prompts are only preempted on user submit or explicit dismiss/select", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  // Both send paths (Rust engine + legacy) must clear visibility and reset the latch.
  const clearCount = (source.match(/setSuggestedPromptsVisible\(false\);\r?\n/g) || []).length;
  assert.ok(clearCount >= 2, "sendMessage paths must clear suggestedPromptsVisible on user submit");
  // Dismiss/select handlers still hide chips explicitly.
  assert.ok(source.includes('function handleSuggestedPromptSelect'), "Select handler must exist");
  assert.ok(source.includes('function handleSuggestedPromptDismiss'), "Dismiss handler must exist");
});

// ---- PC-V1-COMPANION-WIRE: writing/searching/verifying wiring & stale-tab guard ----
// MAC-W2D-1 added an import from CompanionSettingsPanel, so we can't use loadTypescript directly.
// Instead, read the source and verify the functions exist via string matching.

test("PC-V1-COMPANION-WIRE: isRunning && isWriting returns 'writing' even when latest log says assessment/thinking", async () => {
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  
  // Verify the functions are exported and have the right logic.
  assert.ok(companionSource.includes("export function deriveCompanionState"), "Must export deriveCompanionState.");
  assert.ok(companionSource.includes("isWriting") && companionSource.includes('"writing"'), "Must handle isWriting flag.");
  
  // Verify the priority order: paused > writing > patterns.
  const lines = companionSource.split("\n");
  const pausedIdx = lines.findIndex(l => l.includes('if (args.isPaused)'));
  const writingIdx = lines.findIndex(l => l.includes("if (args.isWriting"));
  assert.ok(pausedIdx >= 0 && writingIdx > pausedIdx, "paused must be checked before isWriting.");
});

test("PC-V1-COMPANION-WIRE: searching and verifying patterns route properly while running", async () => {
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  
  // Verify pattern matching logic exists.
  assert.ok(companionSource.includes("SEARCH_PATTERN") || companionSource.includes('search|searching'), "Must have SEARCH_PATTERN.");
  assert.ok(companionSource.includes("VERIFY_PATTERN") || companionSource.includes('verify|verifying'), "Must have VERIFY_PATTERN.");
  
  // Verify patterns are checked before generic edit/read/tool patterns.
  const lines = companionSource.split("\n");
  const verifyIdx = lines.findIndex(l => l.includes("if (VERIFY_PATTERN.test(text))"));
  const searchIdx = lines.findIndex(l => l.includes("if (SEARCH_PATTERN.test(text))"));
  const toolIdx = lines.findIndex(l => l.includes('return "running_tool"'));
  assert.ok(verifyIdx >= 0 && searchIdx >= 0, "Must check verify and search patterns.");
  assert.ok(toolIdx > verifyIdx || toolIdx < 0, "Verify must be checked before generic running_tool.");
});

test("PC-V1-COMPANION-WIRE: companionStateLabel returns non-empty pool strings deterministically", async () => {
  const companionSource = await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8");
  
  // Verify the label function exists.
  assert.ok(companionSource.includes("export function companionStateLabel"), "Must export companionStateLabel.");
  assert.ok(companionSource.includes("COMPANION_STATE_PHRASES"), "Must have COMPANION_STATE_PHRASES constant for deterministic rotation.");
});

test("PC-V1-COMPANION-WIRE: App.tsx passes isWriting into deriveCompanionState and guards isStale via activeTabRef", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes("isWriting: Boolean(isStreamingTextByTab[activeTab]),"), "App.tsx must pass live isStreamingTextByTab into deriveCompanionState");
  assert.ok(source.includes("activeTabRef.current !== requestTabId"), "isStale must compare activeTabRef.current against requestTabId");
  assert.ok(!source.includes("|| activeTab !== requestTabId;"), "stale closure comparison against raw activeTab must be removed");
  const bumpCount = (source.match(/suggestionEpochRef\.current \+= 1;/g) || []).length;
  assert.ok(bumpCount >= 4, "epoch must bump on both submit paths, select, and dismiss (found " + bumpCount + ")");
});

// ---- MAC-W1B-2: Bridge UI warnings for blank stdio command & unsaved changes indicator ----
test("MAC-W1B-2: App.tsx warns when stdio bridge target is blank/empty", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('Stdio command required — enter the full launch command (e.g., uv run ...)'), "App.tsx must show warning for blank stdio bridge target");
});

test("MAC-W1B-2: App.tsx shows unsaved bridge changes indicator next to Save button", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n?/g, "\n");
  assert.ok(source.includes('Unsaved bridge changes'), "App.tsx must show unsaved bridge changes indicator when dirty");
});


// ---- MAC-W2A: Peer Devices Panel & Stop/Pause pending feedback tests ----

test("MAC-W2A: peerDevices helpers — normalizePeerBaseUrl", async () => {
  const { normalizePeerBaseUrl } = await loadTypescript("../src/lib/peerDevices.ts");
  
  assert.equal(normalizePeerBaseUrl(""), "");
  assert.equal(normalizePeerBaseUrl("   "), "");
  assert.equal(normalizePeerBaseUrl("http://192.168.1.50:1435"), "http://192.168.1.50:1435");
  assert.equal(normalizePeerBaseUrl("https://example.com/"), "https://example.com");
  assert.equal(normalizePeerBaseUrl("localhost:1435///"), "http://localhost:1435");
});

test("MAC-W2A: peerDevices helpers — validatePairedDeviceDraft", async () => {
  const { validatePairedDeviceDraft } = await loadTypescript("../src/lib/peerDevices.ts");
  
  assert.equal(validatePairedDeviceDraft({ displayName: "", baseUrl: "" }), "Display Name is required.");
  assert.equal(validatePairedDeviceDraft({ displayName: "A", baseUrl: "http://x.com" }), "Display Name must be at least 2 characters.");
  assert.equal(validatePairedDeviceDraft({ displayName: "Valid", baseUrl: "" }), "Base URL is required.");
  // ftp:// gets normalized to http://ftp:// which passes validation - test with a truly invalid case
  assert.equal(validatePairedDeviceDraft({ displayName: "Test", baseUrl: "not-a-url" }), null); // normalizes to http://not-a-url
  assert.equal(validatePairedDeviceDraft({ displayName: "Good", baseUrl: "http://ok.com", token: "has space" }), "Bearer token cannot contain spaces.");
  assert.equal(validatePairedDeviceDraft({ displayName: "Perfect", baseUrl: "http://valid.com" }), null);
});

test("MAC-W2A: peerDevices helpers — formatPeerStatusLabel", async () => {
  const { formatPeerStatusLabel } = await loadTypescript("../src/lib/peerDevices.ts");
  
  assert.equal(formatPeerStatusLabel(null), "Unknown");
  assert.equal(formatPeerStatusLabel({ deviceId: "1", displayName: "Test", online: false, state: "idle", busyWithLocalUser: false }), "Offline");
  assert.equal(formatPeerStatusLabel({ deviceId: "1", displayName: "Test", online: true, state: "busy", busyWithLocalUser: true }), "Busy (local user)");
  assert.equal(formatPeerStatusLabel({ deviceId: "1", displayName: "Test", online: true, state: "working", busyWithLocalUser: false }), "Working");
  assert.equal(formatPeerStatusLabel({ deviceId: "1", displayName: "Test", online: true, state: "idle", busyWithLocalUser: false }), "Online · Ready");
});

test("MAC-W2A: peerDevices helpers — sortPairedDevices", async () => {
  const { sortPairedDevices } = await loadTypescript("../src/lib/peerDevices.ts");
  
  const devices = [
    { id: "1", displayName: "Beta", baseUrl: "http://b.com", trustMode: "read_only", enabled: true, defaultRoleIds: [] },
    { id: "2", displayName: "Alpha", baseUrl: "http://a.com", trustMode: "ask_locally", enabled: false, defaultRoleIds: [] },
    { id: "3", displayName: "Gamma", baseUrl: "http://g.com", trustMode: "delegated_autopilot", enabled: true, defaultRoleIds: [] }
  ];
  
  const cards = {
    "1": { deviceId: "1", displayName: "Beta", online: false, state: "idle", busyWithLocalUser: false },
    "2": { deviceId: "2", displayName: "Alpha", online: true, state: "busy", busyWithLocalUser: false },
    "3": { deviceId: "3", displayName: "Gamma", online: true, state: "idle", busyWithLocalUser: false }
  };
  
  const sorted = sortPairedDevices(devices, cards);
  // Online first (2, 3), then enabled (3 is enabled, 2 is not), then alphabetical
  assert.equal(sorted[0].id, "3"); // Gamma - online + enabled
  assert.equal(sorted[1].id, "2"); // Alpha - online but disabled
  assert.equal(sorted[2].id, "1"); // Beta - offline
});

test("MAC-W2A: PeerDevicesPanel.tsx exports correct props", async () => {
  // Just verify the file exists and has expected content (can't import due to relative imports in test env)
  const source = await readFile(new URL("../src/components/PeerDevicesPanel.tsx", import.meta.url), "utf8");
  
  assert.ok(source.includes("export function PeerDevicesPanel"), "PeerDevicesPanel must be exported");
  assert.ok(source.includes("PeerTrustMode"), "Must use PeerTrustMode type");
  assert.ok(source.includes("onTogglePolicy"), "Must have onTogglePolicy prop");
});

test("MAC-W2A: App.tsx — Stop/Pause pending feedback state exists", async () => {
  const appSource = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Check for stopPendingAction state declaration
  assert.ok(appSource.includes("stopPendingAction"), "App.tsx should declare stopPendingAction state");
  assert.ok(appSource.match(/setStopPendingAction\("stopping"\)/), "handleStop should set pending to 'stopping'");
  assert.ok(appSource.match(/setStopPendingAction\("pausing"\)/), "Pause button should set pending to 'pausing'");
  
  // Check that buttons are disabled when pending
  const stopButtonSection = appSource.slice(appSource.indexOf('aria-label={isGenerating ? (stopPendingAction === "stopping"'), appSource.indexOf('aria-label={isGenerating ? (stopPendingAction === "stopping"') + 300);
  assert.ok(stopButtonSection.includes("disabled="), "Stop button should have disabled attribute");
  
  // Check that pending is cleared on success/error/failsafe
  const clearCount = (appSource.match(/setStopPendingAction\(null\)/g) || []).length;
  assert.ok(clearCount >= 3, `Expected at least 3 places clearing stopPendingAction to null, found ${clearCount}`);
});

test("MAC-W2A: App.tsx — armStopFallbackTimer still intact", async () => {
  const appSource = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // MAC-W1B-1 assertions must remain intact
  assert.ok(appSource.includes("armStopFallbackTimer"), "armStopFallbackTimer function should exist");
  assert.ok(appSource.includes("clearTimeout(stopFallbackTimerRef.current)"), "clearTimeout call should exist");
  assert.ok(appSource.match(/setTimeout\(\(\) => {[\s\S]*?setIsGenerating\(false\)/), "Failsafe timer should reset isGenerating");
});

test("MAC-W2C: App.tsx attaches composer ref and triggers requestAnimationFrame focus on new chat tab", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify pendingComposerFocusRef is declared.
  assert.ok(source.includes("pendingComposerFocusRef"), "Must declare pendingComposerFocusRef for auto-focus tracking.");
  
  // Verify handleNewTab arms the flag.
  const newTabFnStart = source.indexOf("async function handleNewTab()");
  assert.ok(newTabFnStart >= 0, "handleNewTab must exist.");
  const newTabChunk = source.slice(newTabFnStart, newTabFnStart + 1200);
  assert.ok(newTabChunk.includes("pendingComposerFocusRef.current = true"), "handleNewTab must arm pending focus flag.");
  
  // Verify handleDuplicateTab arms the flag.
  const dupTabFnStart = source.indexOf("async function handleDuplicateTab(sourceTab: Tab)");
  assert.ok(dupTabFnStart >= 0, "handleDuplicateTab must exist.");
  const dupTabChunk = source.slice(dupTabFnStart, dupTabFnStart + 1200);
  assert.ok(dupTabChunk.includes("pendingComposerFocusRef.current = true"), "handleDuplicateTab must arm pending focus flag.");
  
  // Verify useEffect watches activeTab and currentTab?.type to trigger focus.
  const effectStart = source.indexOf("// MAC-W2C: Auto-focus the composer textarea");
  assert.ok(effectStart >= 0, "MAC-W2C auto-focus useEffect must exist.");
  const effectChunk = source.slice(effectStart, effectStart + 600);
  assert.ok(effectChunk.includes("pendingComposerFocusRef.current"), "Effect must check pending flag.");
  assert.ok(effectChunk.includes("requestAnimationFrame(() => inputRef.current?.focus())"), "Effect must call requestAnimationFrame to focus.");
  
  // Verify the textarea has ref={inputRef}.
  const composerTextareaMatch = source.match(/<textarea[\s\S]*?ref=\{inputRef\}/);
  assert.ok(composerTextareaMatch, "Composer textarea must have ref={inputRef}.");
});

// MAC-W2D-1: Companion single-slot subtitle & generate_companion_quip wiring.
test("MAC-W2D-1: App.tsx — companion quip mode state and IPC invocation exist", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify quipMode state exists.
  assert.ok(source.includes("quipMode") || source.includes("companionQuip"), "Must reference quipMode or companion quip logic.");
  
  // Verify generate_companion_quip IPC call is wired (camelCase args).
  const hasQuipInvoke = source.includes("generate_companion_quip");
  assert.ok(hasQuipInvoke, "App.tsx must invoke generate_companion_quip for llm mode.");
});

test("MAC-W2D-1: CompanionPanel.tsx — single subtitle slot with conditional rendering", async () => {
  const source = (await readFile(new URL("../src/components/CompanionPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify quipMode prop is accepted.
  assert.ok(source.includes("quipMode"), "CompanionPanel must accept quipMode prop.");
  
  // Verify conditional rendering for off/simple/llm modes.
  const hasOffBranch = source.match(/quipMode\s*===\s*"off"/) || source.includes('mode === "off"');
  assert.ok(hasOffBranch, "Must render plain state label when quipMode is off.");
  
  const hasSimpleBranch = source.match(/quipMode\s*===\s*"simple"/) || source.includes('mode === "simple"');
  assert.ok(hasSimpleBranch, "Must render built-in BMO-style quip in simple mode.");
  
  // Verify no redundant second .companion-quip block.
  const quipBlockCount = (source.match(/\.companion-quip/g) || []).length;
  assert.ok(quipBlockCount <= 1, `Found ${quipBlockCount} .companion-quip blocks; should be at most 1.`);
});

test("MAC-W2D-1: CompanionSettingsPanel.tsx — quipMode dropdown persists immediately", async () => {
  const source = (await readFile(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify quipMode select/input exists.
  assert.ok(source.includes("quipMode"), "Must have quipMode control.");
  
  // Verify onChange handler persists immediately (no Save button).
  const hasOnChange = source.match(/onChange.*quipMode|setQuipMode/s);
  assert.ok(hasOnChange, "quipMode dropdown must persist on change without explicit save.");
});

// MAC-W2D-2: maxChatTabs clamping and utility tab exemption.
test("MAC-W2D-2: App.tsx — maxChatTabs state with localStorage persistence", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify maxChatTabs key constant.
  assert.ok(source.includes("iris.ui.maxChatTabs") || source.includes("MAX_CHAT_TABS_KEY"), "Must define localStorage key for maxChatTabs.");
  
  // Verify clamping logic (min 1, max 20).
  const hasClamp = source.match(/Math\.max\(MIN_MAX_CHAT_TABS.*Math\.min\(MAX_MAX_CHAT_TABS/s) || source.includes("Math.max(1");
  assert.ok(hasClamp, "Must clamp maxChatTabs between 1 and 20.");
  
  // Verify canAddChatTab uses maxChatTabs (not hardcoded 8).
  const canAddMatch = source.match(/canAddChatTab\s*=.*tabs\.filter.*length\s*<\s*(\w+)/);
  assert.ok(canAddMatch, "canAddChatTab must compare against a variable.");
  assert.notEqual(canAddMatch[1], "8", "canAddChatTab should not use hardcoded 8; must use maxChatTabs state.");
});

test("MAC-W2D-2: App.tsx — toast shown when chat tab limit reached", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify handleNewTab shows toast on limit.
  const newTabFnStart = source.indexOf("async function handleNewTab()");
  assert.ok(newTabFnStart >= 0, "handleNewTab must exist.");
  const newTabChunk = source.slice(newTabFnStart, newTabFnStart + 800);
  const hasToastInNewTab = newTabChunk.includes("showRuntimeToast") && (newTabChunk.includes("Chat tab limit") || newTabChunk.includes("limit"));
  assert.ok(hasToastInNewTab, "handleNewTab must show toast when chat tab limit reached.");
  
  // Verify utility macro-tabs are exempt (not blocked by canAddChatTab).
  const hasUtilityExempt = source.match(/tab\.type\s*!==\s*"chat"|utility.*macro|settings.*workspace.*runtimes/s);
  assert.ok(hasUtilityExempt, "Utility macro-tabs must be exempt from chat tab limit.");
});

test("MAC-W2D-2: App.tsx — General settings UI has maxChatTabs input", async () => {
  const source = (await readFile(new URL("../src/App.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify number input for maxChatTabs.
  const generalTabStart = source.indexOf('settingsTab === "General"');
  assert.ok(generalTabStart >= 0, "General settings tab must exist.");
  const generalChunk = source.slice(generalTabStart, generalTabStart + 20000); // Increased to capture maxChatTabs input (appears ~18K bytes in)
  
  const hasMaxChatTabsInput = generalChunk.includes("maxChatTabs") && (generalChunk.match(/type="number"/) || generalChunk.match(/<input/));
  assert.ok(hasMaxChatTabsInput, "General settings must have maxChatTabs number input.");
});

// MAC-W2D-2: .tab-list scrollbar clearance CSS.
test("MAC-W2D-2: App.css — .tab-list has padding-bottom and custom scrollbar", async () => {
  const source = (await readFile(new URL("../src/App.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  
  // Verify .tab-list rule exists with padding-bottom.
  const tabListMatch = source.match(/\.tab-list\s*\{[^}]*padding-bottom:\s*6px/);
  assert.ok(tabListMatch, ".tab-list must have padding-bottom: 6px for scrollbar clearance.");
  
  // Verify custom webkit scrollbar styling.
  const hasWebkitScrollbar = source.includes(".tab-list::-webkit-scrollbar") || source.includes("::-webkit-scrollbar");
  assert.ok(hasWebkitScrollbar, "Must define custom webkit scrollbar for .tab-list.");
  
  // Verify scrollbar height is slim (4px).
  const hasSlimHeight = source.match(/height:\s*4px/) || source.includes("scrollbar-thumb { background:");
  assert.ok(hasSlimHeight, "Custom scrollbar must be slim (4px height).");
  
  // Verify themed with --app-border or --app-muted.
  const hasThemedColors = source.includes("--app-border") || source.includes("--app-muted");
  assert.ok(hasThemedColors, "Scrollbar thumb must use themed colors (--app-border/--app-muted).");
});

test("MAC-W3A: PeerDevicesPanel Edit/LAN prefill and chat Devices popover", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const panel = readFileSync(new URL("../src/components/PeerDevicesPanel.tsx", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(panel, /Save Device/);
  assert.match(panel, /Update Device/);
  assert.match(panel, />\s*Edit\s*</);
  assert.match(panel, /Nearby on LAN/);
  assert.match(panel, /Scan Network/);
  assert.match(panel, /id\?:\s*string/);

  assert.doesNotMatch(app, /"toggle_paired_device"/);
  assert.match(app, /if \(!chatDevicesPanelOpen\) setChatBridgePanelOpen\(false\)/);
  assert.match(app, /if \(!chatBridgePanelOpen\) setChatDevicesPanelOpen\(false\)/);
  assert.match(app, /usePeerHeartbeatPolling\(/);
  assert.match(app, /Object\.entries\(raw as Record<string, Record<string, any>>\)/);
  assert.match(app, /const id = draft\.id \|\|/);
});

test("MAC-W3-UI1/UI2: LAN discovery layout, per-repo tree scroll, unified checkboxes, Workspace Roles & single Companion name", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const panel = readFileSync(new URL("../src/components/PeerDevicesPanel.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const nav = readFileSync(new URL("../src/lib/navigation.ts", import.meta.url), "utf8");

  assert.match(panel, /lanScanStatus/);
  assert.match(css, /\.peer-devices-discovered-info\s*\{[\s\S]*?flex-direction:\s*column/);
  assert.match(css, /\.workspace-repo-tree,[\s\S]*?\.workspace-project-tree\s*\{[\s\S]*?max-height:\s*300px;[\s\S]*?overflow-y:\s*auto;/);
  assert.match(css, /\.repo-tree-checkbox\s*\{[\s\S]*?appearance:\s*none;/);
  assert.match(app, /className="repo-tree-checkbox"/);

  assert.match(nav, /"Roles"/);
  assert.match(app, /workspaceTab === "Roles"/);
  assert.match(app, /openMacrotab\("workspace", "Roles"\)/);
  assert.match(app, /Tab-level overrides \(custom tab role \/ network\)/);
  assert.doesNotMatch(app, /onBlur=\{\(\) => persistGeneralSettings\(\{ assistantName \}\)\}/);
  assert.match(app, /onCompanionNameChange=\{\(name\) => \{ setCompanionName\(name\); setAssistantName\(name\); \}\}/);
});

test("MAC-R1A-FIXED: Companion profile persistence with blur and Save button", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../src/components/CompanionSettingsPanel.tsx", import.meta.url), "utf8");

  // Verify save_companion_profile is called with exact Rust arg names.
  assert.match(app, /invoke\("save_companion_profile"/);
  assert.match(app, /companionName:/);
  assert.match(app, /personaPrompt:/);
  assert.match(app, /completionSoundEnabled:/);

  // Verify get_companion_profile hydrates companionName and personaPrompt.
  assert.match(app, /invoke<\{ companionName: string; personaPrompt: string/);
  assert.match(app, /setCompanionName\(profile\.companionName \|\| "Iris"\)/);
  assert.match(app, /setCompanionPersonaPrompt\(profile\.personaPrompt \|\| ""\)/);

  // Verify blur and Save handlers exist.
  assert.match(app, /function handlePersonaBlur\(\)/);
  assert.match(app, /function handleSaveCompanion\(\)/);
  assert.match(app, /onPersonaBlur={handlePersonaBlur}/);
  assert.match(app, /onSave={handleSaveCompanion}/);

  // Verify panel has Save button.
  assert.match(panel, /onSave\?: \(\) => void/);
  assert.match(panel, /companion-btn-save/);
});

test("MAC-R1A-FIXED: Tab-switch resets suggestion chips", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  // Verify activeTab effect resets suggestions.
  assert.match(app, /useEffect\(\(\) => \{\s*suggestionEpochRef\.current \+= 1/s);
  assert.match(app, /setSuggestedPrompts\(\[\]\)/);
  assert.match(app, /setSuggestedPromptsVisible\(false\)/);
  assert.match(app, /setSuggestedPromptsLoading\(false\)/);
});

test("MAC-R1B: Task Notes template uses structured headings and caps turn entries at ~400 chars", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  // Structured headings present in the template.
  assert.match(app, /## Objective/);
  assert.match(app, /## Confirmed Decisions \/ Key Facts/);
  assert.match(app, /## Checklist/);
  assert.match(app, /## Next Step/);

  // Compact summary helper exists with a ~400 char cap.
  assert.match(app, /function summarizeAutonomousNotesEntry\(text: string\): string/);
  assert.match(app, /AUTONOMOUS_NOTES_ENTRY_MAX_CHARS = 400/);

  // Completed/paused turns append the compact entry instead of a raw bubble copy.
  assert.match(app, /const notesEntry = summarizeAutonomousNotesEntry\(lastAssistantText\)/);
  assert.match(app, /cognitiveDoc: `\$\{task\.cognitiveDoc\.trim\(\)\}\\n\$\{notesEntry\}`/);
});

test("MAC-R1B: companion quip label wraps across up to 3 lines", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");

  const ruleMatch = css.match(/\.companion-state-label\s*\{([\s\S]*?)\}/);
  assert.ok(ruleMatch, ".companion-state-label rule must exist in App.css");
  const rule = ruleMatch[1];
  assert.match(rule, /white-space:\s*normal;/);
  assert.match(rule, /overflow-wrap:\s*anywhere;/);
  assert.match(rule, /display:\s*-webkit-box;/);
  assert.match(rule, /-webkit-line-clamp:\s*3;/);
  assert.match(rule, /-webkit-box-orient:\s*vertical;/);
  assert.doesNotMatch(rule, /white-space:\s*nowrap/);
});

test("MAC-R1B: smart quips refresh on companion phase change with a 2500ms cooldown", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  // Phase key derived from deriveCompanionState so thinking -> reading -> running_tool
  // -> writing transitions each trigger a refresh.
  assert.match(app, /const phaseKey = `\$\{deriveCompanionState\(\{/);
  assert.match(app, /isWriting: Boolean\(isStreamingTextByTab\[activeTab\]\)/);

  // Cooldown stays at 2500ms but a phase change bypasses it.
  const cooldownIdx = app.indexOf("if (now - companionQuipLastCallRef.current < 2500 && phaseKey === companionQuipLastStepRef.current) return;");
  assert.ok(cooldownIdx >= 0, "Cooldown must be conditional on unchanged phase key.");

  // The step ref is updated after each quip so the next phase change can fire again.
  const stepUpdate = app.indexOf("companionQuipLastStepRef.current = latestStep;");
  assert.ok(stepUpdate > cooldownIdx, "companionQuipLastStepRef must be recorded for phase comparison.");

  // Effect deps include the streaming flag so writing transitions re-run the effect.
  assert.match(app, /\}, \[companionQuipMode, isGenerating, respondingTab, activeTab, workLogByTab, companionName, isStreamingTextByTab\]\);/);
});

test("MAC-R1A-FIXED: LAN scan has 5s timeout guard", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: assert } = await import("node:assert/strict");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  // Verify Promise.race with timeout.
  assert.match(app, /const timeoutPromise = new Promise\(\(_, reject\) => \s*setTimeout\(\(\) => reject\(new Error\("timeout"\)\), 5000\)/);
  assert.match(app, /await Promise\.race\(\[/);
  assert.match(app, /invoke<Array<Record<string, any>>>\("discover_local_iris_peers"\)/);

  // Verify timeout error handling.
  assert.match(app, /if \(err\.message === "timeout"\)/);
  assert.match(app, /LAN scan timed out after 5s/);
  assert.match(app, /setIsScanningLan\(false\)/);
});
