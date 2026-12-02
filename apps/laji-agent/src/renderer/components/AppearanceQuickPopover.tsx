// 顶栏「外观」快切弹层：字号 / 正文字重 / 指针形态。与皮肤弹层互斥，同样锚在
// 右上窗控左侧、chrome 下方。三项都写 DesktopSettings（走 settings:set 同一条链路）：
// 字号与字重经 apply-typography 落到 CSS 变量，指针经 App.tsx 的 html dataset 生效。
//
// 拖动滑杆不落盘：`onPreview` 直接改 CSS 变量（当帧见效、零 IPC），停手 160ms 或抬手
// 才提交一次；提交走 silent 保存，不弹「已保存」。

import { useEffect, useRef, useState } from "react";

import { CURSOR_SKIN_ENABLED, type CursorSkin, type DesktopSettings, type TextWeight } from "../../shared/settings";
import { UI_FONT_SIZES, type UiFontSizeId } from "../../shared/typography";
import { useT } from "../i18n";

interface Props {
  settings: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  /** 只预览不落盘：拖动途中把新值直接写到 CSS 变量。 */
  onPreview?(patch: Partial<DesktopSettings>): void;
  onOpenSettings(): void;
  onClose(): void;
}

const WEIGHT_CHOICES: readonly TextWeight[] = ["normal", "bold"];
const CURSOR_CHOICES: readonly CursorSkin[] = ["system", "laji"];
const COMMIT_DELAY_MS = 160;

export function AppearanceQuickPopover({ settings, onCommit, onPreview, onOpenSettings, onClose }: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  // 拖动途中不回读 settings（要等 IPC 回包），本地先记住目标档位，滑杆才跟手。
  const pendingRef = useRef<UiFontSizeId | null>(null);
  const [pending, setPending] = useState<UiFontSizeId | null>(null);
  const currentSize = pending ?? settings.uiFontSize;
  const sizeIndex = Math.max(
    0,
    UI_FONT_SIZES.findIndex((s) => s.id === currentSize),
  );
  // 卸载收尾要用的最新回调，避免把 onCommit 放进 effect 依赖。
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  const cancelTimer = () => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  /** 抬手 / 方向键松手 / 失焦 / 关闭：把还在防抖尾巴里的档位立刻落盘，不丢最后一格。 */
  const flushSize = () => {
    const id = pendingRef.current;
    if (id === null) return;
    pendingRef.current = null;
    cancelTimer();
    commitRef.current({ uiFontSize: id });
  };

  const pickSize = (id: UiFontSizeId) => {
    setPending(id);
    pendingRef.current = id;
    onPreview?.({ uiFontSize: id });
    cancelTimer();
    timerRef.current = window.setTimeout(flushSize, COMMIT_DELAY_MS);
  };

  useEffect(() => () => {
    cancelTimer();
    flushSize();
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      // 点外观按钮不关：按钮自己负责 toggle，避免「先关再开」闪烁。
      if ((e.target as HTMLElement).closest?.(".nd-chrome-appearance")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  return (
    <div className="nd-skinpop nd-appearpop" ref={rootRef} role="dialog" aria-label={t("appearance.popover.title")}>
      <h4>{t("appearance.popover.title")}</h4>

      <div className="row">
        <span className="lab">{t("appearance.fontSize")}</span>
        <span className="size">
          <input
            type="range"
            min={0}
            max={UI_FONT_SIZES.length - 1}
            step={1}
            value={sizeIndex}
            aria-label={t("appearance.fontSize")}
            onChange={(e) => {
              const next = UI_FONT_SIZES[Number(e.target.value)];
              if (next) pickSize(next.id);
            }}
            onPointerUp={flushSize}
            onKeyUp={flushSize}
            onBlur={flushSize}
          />
          <output>{UI_FONT_SIZES[sizeIndex]?.px ?? ""}</output>
        </span>
      </div>

      <div className="row">
        <span className="lab">{t("appearance.weight")}</span>
        <span className="seg" role="group" aria-label={t("appearance.weight")}>
          {WEIGHT_CHOICES.map((id) => (
            <button
              key={id}
              type="button"
              className={`w-${id}${settings.textWeight === id ? " active" : ""}`}
              aria-pressed={settings.textWeight === id}
              onClick={() => onCommit({ textWeight: id })}
            >
              {t(id === "bold" ? "appearance.weight.bold" : "appearance.weight.normal")}
            </button>
          ))}
        </span>
      </div>

      {/* 指针设置暂时关掉（CURSOR_SKIN_ENABLED），代码保留以便随时开回。 */}
      {CURSOR_SKIN_ENABLED ? (
        <>
          <div className="row">
            <span className="lab">{t("appearance.cursor")}</span>
            <span className="curprevs" role="group" aria-label={t("appearance.cursor")}>
              {CURSOR_CHOICES.map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`curprev curprev--${id}${settings.cursorSkin === id ? " active" : ""}`}
                  aria-pressed={settings.cursorSkin === id}
                  onClick={() => onCommit({ cursorSkin: id })}
                >
                  {id === "laji" ? <CursorHandGlyph /> : <CursorArrowGlyph />}
                  {t(id === "laji" ? "appearance.cursor.laji" : "appearance.cursor.system")}
                </button>
              ))}
            </span>
          </div>
        </>
      ) : null}

      <button type="button" className="more" onClick={onOpenSettings}>
        {t("appearance.popover.more")}
      </button>
    </div>
  );
}

/** 与 CSS 里的 --laji-cur-arrow 同形，用于预览块左侧小图标。 */
function CursorArrowGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" />
    </svg>
  );
}

function CursorHandGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 11V6a2 2 0 0 0-4 0v5" />
      <path d="M14 10V4a2 2 0 0 0-4 0v6" />
      <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
}
