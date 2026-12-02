import { useMemo } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

export type PanelBreadcrumbKind = "file" | "dir";

export interface PanelBreadcrumbTarget {
  rel: string;
  kind: PanelBreadcrumbKind;
}

interface Props {
  workspaceKey: string;
  /** Workspace-relative posix path; empty string = workspace root. */
  relPath: string;
  /** Whether `relPath` points at a file (last segment is filename). */
  endsWithFile: boolean;
  canBack: boolean;
  canForward: boolean;
  onBack(): void;
  onForward(): void;
  onNavigate(target: PanelBreadcrumbTarget): void;
}

type Crumb =
  | { kind: "root"; label: string; rel: string; navigate: PanelBreadcrumbTarget }
  | { kind: "dir"; label: string; rel: string; navigate: PanelBreadcrumbTarget }
  | { kind: "file"; label: string; rel: string; navigate: PanelBreadcrumbTarget };

function workspaceRootLabel(workspaceKey: string): string {
  if (workspaceKey === "") return "…";
  const norm = workspaceKey.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = norm.lastIndexOf("/");
  return i < 0 ? norm : norm.slice(i + 1);
}

function splitRel(rel: string): string[] {
  return rel.split("/").filter(Boolean);
}

export function PanelPathBreadcrumb({
  workspaceKey,
  relPath,
  endsWithFile,
  canBack,
  canForward,
  onBack,
  onForward,
  onNavigate,
}: Props) {
  const t = useT();
  const root = workspaceRootLabel(workspaceKey);
  const fullTitle = relPath === "" ? root : `${root}/${relPath}`.replace(/\/+/g, "/");

  const crumbs = useMemo((): Crumb[] => {
    const out: Crumb[] = [
      {
        kind: "root",
        label: root,
        rel: "",
        navigate: { rel: "", kind: "dir" },
      },
    ];
    const parts = splitRel(relPath);
    if (parts.length === 0) return out;

    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      acc = i === 0 ? parts[i]! : `${acc}/${parts[i]!}`;
      const isLast = i === parts.length - 1;
      if (isLast && endsWithFile) {
        out.push({ kind: "file", label: parts[i]!, rel: acc, navigate: { rel: acc, kind: "file" } });
      } else {
        out.push({ kind: "dir", label: parts[i]!, rel: acc, navigate: { rel: acc, kind: "dir" } });
      }
    }
    return out;
  }, [endsWithFile, relPath, root]);

  if (workspaceKey === "") return null;

  return (
    <div className="nd-panel-breadcrumb" title={fullTitle}>
      <div className="nd-panel-bc-nav">
        <button type="button" className="icon-btn" disabled={!canBack} title={t("panel.breadcrumb.back")} aria-label={t("panel.breadcrumb.back")} onClick={onBack}>
          <Icon name="chevron" size={11} className="nd-bc-chev-back" />
        </button>
        <button
          type="button"
          className="icon-btn"
          disabled={!canForward}
          title={t("panel.breadcrumb.forward")}
          aria-label={t("panel.breadcrumb.forward")}
          onClick={onForward}
        >
          <Icon name="chevron" size={11} className="nd-bc-chev-fwd" />
        </button>
      </div>
      <nav className="nd-panel-bc-trail" aria-label={t("panel.breadcrumb.aria")}>
        {crumbs.map((crumb, i) => (
          <span key={`${crumb.kind}-${crumb.rel}`} className="nd-panel-bc-seg">
            {i > 0 ? (
              <Icon name="chevron" size={9} className="nd-panel-bc-sep" aria-hidden />
            ) : null}
            <button type="button" className={`nd-panel-bc-item nd-panel-bc-${crumb.kind}`} title={crumb.rel || root} onClick={() => onNavigate(crumb.navigate)}>
              {crumb.label}
            </button>
          </span>
        ))}
      </nav>
    </div>
  );
}

export function relDirname(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}
