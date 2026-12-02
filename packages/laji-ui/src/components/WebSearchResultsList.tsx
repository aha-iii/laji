import { useState } from "react";

import { displayWebUrl } from "@laji/client-core/shared/args";
import { useI18n } from "../i18n";
import type { WebSearchHit } from "../stream-tool-labels";

const COMPACT_CAP = 4;

interface Props {
  hits: WebSearchHit[];
  /** Inline timeline steps: cap rows. */
  compact?: boolean;
}

/** Harness timeline: flat source rows under left rail (no rounded cards). */
export function WebSearchHarnessList({ hits, compact = false }: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (hits.length === 0) return null;

  const capped = compact && !expanded;
  const visible = capped ? hits.slice(0, COMPACT_CAP) : hits;
  const hidden = capped ? hits.length - visible.length : 0;

  return (
    <ul className="web-harness-source-list">
      {visible.map((hit) => (
        <li key={hit.url}>
          <a
            className="web-harness-source-row"
            href={hit.url}
            target="_blank"
            rel="noopener noreferrer"
            title={hit.url}
          >
            <span className="web-harness-source-main">
              <span className="web-harness-source-title">{hit.title}</span>
              <span className="web-harness-source-domain">{displayWebUrl(hit.url, 56)}</span>
            </span>
            {hit.snippet ? <span className="web-harness-source-snippet">{hit.snippet}</span> : null}
          </a>
        </li>
      ))}
      {hidden > 0 ? (
        <li>
          <button
            type="button"
            className="web-harness-source-more"
            title={t("stream.grepShowMore", { n: hidden })}
            aria-expanded={false}
            onClick={() => setExpanded(true)}
          >
            +{hidden}
          </button>
        </li>
      ) : null}
      {compact && expanded && hits.length > COMPACT_CAP ? (
        <li>
          <button
            type="button"
            className="web-harness-source-more"
            aria-expanded
            onClick={() => setExpanded(false)}
          >
            {t("stream.grepShowLess")}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

/** Legacy card list — explore 展开已改用 WebSearchHarnessList。 */
export function WebSearchResultsList({ hits, compact = false }: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (hits.length === 0) return null;

  const capped = compact && !expanded;
  const visible = capped ? hits.slice(0, COMPACT_CAP) : hits;
  const hidden = capped ? hits.length - visible.length : 0;

  return (
    <div className="web-source-list">
      {visible.map((hit) => (
        <a
          key={hit.url}
          className="web-source-card"
          href={hit.url}
          target="_blank"
          rel="noopener noreferrer"
          title={hit.url}
        >
          <span className="web-source-title">{hit.title}</span>
          <span className="web-source-domain">{displayWebUrl(hit.url, 56)}</span>
          {hit.snippet ? <span className="web-source-snippet">{hit.snippet}</span> : null}
        </a>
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
