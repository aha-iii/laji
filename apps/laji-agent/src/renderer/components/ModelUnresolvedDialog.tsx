// 发送前门控的弹框：用户选中的模型在 daemon 里解析不出来时，只能本次切到 Auto 再发。
//
// 结构对齐 ConfirmDialog（`nd-overlay nd-overlay-center` + Esc 关闭 + 关闭按钮）；信息只留
// 标题与两颗按钮——不暴露内部 id，也不列候选。

import { useCallback, useEffect, useState } from "react";

import { AUTO_MODEL_ID } from "@laji/client-core/shared/model";
import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

export interface ModelUnresolvedDialogProps {
  /** 改用 Auto 发这条；调用方同时把 composer 的模型切过去。 */
  onPick(modelId: string): void;
  onClose(): void;
}

export function ModelUnresolvedDialog({ onPick, onClose }: ModelUnresolvedDialogProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  /** 一次性选择：id 由本组件给出，调用方不拼字符串。 */
  const pick = useCallback(
    (modelId: string) => {
      if (busy) return;
      setBusy(true);
      onPick(modelId);
    },
    [busy, onPick],
  );

  return (
    <div
      className="nd-overlay nd-overlay-center nd-confirm-overlay"
      onMouseDown={busy ? undefined : onClose}
    >
      <div
        className="nd-dialog nd-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="nd-model-gate-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-confirm-inner">
          <div className="nd-confirm-head">
            <h2 id="nd-model-gate-title">{t("composer.model.gate.title")}</h2>
            <button
              type="button"
              className="nd-confirm-close"
              disabled={busy}
              aria-label={t("common.cancel")}
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="nd-model-gate-actions">
            <button
              type="button"
              className="nd-confirm-btn nd-confirm-btn-primary"
              disabled={busy}
              onClick={() => pick(AUTO_MODEL_ID)}
            >
              {t("composer.model.gate.switchAuto")}
            </button>
            <button
              type="button"
              className="nd-confirm-btn nd-confirm-btn-cancel"
              disabled={busy}
              onClick={onClose}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
