import { useState, type KeyboardEvent } from "react";

import type { CarouselRichBlock } from "@laji/markdown-contract";

import type { RichContentRenderProps } from "../types";
import { MarkdownHtml } from "./MarkdownHtml";

export function CarouselBlockView({
  block,
  onOpenFile,
}: RichContentRenderProps<CarouselRichBlock>) {
  const [index, setIndex] = useState(0);
  const total = block.slides.length;
  const safeIndex = total > 0 ? Math.min(index, total - 1) : 0;
  const current = block.slides[safeIndex] ?? "";

  if (total === 0) return null;

  const prev = () => setIndex((i) => (i - 1 + total) % total);
  const next = () => setIndex((i) => (i + 1) % total);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      prev();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      next();
    }
  };

  return (
    <div
      className="rc-block rc-carousel"
      tabIndex={0}
      role="region"
      aria-roledescription="carousel"
      aria-label={`Slide ${safeIndex + 1} of ${total}`}
      onKeyDown={onKeyDown}
    >
      <div className="rc-carousel-head">
        <span className="rc-carousel-counter">
          {safeIndex + 1} / {total}
        </span>
        {total > 1 ? (
          <div className="rc-carousel-nav">
            <button
              type="button"
              className="rc-tool-btn rc-carousel-btn"
              onClick={prev}
              aria-label="Previous slide"
            >
              ‹
            </button>
            <div className="rc-carousel-dots" role="tablist" aria-label="Slides">
              {block.slides.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  role="tab"
                  aria-selected={i === safeIndex}
                  aria-label={`Slide ${i + 1}`}
                  className={`rc-carousel-dot${i === safeIndex ? " is-active" : ""}`}
                  onClick={() => setIndex(i)}
                />
              ))}
            </div>
            <button
              type="button"
              className="rc-tool-btn rc-carousel-btn"
              onClick={next}
              aria-label="Next slide"
            >
              ›
            </button>
          </div>
        ) : null}
      </div>
      <div className="rc-carousel-body">
        <MarkdownHtml
          html={current}
          onOpenFile={onOpenFile}
        />
      </div>
    </div>
  );
}
