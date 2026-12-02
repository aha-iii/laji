// 「审查变更」弹框：把右侧变更面板里那份多文件 diff（`RunReviewView`）原样搬到
// 一个模态里 —— VS Code 在这里用多 diff 编辑器，桌面端既要面板版也要一个不抢
// 右侧面板不抢窗口、又能整屏比对时的弹框版（卡片上的「审查变更」）。
//
// 只换落点，不另起一套渲染：文件列表、折叠分区、Monaco diff、工具栏全部复用。

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useDialogDrag } from "../hooks/useDialogDrag";
import { useT } from "../i18n";
import { editorScheme } from "../monaco/setup";
import { RunReviewView } from "./RunReviewView";
import { registerRunReviewDialog, type RunReviewDialogData } from "./runReviewDialogBus";

interface Props {
  /** 弹框里点文件名：交给宿主按平时的方式打开（编辑器 / 差异）。 */
  onOpenFile?(path: string): void;
}

/** 整个窗口只有一个实例，挂在 App 根部（与 GlobalDiffDialog 并列）。 */
export function GlobalRunReviewDialog({ onOpenFile }: Props) {
  const [data, setData] = useState<RunReviewDialogData | null>(null);
  useEffect(() => registerRunReviewDialog(setData), []);
  return <RunReviewDialog data={data} onOpenFile={onOpenFile} onClose={() => setData(null)} />;
}

export function RunReviewDialog({
  data,
  onOpenFile,
  onClose,
}: {
  data: RunReviewDialogData | null;
  onOpenFile?(path: string): void;
  onClose(): void;
}) {
  const t = useT();
  const drag = useDialogDrag();

  useEffect(() => {
    if (data === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [data, onClose]);

  if (data === null) return null;
  // 单个文件：标题不写文件名、也不写「N 个文件」—— 文件名留给下面那个文件区块头，
  // 左侧文件列、上一/下一个文件同样去掉；其余（折叠分区、未更改行折叠、并排切换）与多文件完全一致。
  const single = data.files.length === 1 ? data.files[0] : undefined;
  const title = single ? t("review.title") : data.title;
  return (
    <div className="nd-overlay nd-overlay-center nd-reviewdlg-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-reviewdlg"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-diffdlg-head" {...drag}>
          <Icon name="diff" size={14} />
          <span className="nd-diffdlg-name">{title}</span>
          <div className="nd-diffdlg-right">
            <button
              type="button"
              className="icon-btn nd-push-close"
              aria-label={t("editor.closeTab")}
              title={t("editor.closeTab")}
              onClick={onClose}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
        </header>
        <div className="nd-reviewdlg-body">
          <RunReviewView
            files={data.files}
            theme={editorScheme()}
            onOpenFile={onOpenFile}
            singleFile={single !== undefined}
          />
        </div>
      </div>
    </div>
  );
}
