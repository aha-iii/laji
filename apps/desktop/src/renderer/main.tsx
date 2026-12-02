import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { onHostMessage, post } from "./bridge";

configureHostBridge(post, onHostMessage);
// Order matters: theme variables first, then the chat styles shared with the VS
// Code extension (they consume `--laji-*`), then desktop-only chrome.
import "./theme.css";
import "@nerve-ext/webview/styles.css";
import "@laji/markdown-render/styles.css";
import "@nerve-ext/webview/ui-styles.css";
import "./app.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("renderer root element missing");
}
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
