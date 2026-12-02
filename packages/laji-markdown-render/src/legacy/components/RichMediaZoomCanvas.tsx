import { TransformComponent, TransformWrapper } from "react-zoom-pan-pinch";
import type { ReactNode } from "react";

import { useMarkdownLabels } from "../../labels-context";

interface Props {
  children: ReactNode;
  /** 悬浮缩放工具条（−/倍率/＋/适应）；默认显示，图表全屏滚轮即可，关掉。 */
  toolbar?: boolean;
}

/** Pan / zoom surface for diagram and image fullscreen (react-zoom-pan-pinch). */
export function RichMediaZoomCanvas({ children, toolbar = true }: Props) {
  const labels = useMarkdownLabels();
  return (
    <TransformWrapper
      initialScale={1}
      minScale={0.15}
      maxScale={6}
      centerOnInit
      wheel={{ step: 0.12, smoothStep: 0.004 }}
      pinch={{ step: 5 }}
      doubleClick={{ mode: "reset" }}
      panning={{ velocityDisabled: true }}
    >
      {({ zoomIn, zoomOut, resetTransform, centerView }) => (
        <div className="rc-zoom-shell">
          {toolbar ? (
            <div className="rc-zoom-toolbar" role="toolbar" aria-label={labels.zoomToolbar}>
              <button type="button" className="rc-zoom-btn" title={labels.zoomOut} onClick={() => zoomOut()}>
                −
              </button>
              <button type="button" className="rc-zoom-btn rc-zoom-btn-wide" title={labels.zoomReset} onClick={() => resetTransform()}>
                {labels.zoomReset}
              </button>
              <button type="button" className="rc-zoom-btn" title={labels.zoomIn} onClick={() => zoomIn()}>
                +
              </button>
              <span className="rc-zoom-sep" aria-hidden />
              <button type="button" className="rc-zoom-btn rc-zoom-btn-wide" title={labels.zoomFit} onClick={() => centerView()}>
                {labels.zoomFit}
              </button>
            </div>
          ) : null}
          <TransformComponent wrapperClass="rc-zoom-wrapper" contentClass="rc-zoom-content">
            {children}
          </TransformComponent>
          <footer className="rc-zoom-hint">{labels.zoomHint}</footer>
        </div>
      )}
    </TransformWrapper>
  );
}
