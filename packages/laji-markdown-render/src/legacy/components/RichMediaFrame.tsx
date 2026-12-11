import { useCallback, useState, type ReactNode } from "react";

import { useMarkdownLabels } from "../../labels-context";
import { RichMediaFullscreenOverlay } from "./RichMediaFullscreenOverlay";
import { RichMediaToolbar, type ToolbarAction } from "./RichMediaToolbar";
import { RichMediaZoomCanvas } from "./RichMediaZoomCanvas";

interface Props {
  label: string;
  kind: string;
  toolbarActions?: ToolbarAction[];
  /** 关掉头部工具条：路径标签和「视图/源码/全屏」按钮一起不渲染（原型预览用）。 */
  showToolbar?: boolean;
  allowFullscreen?: boolean;
  fullscreenZoom?: boolean;
  children: ReactNode;
  fullscreenContent?: ReactNode;
}

export function RichMediaFrame({
  label,
  kind,
  toolbarActions = [],
  showToolbar = true,
  allowFullscreen = true,
  fullscreenZoom = false,
  children,
  fullscreenContent,
}: Props) {
  const labels = useMarkdownLabels();
  const [open, setOpen] = useState(false);

  const openFullscreen = useCallback(() => {
    if (allowFullscreen) setOpen(true);
  }, [allowFullscreen]);

  const closeFullscreen = useCallback(() => setOpen(false), []);

  const actions: ToolbarAction[] = [
    ...toolbarActions,
    ...(allowFullscreen ? [{ key: "fullscreen", label: labels.fullscreen, onClick: openFullscreen }] : []),
  ];

  const frameTitle =
    label.trim() ||
    (kind === "mermaid" ? labels.mermaidDiagram : kind === "image" ? labels.image : kind === "video" ? labels.video : kind);

  const body = fullscreenContent ?? children;
  const fullscreenBody = fullscreenContent
    ? fullscreenContent
    : fullscreenZoom
      ? <RichMediaZoomCanvas>{body}</RichMediaZoomCanvas>
      : body;

  return (
    <>
      <div className={`rc-block rc-${kind}`}>
        {showToolbar ? <RichMediaToolbar label={label} actions={actions} /> : null}
        <div
          className={allowFullscreen ? "rc-body rc-body-zoomable" : "rc-body"}
          onDoubleClick={allowFullscreen ? openFullscreen : undefined}
          title={allowFullscreen ? labels.dblclickFullscreen : undefined}
        >
          {children}
        </div>
      </div>
      <RichMediaFullscreenOverlay
        open={open}
        title={frameTitle}
        exitLabel={labels.exitFullscreen}
        kind={kind}
        label={label}
        zoomLayout={fullscreenZoom}
        onClose={closeFullscreen}
      >
        {fullscreenBody}
      </RichMediaFullscreenOverlay>
    </>
  );
}
