import type { MarkdownRendererPort, RenderCapabilities } from "@laji/markdown-contract";

import { DefaultMarkdownView } from "./DefaultMarkdownView";
import { createDefaultRegistry } from "./legacy/default-registry";
import { prepareMarkdownDocument } from "./prepare-document";

const CAPABILITIES: RenderCapabilities = {
  version: "laji-markdown-v1",
  blockKinds: ["code", "citation", "flow", "mermaid", "image", "webpage", "video", "prototype"],
  streaming: { incremental: false, previewMermaid: false },
};

export function createDefaultMarkdownRenderer(): MarkdownRendererPort {
  const registry = createDefaultRegistry();
  return {
    id: "laji/marked-v1",
    capabilities: CAPABILITIES,
    prepare(source, opts) {
      return prepareMarkdownDocument(source, opts, registry);
    },
    MarkdownView: DefaultMarkdownView,
  };
}
