import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * ErrorBoundary — class-based error boundary that catches render/lifecycle
 * errors in its subtree and shows a compact fallback card instead of
 * blank-screening the whole app.
 *
 * Usage:
 *   <ErrorBoundary><App /></ErrorBoundary>                       // full-app guard
 *   <ErrorBoundary label="Settings · LLMs" onReset={fn}>…</ErrorBoundary>
 *                                                                 // scoped guard + retry
 */

type Props = {
  children: ReactNode;
  /** Human-readable section name shown in the fallback card. */
  label?: string;
  /** Optional callback fired when the user clicks Retry (before resetting). */
  onReset?: () => void;
};

type State = {
  error: Error | null;
};

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep the diagnostic in the console; never rethrow.
    console.error(`[Iris] ${this.props.label ?? "app"} crashed during render`, error, info.componentStack);
  }

  private handleRetry = () => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const label = this.props.label ?? "Iris";
    return (
      <div
        className="llm-settings-card"
        role="alert"
        style={{ margin: 12, padding: 14, borderColor: "rgba(255,120,120,0.45)" }}
      >
        <div style={{ fontWeight: 700, marginBottom: 6, color: "#ff9999" }}>
          {label} hit an unexpected error
        </div>
        <div style={{ fontSize: 12, opacity: 0.85, marginBottom: 10, wordBreak: "break-word" }}>
          {error.message || String(error)}
        </div>
        <button className="setup-btn primary" onClick={this.handleRetry}>
          Retry
        </button>
      </div>
    );
  }
}

export default ErrorBoundary;