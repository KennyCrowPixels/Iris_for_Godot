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
const { mergeProjectDescriptionDrafts, mergeProjectManipulationRootDrafts, computeProjectDescriptionDirty, applyProjectDraftsToStore } = await loadTypescript("../src/lib/projectDrafts.ts");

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

test("settings tab bar includes the new Permissions, Memory, and Identity tabs", async () => {
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(appSource.includes('"General", "Permissions", "Memory", "Identity", "Projects", "Repos", "Bridges", "LLMs", "Network", "Server"'), "subtab bar must list all 10 tabs");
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