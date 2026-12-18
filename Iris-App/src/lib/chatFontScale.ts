/**
 * Normalize a chat font scale value to a unitless CSS multiplier.
 *
 * Accepts:
 * - numbers: 100 (percent), 1.2 (multiplier), 14 (percent), 0 (invalid)
 * - strings: "110%", "1.15", "100"
 * - undefined/null: default to 1.0
 *
 * Returns a number clamped to [0.75, 1.75].
 * If raw > 10, treat it as a percentage (raw / 100).
 */
export function normalizeChatFontScale(raw: unknown): number {
  let value: number;

  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.endsWith("%")) {
      value = parseFloat(trimmed.slice(0, -1));
    } else {
      value = parseFloat(trimmed);
    }
  } else {
    value = 1.0;
  }

  if (!Number.isFinite(value) || value <= 0) {
    value = 1.0;
  } else if (value >= 50 && value <= 200) {
    // Treat as percentage: 100 -> 1.0, 125 -> 1.25, etc.
    value = value / 100;
  } else if (value > 10) {
    // Out of reasonable percentage range, default to 1.0
    value = 1.0;
  }

  // Clamp to [0.75, 1.75]
  return Math.min(1.75, Math.max(0.75, value));
}