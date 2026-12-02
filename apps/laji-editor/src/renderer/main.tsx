import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { EditorApp } from "./EditorApp";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { onHostMessage, post } from "./bridge";

configureHostBridge(post, onHostMessage);
import "./theme.css";
import "@laji/ui/styles.css";
import "@laji/markdown-render/styles.css";
import "@laji/ui/ui-styles.css";
import "@nerve-ext/webview/styles.css";
import "@nerve-ext/webview/ui-styles.css";
import "./app.css";
import "./editor-shell.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("renderer root element missing");
}
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <EditorApp />
    </ErrorBoundary>
  </StrictMode>,
);
