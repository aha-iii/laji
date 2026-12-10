import { createContext, useContext, type ReactNode } from "react";

import type { MarkdownRendererPort, ResolveMarkdownFileLinks } from "@laji/markdown-contract";
import { createDefaultMarkdownRenderer, MarkdownFileLinksContext, MarkdownWebLinksContext, PrototypePreviewContext } from "@laji/markdown-render";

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
  checkFileLinks,
  onOpenWebLink,
}: {
  renderer?: MarkdownRendererPort;
  children: ReactNode;
  resolvePrototypePreview?: (path: string) => Promise<string | null>;
  checkFileLinks?: ResolveMarkdownFileLinks;
  onOpenWebLink?: (url: string) => void;
}) {
  return (
    <MarkdownRendererContext.Provider value={renderer ?? getDefaultRenderer()}>
      <PrototypePreviewContext.Provider value={resolvePrototypePreview ?? null}>
        <MarkdownFileLinksContext.Provider value={checkFileLinks ?? null}>
          <MarkdownWebLinksContext.Provider value={onOpenWebLink ?? null}>
            {children}
          </MarkdownWebLinksContext.Provider>
        </MarkdownFileLinksContext.Provider>
      </PrototypePreviewContext.Provider>
    </MarkdownRendererContext.Provider>
  );
}

export function useMarkdownRenderer(): MarkdownRendererPort {
  const ctx = useContext(MarkdownRendererContext);
  return ctx ?? getDefaultRenderer();
}
