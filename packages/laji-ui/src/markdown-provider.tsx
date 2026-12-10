import { createContext, useContext, type ReactNode } from "react";

import type { MarkdownRendererPort } from "@laji/markdown-contract";
import { createDefaultMarkdownRenderer, PrototypePreviewContext } from "@laji/markdown-render";

const MarkdownRendererContext = createContext<MarkdownRendererPort | null>(null);

let defaultRenderer: MarkdownRendererPort | null = null;

function getDefaultRenderer(): MarkdownRendererPort {
  defaultRenderer ??= createDefaultMarkdownRenderer();
  return defaultRenderer;
}

export function MarkdownRendererProvider({
  renderer,
  children,
  resolvePrototypePreview,
}: {
  renderer?: MarkdownRendererPort;
  children: ReactNode;
  resolvePrototypePreview?: (path: string) => Promise<string | null>;
}) {
  return (
    <MarkdownRendererContext.Provider value={renderer ?? getDefaultRenderer()}>
      <PrototypePreviewContext.Provider value={resolvePrototypePreview ?? null}>
        {children}
      </PrototypePreviewContext.Provider>
    </MarkdownRendererContext.Provider>
  );
}

export function useMarkdownRenderer(): MarkdownRendererPort {
  const ctx = useContext(MarkdownRendererContext);
  return ctx ?? getDefaultRenderer();
}
