import "./browser-boot";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { configureHostBridge } from "@laji/ui/host-bridge";

import { ZaomengApp } from "./ZaomengApp";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { onHostMessage, post } from "./bridge";
import { markBrowserHost } from "./browser-host";
import { installBrowserBridge } from "./web-bridge";

markBrowserHost();
installBrowserBridge();

configureHostBridge(post, onHostMessage);
import "./theme.css";
import "@laji/ui/styles.css";
import "@laji/ui/ui-styles.css";
import "@nerve-ext/webview/styles.css";
import "@nerve-ext/webview/ui-styles.css";
import "./app.css";
import "./zaomeng.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("zaomeng renderer root element missing");
}
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <ZaomengApp />
    </ErrorBoundary>
  </StrictMode>,
);
