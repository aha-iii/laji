// Cursor-style horizontal session tabs (one row per chat session in the workspace).

import { useEffect, useRef } from "react";

import type { RunListEntry } from "@laji/client-core/shared/run-list";
import { useT } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  runs: RunListEntry[];
  runsLoading: boolean;
  runsError: string | null;
  activeRunId: string | null;
  onOpenRun(run: RunListEntry): void;
  onDismissRun(run: RunListEntry): void;
  onRefresh(): void;
}

export function SessionStrip(props: Props) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!props.activeRunId) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const active = scroller.querySelector<HTMLElement>(".session-tab-wrap.active");
    active?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
  }, [props.activeRunId, props.runs]);

  return (
    <div className="session-strip" role="tablist" aria-label={t("sessionStrip.aria")}>
      <div className="session-scroll" ref={scrollRef}>
        {props.runsError ? (
          <span className="session-strip-empty muted">{t("sessionStrip.error", { detail: props.runsError })}</span>
        ) : props.runsLoading ? (
          <span className="session-strip-loading muted">{t("sessionStrip.loading")}</span>
        ) : props.runs.length === 0 ? (
          <span className="session-strip-empty muted">{t("sessionStrip.empty")}</span>
        ) : (
          props.runs.map((run) => {
            const active = run.runId === props.activeRunId;
            const draft = run.isDraft === true;
            const running =
              !draft && (run.status === "executing" || run.status === "created" || run.status === "awaiting");
            return (
              <div key={run.runId} className={`session-tab-wrap ${active ? "active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`session-tab ${draft ? "draft" : ""} ${running ? "running" : ""}`}
                  title={run.prompt}
                  onClick={() => props.onOpenRun(run)}
                >
                  <span className={`session-dot ${draft ? "draft" : run.status}`} />
                  <span className="session-tab-title">{run.title}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn session-tab-close"
                  title={t("sessionStrip.delete")}
                  aria-label={t("sessionStrip.delete")}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onDismissRun(run);
                  }}
                >
                  <Icon name="x" size={10} />
                </button>
              </div>
            );
          })
        )}
      </div>
      <button type="button" className="icon-btn session-refresh" title={t("sessionStrip.refresh")} onClick={props.onRefresh}>
        <Icon name="refresh" size={12} />
      </button>
    </div>
  );
}
