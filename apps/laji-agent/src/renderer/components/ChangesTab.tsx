import type { OpenDoc } from "../state/desktop";
import { useT } from "../i18n";
import { SingleFileDiffView } from "./SingleFileDiffView";
import { RunReviewView } from "./RunReviewView";

interface Props {
  docs: OpenDoc[];
  activeDocId: string | null;
  onActivate(id: string): void;
  onClose(id: string): void;
  onOpenFile?(path: string): void;
  theme: "light" | "dark";
}

function isChangeDoc(d: OpenDoc): d is Extract<OpenDoc, { kind: "runReview" | "diff" }> {
  return d.kind === "runReview" || d.kind === "diff";
}

function changeDocLabel(doc: Extract<OpenDoc, { kind: "runReview" | "diff" }>): string {
  if (doc.kind === "runReview") return doc.title;
  const p = doc.path ?? doc.title;
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function changeDocTitle(doc: Extract<OpenDoc, { kind: "runReview" | "diff" }>): string {
  if (doc.kind === "runReview") return doc.title;
  return doc.path ?? doc.title;
}

/** Right panel: checkpoint / run review diffs (Cursor Changes). */
export function ChangesTab({ docs, activeDocId, onActivate, onClose, onOpenFile, theme }: Props) {
  const t = useT();
  const changeDocs = docs.filter(isChangeDoc);
  const active = changeDocs.find((d) => d.id === activeDocId) ?? changeDocs[changeDocs.length - 1] ?? null;

  if (changeDocs.length === 0) {
    return <div className="nd-panel-empty">{t("panel.changesEmpty")}</div>;
  }

  return (
    <div className="nd-panel-body nd-changes-tab">
      {changeDocs.length > 1 ? (
        <div className="nd-doc-tabs">
          {changeDocs.map((doc) => (
            <button
              key={doc.id}
              type="button"
              className={`nd-doc-tab${doc.id === active?.id ? " active" : ""}`}
              onClick={() => onActivate(doc.id)}
              title={changeDocTitle(doc)}
            >
              <span>{changeDocLabel(doc)}</span>
              <span
                className="icon-btn"
                role="button"
                tabIndex={0}
                title={t("editor.closeTab")}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(doc.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    onClose(doc.id);
                  }
                }}
              >
                ×
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {active?.kind === "runReview" ? (
        <RunReviewView files={active.files} theme={theme} onOpenFile={onOpenFile} />
      ) : active?.kind === "diff" ? (
        <SingleFileDiffView
          path={active.path ?? active.title}
          original={active.original}
          modified={active.modified}
          theme={theme}
          onOpenPath={onOpenFile}
        />
      ) : null}
    </div>
  );
}
