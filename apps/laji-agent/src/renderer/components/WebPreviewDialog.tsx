import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@nerve-ext/webview/components/Icon";
import type { WebPreviewAction, WebPreviewState } from "../../shared/desktop-messages";
import { invoke, onDesktopEvent } from "../bridge";
import { useT } from "../i18n";

interface Props {
  id: string;
  url: string;
  onClose(id: string): void;
}

export function WebPreviewDialog({ id, url, onClose }: Props) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const nativeId = useRef<string | null>(null);
  const [state, setState] = useState<WebPreviewState>({
    url, loading: true, failed: false, canGoBack: false, canGoForward: false,
  });

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const viewport = viewportRef.current;
    if (!dialog || !viewport) return;
    dialog.showModal();
    const previewId = crypto.randomUUID();
    nativeId.current = previewId;
    let active = true;
    let frame: number | undefined;
    const off = onDesktopEvent((event) => {
      if (event.type !== "webPreview" || event.id !== previewId) return;
      if (event.state) setState(event.state);
      else onClose(id);
    });
    const bounds = () => {
      const { x, y, width, height } = viewport.getBoundingClientRect();
      return { id: previewId, x, y, width, height };
    };
    const resize = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        void invoke("webPreview:resize", bounds()).catch(() => undefined);
      });
    };
    const fail = () => {
      if (active) setState((current) => ({ ...current, loading: false, failed: true }));
    };
    void invoke("webPreview:open", { ...bounds(), url }).then((opened) => { if (!opened) fail(); }, fail);
    const observer = new ResizeObserver(resize);
    observer.observe(viewport);
    window.addEventListener("resize", resize);
    return () => {
      active = false;
      nativeId.current = null;
      off();
      observer.disconnect();
      window.removeEventListener("resize", resize);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      dialog.close();
      void invoke("webPreview:command", { id: previewId, action: "close" }).catch(() => undefined);
    };
  }, [id, url, onClose]);

  const command = (action: WebPreviewAction) => {
    if (nativeId.current) void invoke("webPreview:command", { id: nativeId.current, action }).catch(() => undefined);
  };
  return (
    <dialog
      ref={dialogRef}
      className="nd-web-preview"
      aria-label={t("webPreview.title")}
      onCancel={(event) => { event.preventDefault(); onClose(id); }}
    >
      <header className="nd-web-preview-toolbar">
        <button type="button" className="icon-btn" title={t("webPreview.back")} aria-label={t("webPreview.back")} disabled={!state.canGoBack} onClick={() => command("back")}>
          <Icon name="arrowLeft" size={16} />
        </button>
        <button type="button" className="icon-btn" title={t("webPreview.forward")} aria-label={t("webPreview.forward")} disabled={!state.canGoForward} onClick={() => command("forward")}>
          <Icon name="arrowRight" size={16} />
        </button>
        <button type="button" className="icon-btn" title={t("webPreview.reload")} aria-label={t("webPreview.reload")} disabled={state.loading} onClick={() => command("reload")}>
          <Icon name="refresh" size={16} />
        </button>
        <span className="nd-web-preview-address" title={state.url}>{state.url}</span>
        <button
          type="button"
          className="icon-btn"
          title={t("webPreview.external")}
          aria-label={t("webPreview.external")}
          onClick={() => void invoke("shell:openExternal", { url: state.url }).catch(() => undefined)}
        >
          <Icon name="externalLaunch" size={16} />
        </button>
        <button type="button" className="icon-btn" title={t("webPreview.close")} aria-label={t("webPreview.close")} onClick={() => onClose(id)}>
          <Icon name="x" size={16} />
        </button>
      </header>
      <div ref={viewportRef} className="nd-web-preview-viewport" aria-busy={state.loading}>
        <p role="status">{state.failed ? t("webPreview.failed") : state.loading ? t("webPreview.loading") : null}</p>
      </div>
    </dialog>
  );
}
