import { useState } from "react";

import { useI18n } from "../i18n";
import type { GrepHit } from "../stream-tool-labels";
import { openFilePathMenu } from "./FilePathMenuBus";

const COMPACT_CAP = 4;

interface Props {
  hits: GrepHit[];
  onOpenFile(path: string, line?: number): void;
  /** Inline timeline steps: cap rows and hide snippets. */
  compact?: boolean;
}

/** Grep hit list under a search step — each row jumps to the matching line. */
export function GrepResultsList({ hits, onOpenFile, compact = false }: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (hits.length === 0) return null;
  const capped = compact && !expanded;
  const visible = capped ? hits.slice(0, COMPACT_CAP) : hits;
  const hidden = capped ? hits.length - visible.length : 0;

  return (
    <div className="explore-step-results grep-results">
      {visible.map((hit) => (
        <div key={`${hit.path}:${hit.line}`} className="grep-hit">
          <button
            type="button"
            className="grep-hit-file"
            onClick={() => onOpenFile(hit.path, hit.line)}
            title={hit.path}
            onContextMenuCapture={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openFilePathMenu(hit.path, e.clientX, e.clientY);
            }}
          >
            {basename(hit.path)}
          </button>
          <span className="grep-hit-ln">:{hit.line}</span>
        </div>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          className="explore-step-link explore-step-link-more"
          title={t("stream.grepShowMore", { n: hidden })}
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          +{hidden}
        </button>
      )}
      {compact && expanded && hits.length > COMPACT_CAP && (
        <button
          type="button"
          className="explore-step-link explore-step-link-more"
          aria-expanded
          onClick={() => setExpanded(false)}
        >
          {t("stream.grepShowLess")}
        </button>
      )}
    </div>
  );
}

function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
