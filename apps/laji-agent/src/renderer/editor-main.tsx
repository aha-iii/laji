import "./browser-boot";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { EditorApp } from "./EditorApp";
import { installScopedSelectAll } from "./select-all-scope";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { onHostMessage, post } from "./bridge";
import { markBrowserHost } from "./browser-host";
import { installBrowserBridge } from "./web-bridge";

markBrowserHost();
installBrowserBridge();
installScopedSelectAll();

configureHostBridge(post, onHostMessage);
import "./theme.css";
import "@laji/ui/styles.css";
import "@laji/ui/ui-styles.css";
import "@nerve-ext/webview/styles.css";
import "@nerve-ext/webview/ui-styles.css";
import "./app.css";
import "@laji/ui/skins/whale-pond/whale-pond.css";
import "@laji/ui/skins/afterglow/afterglow.css";
import "./browser-host.css";
import "./editor-shell.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("editor renderer root element missing");
}
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <EditorApp />
    </ErrorBoundary>
  </StrictMode>,
);
