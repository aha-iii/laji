import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Catches render errors so a bad run payload does not blank the whole window. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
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

  render() {
    if (this.state.error) {
      return (
        <div className="nd-fatal" role="alert">
          <h1 className="nd-fatal-title">界面渲染出错</h1>
          <p className="nd-fatal-body">对话内容可能过大或格式异常。你可以继续操作，或开启新任务。</p>
          <pre className="nd-fatal-detail">{this.state.error.message}</pre>
          <button type="button" className="nd-fatal-btn" onClick={() => this.setState({ error: null })}>
            继续
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
