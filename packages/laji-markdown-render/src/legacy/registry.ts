// Registry of pluggable rich-content handlers. New preview types register here only.

import type { RichContentBlock, RichContentHandler } from "./types";

export class RichContentRegistry {
  private readonly handlers: RichContentHandler[] = [];

  register(handler: RichContentHandler): this {
    this.handlers.push(handler);
    return this;
  }

  /** All registered handlers (read-only snapshot). */
  list(): readonly RichContentHandler[] {
    return this.handlers;
  }

  matchCodeBlock(lang: string): RichContentHandler | undefined {
    const tag = lang.trim().toLowerCase().split(/\s+/)[0] ?? "";
    return this.handlers.find((h) => h.matchCodeBlock?.(tag));
  }

  matchMediaSrc(src: string): RichContentHandler | undefined {
    return this.handlers.find((h) => h.matchMediaSrc?.(src));
  }

  createFenceBlock(text: string, lang: string, id: string): RichContentBlock | null {
    for (const handler of this.handlers) {
      if (!handler.matchCodeBlock?.(lang)) continue;
      const block = handler.createFromCodeBlock?.(text, lang, id);
      if (block) return block;
    }
    return null;
  }

  createMediaBlock(src: string, alt: string, id: string): RichContentBlock | null {
    const handler = this.matchMediaSrc(src);
    if (!handler?.createFromMediaSrc) return null;
    return handler.createFromMediaSrc(src, alt, id);
  }

  componentFor(block: RichContentBlock): RichContentHandler["Component"] | undefined {
    return this.handlers.find((h) => h.kind === block.kind)?.Component;
  }
}
