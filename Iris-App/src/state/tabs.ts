export type Message = {
  role: "user" | "llm";
  text: string;
  time?: number;
  thinkingLog?: unknown;
  images?: string[];
};

export function reorderTabs<T extends { id: number }>(tabs: T[], sourceId: number, targetId: number): T[] {
  const sourceIndex = tabs.findIndex((tab) => tab.id === sourceId);
  const targetIndex = tabs.findIndex((tab) => tab.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return tabs;
  const reordered = [...tabs];
  const [moved] = reordered.splice(sourceIndex, 1);
  reordered.splice(targetIndex, 0, moved);
  return reordered;
}

export function updateMessagesAppendUser(prev: Message[], text: string, images?: string[]): Message[] {
  return [...prev, { role: "user", text, time: Math.floor(Date.now() / 1000), ...(images && images.length ? { images } : {}) } as any];
}

export function insertLLMBubble(prev: Message[], first: string): Message[] {
  return [...prev, { role: "llm", text: first, time: Math.floor(Date.now() / 1000) }];
}

export function patchLastLLMBubble(prev: Message[], delta: string): Message[] {
  if (!delta) return prev;
  const copy = [...prev];
  for (let i = copy.length - 1; i >= 0; --i) {
    if (copy[i].role === "user") break;
    if (copy[i].role === "llm") {
      copy[i] = { ...copy[i], text: copy[i].text + delta };
      return copy;
    }
  }
  return [...copy, { role: "llm", text: delta, time: Math.floor(Date.now() / 1000) }];
}

// Artifact extractor (string → artifacts[])
export function extractArtifacts(text: string): Array<{ lang: string; filename?: string; content: string }> {
  const out: Array<{ lang: string; filename?: string; content: string }> = [];
  const re = /```(\w*)\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const lang = (m[1] || "").trim();
    const content = (m[2] || "").trim();
    if (content) out.push({ lang, content });
  }
  return out;
}

export function clearProvisionalReply(prev: Message[]): Message[] {
  let end = prev.length;
  while (end > 0 && prev[end - 1].role === "llm") end--;
  return prev.slice(0, end);
}

// Sprint 4C-3: Unbreakable Stop/cancel path. When cancel_agent_turn returns false
// (Rust has NO active run for that tab — it already finished, crashed, or desynced)
// or throws, the frontend must force-reset all generation state so clicking Stop
// ALWAYS unblocks the UI instead of leaving "Working" / "Busy in another tab" stuck.
export function forceResetGenerationState(): {
  isGenerating: boolean;
  respondingTab: null;
  irisStatus: string;
  thinkingStep: string;
  activeRustRequest: null;
} {
  return {
    isGenerating: false,
    respondingTab: null,
    irisStatus: "idle",
    thinkingStep: "",
    activeRustRequest: null,
  };
}