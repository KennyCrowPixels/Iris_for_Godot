import { useState } from "react";

export type SuggestedPromptItem = { id: string; label: string; prompt: string; kind?: "setup" | "next_step" | "verify" };
export type SuggestedPromptsBarProps = { visible: boolean; loading: boolean; items: SuggestedPromptItem[]; onSelect: (prompt: string) => void; onDismiss: () => void };

export function sanitizeSuggestedPrompts(items: SuggestedPromptItem[], maxItems = 3): SuggestedPromptItem[] {
  const trimmed = items.map(item => ({ ...item, label: item.label.trim(), prompt: item.prompt.trim() })).filter(item => item.label && item.prompt);
  const seen = new Set<string>();
  return trimmed.filter(item => {
    const key = item.prompt.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, maxItems);
}

export function SuggestedPromptsBar({ visible, loading, items, onSelect, onDismiss }: SuggestedPromptsBarProps) {
  const cleanItems = sanitizeSuggestedPrompts(items);
  if (!visible || (!loading && cleanItems.length === 0)) return null;

  return (
    <div className="suggested-prompts-bar" role="region" aria-label="Suggested prompts">
      <span className="suggested-prompts-label">Suggestions</span>
      {cleanItems.map(item => (
        <button key={item.id} onClick={() => onSelect(item.prompt)}>{item.label}</button>
      ))}
      {loading && cleanItems.length < 3 && <div className="suggested-prompt-placeholder"></div>}
      <button className="dismiss-btn" onClick={onDismiss}>×</button>
    </div>
  );
}