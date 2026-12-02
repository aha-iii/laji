// Single-file checkpoint diff in the changes panel: a real Monaco diff editor
// (side-by-side like VS Code's multi-diff, word-level highlights, collapsed
// unchanged regions, overview ruler) instead of the custom unified list the
// panel used to render. Same surface as the multi-file review view, one file
// at a time; the toolbar toggle flips it to inline when the panel is narrow.

import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { ReviewDiffPane, type ReviewDiffHandle } from "./ReviewDiffPane";

interface Props {
  path: string;
  original: string;
  modified: string;
  theme: "light" | "dark";
  onOpenPath?(path: string): void;
}

export function SingleFileDiffView({ path, original, modified, theme, onOpenPath }: Props) {
  const t = useT();
  const [sideBySide, setSideBySide] = useState(true);
  const [handle, setHandle] = useState<ReviewDiffHandle | null>(null);

  const step = (dir: 1 | -1) => handle?.goToChange(dir);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "F7") return;
    e.preventDefault();
    step(e.shiftKey ? -1 : 1);
  };

  return (
    <div className="nd-single-diff" onKeyDownCapture={onKeyDown}>
      <div className="nd-review-toolbar">
        <button
          type="button"
          className="nd-review-section-name nd-single-diff-path"
          title={path}
          onClick={() => onOpenPath?.(path)}
        >
          {path}
        </button>
        <span className="nd-review-toolbar-spacer" />
        <button
          type="button"
          className="nd-review-tool"
          title={t("review.prevChange")}
          aria-label={t("review.prevChange")}
          onClick={() => step(-1)}
        >
          <Icon name="chevron" size={14} className="nd-review-ic nd-review-ic-prev" />
        </button>
        <button
          type="button"
          className="nd-review-tool"
          title={t("review.nextChange")}
          aria-label={t("review.nextChange")}
          onClick={() => step(1)}
        >
          <Icon name="chevron" size={14} className="nd-review-ic nd-review-ic-next" />
        </button>
        <button
          type="button"
          className={`nd-review-tool${sideBySide ? " is-on" : ""}`}
          title={t("review.sideBySide")}
          aria-label={t("review.sideBySide")}
          aria-pressed={sideBySide}
          onClick={() => setSideBySide((v) => !v)}
        >
          <Icon name="diff" size={14} className="nd-review-ic" />
        </button>
      </div>
      <ReviewDiffPane
        path={path}
        original={original}
        modified={modified}
        sideBySide={sideBySide}
        theme={theme}
        handleRef={setHandle}
      />
    </div>
  );
}
