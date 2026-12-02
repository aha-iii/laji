// Help → 检查更新：弹窗只做「检查 + 告知 + 触发下载」。
// 进度仍归侧栏 .nd-update-bar（同一份 UpdaterStatus），这里只镜像状态，
// 不在弹窗里再放一套进度条数据源，也不重复「重启并安装」的二次确认（走 App 的 installUpdate）。

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { UpdaterStatus } from "../../shared/desktop-messages";
import { useT } from "../i18n";

export interface CheckUpdateDialogProps {
  /** `app:info` 的 version；更新器未启用时也要能显示出「当前版本」。 */
  currentVersion: string;
  /** 主进程推送的更新状态；首帧之前为 null。 */
  updater: UpdaterStatus | null;
  onCheck(): Promise<UpdaterStatus>;
  onDownload(): void;
  onInstall(): void;
  onClose(): void;
}

type View = "checking" | "latest" | "available" | "downloading" | "ready" | "error" | "disabled";

/** UpdaterStatus → 弹窗视图；`none` 是「检查过、没有新版本」，`disabled` 是根本没有更新源。 */
function viewOf(updater: UpdaterStatus | null): View {
  switch (updater?.state) {
    case "none":
      return "latest";
    case "available":
      return "available";
    case "downloading":
      return "downloading";
    case "downloaded":
      return "ready";
    case "error":
      return "error";
    case "disabled":
      return "disabled";
    default:
      return "checking";
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit > 0 && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function CheckUpdateDialog({ currentVersion, updater, onCheck, onDownload, onInstall, onClose }: CheckUpdateDialogProps) {
  const t = useT();
  const closeRef = useRef<HTMLButtonElement>(null);
  /** `check()` 的返回值：推送丢失（初始化早于窗口订阅）时用它把弹窗拉出「检查中」。 */
  const [fallback, setFallback] = useState<UpdaterStatus | null>(null);
  /** 既没有推送也没有返回值时置位，避免永远转圈。 */
  const [stalled, setStalled] = useState(false);
  /**
   * 打开弹窗必然会再查一次，而主进程 `check()` 先推 `{ state: "checking" }`：直接照它画界面就是
   * 「已是最新」→「检查中」→「已是最新」跳个来回，肉眼看就是闪一下。所以：
   * 1. 已经拿到的确定结论先记下来，检查中的头 260ms 继续显示它；
   * 2. 超过 260ms 还没回来才真的切到「检查中」，秒回时这个中间态根本不出现。
   * `error` 不算结论 —— 点「重试」要能立刻回到检查中。
   */
  const liveStatus = updater ?? fallback;
  const liveChecking = liveStatus?.state === "checking";
  const [slowCheck, setSlowCheck] = useState(false);
  const [settled, setSettled] = useState<UpdaterStatus | null>(null);
  useEffect(() => {
    if (liveStatus === null || liveChecking) return;
    setSettled(liveStatus.state === "error" ? null : liveStatus);
  }, [liveStatus, liveChecking]);
  useEffect(() => {
    if (!liveChecking) {
      setSlowCheck(false);
      return;
    }
    const id = window.setTimeout(() => setSlowCheck(true), 260);
    return () => window.clearTimeout(id);
  }, [liveChecking]);
  const status = liveChecking && !slowCheck && settled !== null ? settled : liveStatus;
  const view: View = status !== null ? viewOf(status) : stalled ? "error" : "checking";
  const newVersion = status && "version" in status ? status.version : null;

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // 打开即查一次：只在「还没有结果」时触发，避免把正在下载/已就绪的状态拽回 available。
  const updaterRef = useRef(updater);
  updaterRef.current = updater;
  const runCheck = useCallback(() => {
    setStalled(false);
    onCheck()
      .then((next) => setFallback(next))
      .catch(() => setStalled(true));
  }, [onCheck]);
  const runCheckRef = useRef(runCheck);
  runCheckRef.current = runCheck;
  useEffect(() => {
    const state = updaterRef.current?.state;
    if (state === undefined || state === "none" || state === "checking") runCheckRef.current();
  }, []);
  // 主进程没给任何状态（或者进程卡住）：8s 后转「检查更新失败」，让用户能重试/关掉。
  useEffect(() => {
    if (status !== null) return;
    const id = window.setTimeout(() => setStalled(true), 8000);
    return () => window.clearTimeout(id);
  }, [status]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const close = useCallback(() => onClose(), [onClose]);

  // 主进程把原因写成英文技术串（给日志看的）。弹窗只给一句中文结论，不展示原文。
  const rawReason = status?.state === "disabled" ? status.reason : "";
  const reasonLc = rawReason.toLowerCase();
  const disabledText =
    rawReason === ""
      ? ""
      : reasonLc.includes("no update feed")
        ? t("help.checkUpdate.reason.noFeed")
        : reasonLc.includes("placeholder")
          ? t("help.checkUpdate.reason.placeholder")
          : reasonLc.includes("not an absolute")
            ? t("help.checkUpdate.reason.badFeed")
            : reasonLc.includes("development build")
              ? t("help.checkUpdate.reason.dev")
              : t("help.checkUpdate.reason.unknown");

  const title =
    view === "available"
      ? t("help.checkUpdate.title.available", { version: newVersion ?? "" })
      : view === "downloading"
        ? t("help.checkUpdate.title.downloading", { version: newVersion ?? "" })
        : view === "ready"
          ? t("help.checkUpdate.title.ready", { version: newVersion ?? "" })
          : view === "latest"
            ? t("help.checkUpdate.title.latest")
            : view === "error"
              ? t("help.checkUpdate.title.error")
              : view === "disabled"
                ? t("help.checkUpdate.title.disabled")
                : t("help.checkUpdate.title.checking");

  return (
    <div className="nd-overlay nd-overlay-center nd-confirm-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-checkupd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="nd-checkupd-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-checkupd-inner">
          <div className="nd-confirm-head">
            <h2 id="nd-checkupd-title">{title}</h2>
            <button
              ref={closeRef}
              type="button"
              className="nd-confirm-close"
              aria-label={t("help.checkUpdate.close")}
              onClick={close}
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          <div className="nd-checkupd-body">
            {newVersion && (view === "available" || view === "downloading" || view === "ready") ? (
              <div className="nd-checkupd-cmp">
                <code className="from">{currentVersion}</code>
                <span aria-hidden="true">→</span>
                <code className="to">{newVersion}</code>
              </div>
            ) : (
              <div className="nd-checkupd-ver">
                <span>{t("help.checkUpdate.currentLabel")}</span>
                <code>{currentVersion}</code>
              </div>
            )}

            {view === "checking" ? (
              <div className="nd-checkupd-hint">
                <span className="nd-checkupd-spinner" aria-hidden="true" />
                {t("help.checkUpdate.checkingHint")}
              </div>
            ) : null}

            {view === "available" ? (
              <div className="nd-checkupd-hint">
                {import.meta.env.DEV
                  ? t("help.checkUpdate.devAvailableHint")
                  : status && "totalBytes" in status && status.totalBytes
                    ? t("help.checkUpdate.availableMeta", { size: formatSize(status.totalBytes) })
                    : t("help.checkUpdate.availableHint")}
              </div>
            ) : null}

            {view === "downloading" && status?.state === "downloading" ? (
              <div className="nd-checkupd-progress">
                <div className="nd-checkupd-row">
                  <span className="nd-checkupd-track">
                    <i style={{ width: `${status.percent}%` }} />
                  </span>
                  <em>{status.percent}%</em>
                </div>
                <div className="nd-checkupd-meta">
                  {formatSize(status.transferred)} / {formatSize(status.total)} ·{" "}
                  {formatSize(status.bytesPerSecond)}/s
                </div>
              </div>
            ) : null}

            {view === "ready" ? <div className="nd-checkupd-hint">{t("help.checkUpdate.readyHint")}</div> : null}

            {view === "error" ? (
              <div className="nd-checkupd-error">
                {status?.state === "error" ? status.detail : t("help.checkUpdate.unknownHint")}
              </div>
            ) : null}

            {view === "disabled" && status?.state === "disabled" ? (
              <div className="nd-checkupd-hint">{disabledText}</div>
            ) : null}
          </div>

          <div className="nd-checkupd-actions">
            {view === "available" ? (
              import.meta.env.DEV ? (
                <button type="button" className="nd-checkupd-primary" onClick={close}>
                  {t("help.checkUpdate.ok")}
                </button>
              ) : (
                <button type="button" className="nd-checkupd-primary" onClick={onDownload}>
                  {t("help.checkUpdate.download")}
                </button>
              )
            ) : view === "ready" ? (
              <button type="button" className="nd-checkupd-primary" onClick={onInstall}>
                {t("help.checkUpdate.install")}
              </button>
            ) : view === "error" ? (
              <button type="button" className="nd-checkupd-primary" onClick={runCheck}>
                {t("help.checkUpdate.retry")}
              </button>
            ) : view === "downloading" ? (
              <button type="button" className="nd-checkupd-primary" disabled>
                {t("help.checkUpdate.downloading")}
              </button>
            ) : view === "checking" ? (
              <button type="button" className="nd-checkupd-primary" disabled>
                {t("help.checkUpdate.checking")}
              </button>
            ) : (
              <button type="button" className="nd-checkupd-primary" onClick={close}>
                {t("help.checkUpdate.ok")}
              </button>
            )}

            {view === "available" || view === "ready" || view === "downloading" || view === "error" || view === "checking" ? (
              <button type="button" className="nd-checkupd-secondary" onClick={close}>
                {view === "downloading" ? t("help.checkUpdate.background") : view === "checking" ? t("help.checkUpdate.close") : t("help.checkUpdate.later")}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
