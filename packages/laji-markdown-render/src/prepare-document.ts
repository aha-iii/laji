import type { MarkdownDocument, PrepareOptions } from "@laji/markdown-contract";

import { createDefaultRegistry } from "./legacy/default-registry";
import { normalizeAssistantAnswer } from "./legacy/normalize-assistant-answer";
import { stripYamlFrontmatter } from "./legacy/pipeline";
import { repairMarkdownForRender } from "./legacy/repair-markdown";
import type { RichContentRegistry } from "./legacy/registry";
import { splitMarkdownSegments } from "./legacy/segments";

export function prepareMarkdownDocument(
  source: string,
  opts: PrepareOptions,
  registry: RichContentRegistry = createDefaultRegistry(),
): MarkdownDocument {
  let text = stripYamlFrontmatter(source);
  if (opts.profile === "answer") {
    text = normalizeAssistantAnswer(text, { streaming: opts.streaming });
  }
  text = repairMarkdownForRender(text, { streaming: opts.streaming });
  const segments = splitMarkdownSegments(text, registry, opts.streaming);
  return {
    source,
    profile: opts.profile,
    segments,
    copyText: source,
  };
}
