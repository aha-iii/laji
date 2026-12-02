import type { WebExploreDetail } from "../stream-tool-labels";
import { HarnessDetailLayer } from "./HarnessDetailActions";
import { WebSearchHarnessList } from "./WebSearchResultsList";

interface Props {
  detail: WebExploreDetail;
  compact?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** 嵌在 MCP 式 fold 内时不再套一层左轨。 */
  bare?: boolean;
  metaOnly?: boolean;
  resultOnly?: boolean;
}

/** web_search / web_fetch 展开区：Harness 左轨 + 字段行 + 扁平来源列表 / 终端输出。 */
export function WebExploreHarnessDetail({
  detail,
  compact = false,
  t,
  bare = false,
  metaOnly = false,
  resultOnly = false,
}: Props) {
  const hasHits = Boolean(detail.searchHits?.length);
  const showMeta = !resultOnly && Boolean(detail.query || detail.url);
  const showRaw = Boolean(detail.rawOutput && !hasHits && !detail.fetchExcerpt);
  const showResults = !metaOnly;

  const inner = (
    <>
      {showMeta ? (
        <dl className="web-harness-fields">
          {detail.query ? (
            <div className="web-harness-field">
              <dt className="web-harness-field-k">{t("stream.exploreWebQueryLabel")}</dt>
              <dd className="web-harness-field-v">{detail.query}</dd>
            </div>
          ) : null}
          {detail.url ? (
            <div className="web-harness-field">
              <dt className="web-harness-field-k">{t("stream.exploreWebUrlLabel")}</dt>
              <dd className="web-harness-field-v">
                <a
                  className="web-harness-field-link"
                  href={detail.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={detail.url}
                >
                  {detail.url}
                </a>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {showResults && hasHits ? (
        <section className="web-harness-section" aria-label={t("stream.exploreWebSourcesLabel")}>
          <div className="web-harness-section-head">
            <span className="web-harness-section-title">{t("stream.exploreWebSourcesLabel")}</span>
            <span className="web-harness-section-count">{detail.searchHits!.length}</span>
          </div>
          <WebSearchHarnessList hits={detail.searchHits!} compact={compact} />
        </section>
      ) : null}

      {showResults && detail.fetchExcerpt ? (
        <section className="web-harness-section">
          <div className="web-harness-section-head">
            <span className="web-harness-section-title">{t("stream.exploreWebFetchExcerptLabel")}</span>
          </div>
          <p className="web-harness-excerpt">{detail.fetchExcerpt}</p>
        </section>
      ) : null}

      {showResults && showRaw ? (
        <pre className="web-harness-output" role="status">
          {detail.rawOutput}
        </pre>
      ) : null}
    </>
  );

  if (bare) {
    return <div className="explore-step-web-harness explore-step-web-harness--bare">{inner}</div>;
  }

  return (
    <div className="explore-step-web-harness">
      <HarnessDetailLayer>{inner}</HarnessDetailLayer>
    </div>
  );
}
