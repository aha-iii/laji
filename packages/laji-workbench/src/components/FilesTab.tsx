// "Files" tab of the right panel: document tabs plus the Monaco editor. A file
// document loads its content from the main process (path containment enforced
// there); a diff document carries both sides already.

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@laji/ui/components/Icon";

import type { EditorContext } from "@laji/client-core/shared/model";
import { isImagePath } from "@laji/client-core/shared/prompt";

import { loadAttachmentPreview } from "../attachment-preview";
import { FILE_READ_LIMIT_LABEL } from "../constants";
import { useWorkbenchHost } from "../host";
import type { FileContent, OpenDoc } from "../types";
import { DiffViewer, FileEditor } from "./FileViewer";

interface Props {
  docs: OpenDoc[];
  activeDocId: string | null;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onActivate(id: string): void;
  onClose(id: string): void;
  onError(message: string): void;
  /** Extra class on the empty-state placeholder (workbench uses `ed-empty-editor`). */
  emptyClassName?: string;
}

export function FilesTab({
  docs,
  activeDocId,
  theme,
  tabCompletion,
  onEditorContext,
  onActivate,
  onClose,
  onError,
  emptyClassName,
}: Props) {
  const { t } = useWorkbenchHost();
  const active = docs.find((d) => d.id === activeDocId) ?? null;
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(() => new Set());

  const setPathDirty = useCallback((path: string, dirty: boolean) => {
    setDirtyPaths((prev) => {
      const has = prev.has(path);
      if (dirty === has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  return (
    <div className="nd-panel-body">
      {docs.length > 0 && (
        <div className="nd-doc-tabs">
          {docs.map((doc) => (
            <button key={doc.id} className={`nd-doc-tab ${doc.id === active?.id ? "active" : ""}`} onClick={() => onActivate(doc.id)} title={docTitle(doc)}>
              <Icon name={doc.kind === "diff" ? "diff" : "file"} size={11} />
              {doc.kind === "file" && dirtyPaths.has(doc.path) ? <span className="nd-doc-dirty" aria-hidden /> : null}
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
        <div className={`nd-panel-empty ${emptyClassName ?? ""}`.trim()}>{t("editor.empty")}</div>
      ) : active.kind === "diff" ? (
        <DiffViewer path={active.path} original={active.original} modified={active.modified} theme={theme} />
      ) : isImagePath(active.path) ? (
        <ImageFileDocument path={active.path} onError={onError} />
      ) : (
        <TextFileDocument
          path={active.path}
          line={active.line}
          endLine={active.endLine}
          revealSeq={active.revealSeq}
          theme={theme}
          tabCompletion={tabCompletion}
          onEditorContext={onEditorContext}
          onDirtyChange={setPathDirty}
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
  onDirtyChange,
  onError,
}: {
  path: string;
  line?: number;
  endLine?: number;
  revealSeq?: number;
  theme: "light" | "dark";
  tabCompletion: boolean;
  onEditorContext(editor: EditorContext): void;
  onDirtyChange(path: string, dirty: boolean): void;
  onError(message: string): void;
}) {
  const { invoke, t } = useWorkbenchHost();
  const [content, setContent] = useState<FileContent | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [currentValue, setCurrentValue] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const savedContentRef = useRef("");

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setFailed(null);
    setDirty(false);
    onDirtyChange(path, false);
    invoke("files:read", { path }).then(
      (c) => {
        if (cancelled) return;
        const file = c as FileContent;
        setContent(file);
        savedContentRef.current = file.content;
        setCurrentValue(file.content);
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
  }, [path, onError, onDirtyChange, t, invoke]);

  const markDirty = useCallback(
    (next: string) => {
      setCurrentValue(next);
      const isDirty = next !== savedContentRef.current;
      setDirty(isDirty);
      onDirtyChange(path, isDirty);
    },
    [path, onDirtyChange],
  );

  const save = useCallback(async () => {
    if (!dirty || saving || content?.truncated) return;
    setSaving(true);
    try {
      await invoke("files:write", { path, content: currentValue });
      savedContentRef.current = currentValue;
      setDirty(false);
      onDirtyChange(path, false);
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : String(e);
      onError(t("editor.saveFailed", { path, detail }));
    } finally {
      setSaving(false);
    }
  }, [content?.truncated, currentValue, dirty, invoke, onDirtyChange, onError, path, saving, t]);

  if (failed !== null) return <div className="nd-panel-empty">{t("editor.loadError", { path, detail: failed })}</div>;
  if (content === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;
  if (content.binary) return <BinaryFileFallback />;

  const editable = !content.truncated;

  return (
    <>
      <FileToolbar path={path} truncated={content.truncated} editable={editable} dirty={dirty} saving={saving} onSave={() => void save()} />
      <FileEditor
        key={path}
        path={path}
        content={content.content}
        theme={theme}
        line={line}
        endLine={endLine}
        revealSeq={revealSeq}
        tabCompletion={tabCompletion}
        editable={editable}
        onChange={markDirty}
        onSave={() => void save()}
        onEditorContext={onEditorContext}
      />
    </>
  );
}

function ImageFileDocument({ path, onError }: { path: string; onError(message: string): void }) {
  const host = useWorkbenchHost();
  const { t } = host;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    setFailed(null);
    void loadAttachmentPreview(host, path).then(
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
  }, [path, onError, t, host]);

  if (failed !== null) {
    return <div className="nd-panel-empty">{t("editor.imageUnavailable")}</div>;
  }
  if (url === null) return <div className="nd-panel-empty">{t("sidebar.tasks.loading")}</div>;

  return (
    <div className="nd-image-preview">
      <img src={url} alt={basename(path)} />
    </div>
  );
}

function BinaryFileFallback() {
  const { t } = useWorkbenchHost();
  return <div className="nd-panel-empty">{t("editor.binary")}</div>;
}

function FileToolbar({
  path,
  truncated,
  editable = false,
  dirty = false,
  saving = false,
  onSave,
}: {
  path: string;
  truncated?: boolean;
  editable?: boolean;
  dirty?: boolean;
  saving?: boolean;
  onSave?: () => void;
}) {
  const { invoke, t } = useWorkbenchHost();
  if (!truncated && !editable) return null;
  return (
    <div className="nd-doc-toolbar">
      {truncated ? <span className="error-text">{t("editor.truncated", { limit: FILE_READ_LIMIT_LABEL })}</span> : null}
      <span className="spacer" />
      {editable && onSave ? (
        <button type="button" className="link-btn" disabled={!dirty || saving} onClick={onSave}>
          {saving ? t("editor.saving") : t("editor.save")}
        </button>
      ) : null}
      <button type="button" className="link-btn" onClick={() => void invoke("files:openExternal", { path })}>
        <Icon name="file" size={11} /> {t("editor.openExternal")}
      </button>
      <button type="button" className="link-btn" onClick={() => void invoke("files:revealInFolder", { path })}>
        {t("editor.reveal")}
      </button>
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
