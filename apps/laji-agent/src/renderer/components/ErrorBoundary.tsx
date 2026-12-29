import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** When this changes, clear the caught error and retry rendering children. */
  resetKey?: string;
  /** Session-scoped inline banner (default) vs legacy full-viewport fallback. */
  variant?: "inline" | "fatal";
  /**
   * User asked to retry rendering. Clearing the error only re-draws the projection the
   * renderer already has — hosts should use this hook to re-establish whatever that
   * projection depends on (streams, snapshots) before the children mount again.
   */
  onRetry?: () => void;
}

interface State {
  error: Error | null;
  /** After dismiss, keep children unmounted until resetKey changes or user retries. */
  dismissed: boolean;
}

/** Catches render errors in the conversation timeline without blocking the whole shell. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, dismissed: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, dismissed: false };
  }

  override componentDidUpdate(prevProps: Props): void {
    if (prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null, dismissed: false });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[nerve:renderer] uncaught error", error.message, info.componentStack);
    try {
      (globalThis as { __nerveLastRenderError?: unknown }).__nerveLastRenderError = {
        message: error.message,
        stack: error.stack,
        componentStack: info.componentStack,
        at: new Date().toISOString(),
      };
    } catch {
      /* ignore */
    }
  }

  private dismiss = (): void => {
    this.setState({ dismissed: true });
  };

  private retry = (): void => {
    this.props.onRetry?.();
    this.setState({ error: null, dismissed: false });
  };

  private renderInlineFallback(): ReactNode {
    const { error, dismissed } = this.state;
    if (!error) return null;

    if (dismissed) {
      return (
        <div className="nd-session-error nd-session-error-dismissed" role="status">
          <p className="nd-session-error-body">部分对话内容已隐藏，你仍可继续输入、切换任务或新建会话。</p>
          <div className="nd-session-error-actions">
            <button type="button" className="nd-session-error-btn" onClick={this.retry}>
              重试渲染
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="nd-session-error" role="alert">
        <div className="nd-session-error-head">
          <strong className="nd-session-error-title">当前会话内容渲染失败</strong>
          <button
            type="button"
            className="nd-session-error-close"
            aria-label="关闭"
            onClick={this.dismiss}
          >
            ×
          </button>
        </div>
        <p className="nd-session-error-body">
          可能是某条消息格式异常。关闭后输入框与侧栏仍可使用；也可切换任务或新建会话。
        </p>
        <pre className="nd-session-error-detail">{error.message}</pre>
        <div className="nd-session-error-actions">
          <button type="button" className="nd-session-error-btn nd-session-error-btn-secondary" onClick={this.dismiss}>
            关闭
          </button>
          <button type="button" className="nd-session-error-btn" onClick={this.retry}>
            重试
          </button>
        </div>
      </div>
    );
  }

  private renderFatalFallback(): ReactNode {
    const { error } = this.state;
    if (!error) return null;
    return (
      <div className="nd-fatal" role="alert">
        <h1 className="nd-fatal-title">界面渲染出错</h1>
        <p className="nd-fatal-body">应用壳层加载失败。请重试或重启应用。</p>
        <pre className="nd-fatal-detail">{error.message}</pre>
        <button type="button" className="nd-fatal-btn" onClick={this.retry}>
          重试
        </button>
      </div>
    );
  }

  override render() {
    const { error } = this.state;
    const variant = this.props.variant ?? "inline";

    if (error) {
      if (variant === "fatal") {
        return this.renderFatalFallback();
      }
      return this.renderInlineFallback();
    }

    return this.props.children;
  }
}
