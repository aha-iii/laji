import { useEffect, useRef, useState } from "react";

import { useI18n } from "../i18n";
import { Icon } from "./Icon";

export interface ForkSessionDialogProps {
  /** 主进程给的仓库判定：不是 git 工作区时「创建工作树」不可选。 */
  worktreeAvailable: boolean;
  onStart(opts: { worktree: boolean }): void;
  onClose(): void;
}

/**
 * 「从这里开分支」的入口选择。
 *
 * 共用工作空间与创建工作树的差别只在文件：两者的对话历史完全一样。默认落在共用那侧，
 * 因为多数分支只是想问个岔路，不该顺手多出一个 checkout。
 */
export function ForkSessionDialog({ worktreeAvailable, onStart, onClose }: ForkSessionDialogProps) {
  const { t } = useI18n();
  // 默认落在第一个选项（共用当前工作空间）：多数分叉只是想换个思路接着聊，
  // 单独开工作树是少数场景，不该成为默认，否则每次都要多按一下。
  const [worktree, setWorktree] = useState(false);
  const startRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    startRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const options: Array<{ id: string; picked: boolean; disabled: boolean; title: string; desc: string; pick(): void }> = [
    {
      id: "shared",
      picked: !worktree,
      disabled: false,
      title: t("fork.dialog.shared"),
      desc: t("fork.dialog.sharedDesc"),
      pick: () => setWorktree(false),
    },
    {
      id: "worktree",
      picked: worktree,
      disabled: !worktreeAvailable,
      title: t("fork.dialog.worktree"),
      desc: worktreeAvailable ? t("fork.dialog.worktreeDesc") : t("fork.dialog.worktreeUnavailable"),
      pick: () => setWorktree(true),
    },
  ];

  return (
    <div className="na-confirm-overlay" role="presentation" onMouseDown={onClose}>
      <div
        className="na-confirm-dialog na-fork-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="na-fork-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="na-confirm-inner">
          <div className="na-confirm-head">
            <h2 id="na-fork-title">{t("fork.dialog.title")}</h2>
            <button
              type="button"
              className="na-confirm-close"
              aria-label={t("common.cancel")}
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
          <p className="na-confirm-body">{t("fork.dialog.lead")}</p>
          <div className="na-fork-options" role="radiogroup" aria-labelledby="na-fork-title">
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={option.picked}
                disabled={option.disabled}
                className={`na-fork-option${option.picked ? " is-picked" : ""}`}
                onClick={option.pick}
              >
                <span className="na-fork-option-mark" aria-hidden="true" />
                <span className="na-fork-option-text">
                  <span className="na-fork-option-title">{option.title}</span>
                  <span className="na-fork-option-desc">{option.desc}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="na-confirm-actions">
            <button type="button" className="na-confirm-btn na-confirm-btn-cancel" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button
              ref={startRef}
              type="button"
              className="na-confirm-btn na-confirm-btn-primary"
              onClick={() => onStart({ worktree })}
            >
              {t("fork.dialog.start")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
