// "Files" tab of the right panel: document tabs plus the Monaco viewer. A file
// document loads its content from the main process (path containment enforced
// there); a diff document carries both sides already.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { EditorContext } from "@laji/client-core/shared/model";

import type { FileContent } from "../../shared/desktop-messages";
import { isImagePath } from "@laji/client-core/shared/prompt";
import { FILE_READ_LIMIT_LABEL } from "../constants";
import { invoke } from "../bridge";
import { loadAttachmentPreview } from "../attachment-preview";
import { useT } from "../i18n";
import type { OpenDoc } from "../state/desktop";
import { DiffViewer, FileEditor } from "./FileViewer";

interface Props {
  docs: OpenDoc[];
  activeDocId: string | null;
  /** 工作区根：图片路径是工作区相对的，预览要按同一个根读取与缓存。 */
  workspacePath: string;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onActivate(id: string): void;
  onClose(id: string): void;
  onError(message: string): void;
}

export function FilesTab({ docs, activeDocId, workspacePath, theme, tabCompletion, onEditorContext, onActivate, onClose, onError }: Props) {
  const t = useT();
  const active = docs.find((d) => d.id === activeDocId) ?? null;

  return (
    <div className="nd-panel-body">
      {docs.length > 0 && (
        <div className="nd-doc-tabs">
          {docs.map((doc) => (
            <button key={doc.id} className={`nd-doc-tab ${doc.id === active?.id ? "active" : ""}`} onClick={() => onActivate(doc.id)} title={docTitle(doc)}>
              <Icon name={doc.kind === "diff" ? "diff" : "file"} size={11} />
              <span>{docLabel(doc)}</span>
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
                <Icon name="x" size={10} />
              </span>
            </button>
          ))}
        </div>
      )}
      {active === null ? (
        <div className="nd-panel-empty">{t("editor.empty")}</div>
      ) : active.kind === "diff" ? (
        <DiffViewer path={active.path} original={active.original} modified={active.modified} theme={theme} />
      ) : isImagePath(active.path) ? (
        <ImageFileDocument path={active.path} workspacePath={workspacePath} onError={onError} />
      ) : (
        <TextFileDocument
          path={active.path}
          line={active.line}
          endLine={active.endLine}
          revealSeq={active.revealSeq}
          theme={theme}
          tabCompletion={tabCompletion}
          onEditorContext={onEditorContext}
          onError={onError}
        />
      )}
    </div>
  );
}

function TextFileDocument({
  path,
  line,
  endLine,
  revealSeq,
  theme,
  tabCompletion,
  onEditorContext,
  onError,
}: {
  path: string;
  line?: number;
  endLine?: number;
  revealSeq?: number;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onError(message: string): void;
}) {
  const t = useT();
  const [content, setContent] = useState<FileContent | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setFailed(null);
    invoke("files:read", { path }).then(
      (c) => {
        if (!cancelled) setContent(c);
      },
      (e: unknown) => {
        if (cancelled) return;
        const detail = e instanceof Error ? e.message : String(e);
        setFailed(detail);
        if (!/ENOENT|no such file/i.test(detail)) {
          onError(t("editor.loadError", { path, detail }));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path, onError, t]);

  if (failed !== null) return <div className="nd-panel-empty">{t("editor.loadError", { path, detail: failed })}</div>;
  if (content === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;
  if (content.binary) return <BinaryFileFallback />;

  return (
    <>
      {content.truncated ? <FileTruncatedBanner /> : null}
      <FileEditor
        key={path}
        path={path}
        content={content.content}
        theme={theme}
        line={line}
        endLine={endLine}
        revealSeq={revealSeq}
        tabCompletion={tabCompletion}
        onEditorContext={onEditorContext}
      />
    </>
  );
}

function ImageFileDocument({ path, workspacePath, onError }: { path: string; workspacePath: string; onError(message: string): void }) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setFailed(null);
    void loadAttachmentPreview(workspacePath, path).then(
      (previewUrl) => {
        if (cancelled) return;
        if (!previewUrl) {
          setFailed(t("editor.imageUnavailable"));
          return;
        }
        setUrl(previewUrl);
      },
      (e: unknown) => {
        if (cancelled) return;
        const detail = e instanceof Error ? e.message : String(e);
        setFailed(detail);
        if (!/ENOENT|no such file/i.test(detail)) {
          onError(t("editor.loadError", { path, detail }));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path, workspacePath, onError, t]);

  if (failed !== null) {
    return <div className="nd-panel-empty">{t("editor.imageUnavailable")}</div>;
  }
  if (url === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;

  return (
    <>
      <div className="nd-image-preview">
        <img src={url} alt={basename(path)} />
      </div>
    </>
  );
}

function BinaryFileFallback() {
  const t = useT();
  return <div className="nd-panel-empty">{t("editor.binary")}</div>;
}

/** Shown only when read_file hit the size cap; filename lives on the doc tab. */
function FileTruncatedBanner() {
  const t = useT();
  return (
    <div className="nd-doc-toolbar">
      <span className="error-text">{t("editor.truncated", { limit: FILE_READ_LIMIT_LABEL })}</span>
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function docLabel(doc: OpenDoc): string {
  if (doc.kind === "diff") return doc.title;
  const i = doc.path.lastIndexOf("/");
  return i < 0 ? doc.path : doc.path.slice(i + 1);
}

function docTitle(doc: OpenDoc): string {
  return doc.kind === "diff" ? doc.title : doc.path;
}
