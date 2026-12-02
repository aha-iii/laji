import { createContext, useContext, type ReactNode } from "react";

import type { MarkdownRendererPort } from "@laji/markdown-contract";
import { createDefaultMarkdownRenderer } from "@laji/markdown-render";

const MarkdownRendererContext = createContext<MarkdownRendererPort | null>(null);

let defaultRenderer: MarkdownRendererPort | null = null;

function getDefaultRenderer(): MarkdownRendererPort {
  defaultRenderer ??= createDefaultMarkdownRenderer();
  return defaultRenderer;
}

export function MarkdownRendererProvider({
  renderer,
  children,
}: {
  renderer?: MarkdownRendererPort;
  children: ReactNode;
}) {
  return (
    <MarkdownRendererContext.Provider value={renderer ?? getDefaultRenderer()}>
      {children}
    </MarkdownRendererContext.Provider>
  );
}

export function useMarkdownRenderer(): MarkdownRendererPort {
  const ctx = useContext(MarkdownRendererContext);
  return ctx ?? getDefaultRenderer();
}
