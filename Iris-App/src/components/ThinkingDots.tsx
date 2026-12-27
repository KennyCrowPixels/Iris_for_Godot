// Step 4.2c-2: Theme-aware 5-dot thinking indicator.
// Pure-CSS staggered vertical wave; colors derive from theme variables so the
// indicator blends across dark, light and custom themes without hardcoded neon.

type ThinkingDotsProps = {
  /** Optional extra class name for layout tweaks at the call site. */
  className?: string;
};

export function ThinkingDots({ className }: ThinkingDotsProps) {
  return (
    <span
      className={`thinking-dots${className ? ` ${className}` : ""}`}
      role="status"
      aria-label="Iris is thinking"
    >
      <span className="thinking-dot" />
      <span className="thinking-dot" />
      <span className="thinking-dot" />
      <span className="thinking-dot" />
      <span className="thinking-dot" />
    </span>
  );
}

export default ThinkingDots;