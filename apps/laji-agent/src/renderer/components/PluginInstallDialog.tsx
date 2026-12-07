// 插件安装进度弹框 + 右下角卡片。
//
// 阶段状态全从主进程的 `pluginInstall` 事件来，界面不按时长编进度——装驱动要
// 1~3 分钟，画一条能走完的假进度条是在骗人。
//
// 两个出口：`—` 收成右下角常驻卡片（安装继续），`✕` 关掉这块界面（下载也在继续——
// 卡片上的「＋」仍在转圈，点它能把进度重新打开；只有装完 / 失败后 `✕` 才是真正收起）。

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { InstallDepState, InstallJob } from "../../shared/plugin-install-job";
import { useT } from "../i18n";

type T = ReturnType<typeof useT>;

/** 插件图标底色：与工坊卡片同一套色相算法，同一个插件到处同色。 */
function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function iconLetter(name: string): string {
  const parts = name.split(/[\s.-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (name[0] ?? "?").toUpperCase();
}

function depLabel(t: T, dep: InstallDepState): string {
  switch (dep.phase) {
    case "detect":
      return t("workshop.install.stepDetect", { label: dep.label });
    case "install":
      return t("workshop.install.stepInstall", { label: dep.label });
    case "verify":
      return t("workshop.install.stepVerify", { label: dep.label });
    case "ready":
      return t("workshop.install.stepReady", { label: dep.label });
    default:
      return t("workshop.install.stepDepFailed", { label: dep.label });
  }
}

/** 正在跑的那一项：状态行「正在进行：X」和卡片副标题都读它。 */
function activeStepName(t: T, job: InstallJob): string {
  const active = [...job.deps].reverse().find((d) => d.phase !== "ready" && d.phase !== "failed");
  return active !== undefined ? depLabel(t, active) : t("workshop.install.stepPackage");
}

function elapsedText(since: number, now: number): string {
  const total = Math.max(0, Math.floor((now - since) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** 还在跑就每秒走一次，装完停在最后的读数上。 */
function useElapsed(startedAt: number, running: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return elapsedText(startedAt, now);
}

interface DialogProps {
  job: InstallJob;
  /** `—`：收成右下角卡片，安装继续。 */
  onMinimize(): void;
  /** `✕`：关掉这块界面，安装继续（结束后不再自动弹回）。 */
  onClose(): void;
  onRestart(): void;
}

export function PluginInstallDialog(props: DialogProps) {
  const { job, onMinimize, onClose, onRestart } = props;
  const t = useT();
  const running = job.phase === "running";
  const finished = job.phase === "done";
  const failed = job.phase === "failed";
  const elapsed = useElapsed(job.startedAt, running);

  const status = finished
    ? t("workshop.install.statusDone")
    : failed
      ? t("workshop.install.statusFailed")
      : t("workshop.install.statusRunning", { step: activeStepName(t, job) });

  return (
    <div className="nd-overlay" onMouseDown={onMinimize}>
      <div
        className="nd-dialog nd-install-dialog"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-install-head">
          <div
            className="nd-skill-tile-icon lg"
            style={{ "--skill-h": String(hueOf(job.name)) } as CSSProperties}
          >
            {iconLetter(job.name)}
          </div>
          <div className="nd-install-headtext">
            <h2 className="nd-install-title" title={job.name}>
              {finished
                ? t("workshop.install.doneTitle", { name: job.name })
                : failed
                  ? t("workshop.install.failedTitle", { name: job.name })
                  : job.op === "enable"
                    ? t("workshop.install.enableTitle", { name: job.name })
                    : t("workshop.install.title", { name: job.name })}
            </h2>
          </div>
          <div className="nd-install-ctrls">
            {running ? (
              <button
                type="button"
                className="nd-install-btn"
                title={t("workshop.install.minimize")}
                aria-label={t("workshop.install.minimize")}
                onClick={onMinimize}
              >
                —
              </button>
            ) : null}
            <button
              type="button"
              className="nd-install-btn close"
              title={t("workshop.install.close")}
              aria-label={t("workshop.install.close")}
              onClick={onClose}
            >
              <Icon name="x" size={13} />
            </button>
          </div>
        </header>

        <div className="nd-install-body">
          {running ? (
            <div className="nd-install-sweep" aria-hidden="true">
              <i />
            </div>
          ) : null}

          <div className="nd-install-rowline">
            {running ? <span className="nd-spin sm" /> : finished ? <span>✓</span> : <span>!</span>}
            <span>{status}</span>
            <span className="elapsed">{elapsed}</span>
          </div>

          <ul className="nd-install-steps">
            <li className={`nd-install-step ${job.deps.length > 0 || finished ? "done" : running ? "running" : "done"}`}>
              <span className="nd-install-dot">{job.deps.length > 0 || finished ? "✓" : ""}</span>
              <span className="nd-install-step-body">{t("workshop.install.stepPackage")}</span>
            </li>
            {job.deps.map((dep) => {
              const state = dep.phase === "ready" ? "done" : dep.phase === "failed" ? "failed" : "running";
              return (
                <li key={dep.id} className={`nd-install-step ${state}`}>
                  <span className="nd-install-dot">{state === "running" ? "" : state === "done" ? "✓" : "!"}</span>
                  <span className="nd-install-step-body">
                    {depLabel(t, dep)}
                    {dep.detail !== undefined && dep.phase === "install" ? (
                      <span className="nd-install-log">{dep.detail}</span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>

          {failed && job.error !== undefined ? <p className="nd-install-error">{job.error}</p> : null}

          {finished && job.needsRestart === true ? (
            <div className="nd-install-foot">
              <button type="button" className="btn btn-primary btn-sm" onClick={onRestart}>
                {t("workshop.install.restart")}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface ToastProps {
  job: InstallJob;
  /** 卡片上的「查看进度」：把弹框重新拉出来。 */
  onExpand(): void;
  onRestart(): void;
  /** `✕`：关掉这张卡片，下载继续（工坊卡片上仍能看到它在装）。 */
  onDismiss(): void;
}

/**
 * 右下角卡片，三种语气：
 *
 * - `progress` 安装中（最小化后常驻，不自动关、不画倒计时——不知道要多久）；
 * - `ok` 装完，10 秒静默收；
 * - `bad` 失败，5 秒带倒计时，留时间读那行错误。
 *
 * 重新启用（`op: "enable"`）装完不报「已安装」——那由工坊原来的提示说。
 */
export function PluginInstallToast({ job, onExpand, onRestart, onDismiss }: ToastProps) {
  const t = useT();
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;

  const tone = job.phase === "running" ? "progress" : job.phase === "failed" ? "bad" : "ok";
  const silent = job.op === "enable" && tone === "ok";
  const ttl = tone === "progress" || silent ? 0 : tone === "bad" ? 5_000 : 10_000;

  useEffect(() => {
    if (ttl === 0) return;
    const timer = setTimeout(() => dismiss.current(), ttl);
    return () => clearTimeout(timer);
  }, [job.id, job.phase, job.op, ttl]);

  if (silent) return null;

  const title =
    tone === "progress"
      ? t(job.op === "enable" ? "workshop.install.toastPreparing" : "workshop.install.toastRunning", {
          name: job.name,
        })
      : tone === "bad"
        ? t("workshop.install.toastFailed", { name: job.name })
        : t("workshop.install.toastDone", { name: job.name });

  const sub =
    tone === "progress"
      ? activeStepName(t, job)
      : tone === "bad"
        ? (job.error ?? t("workshop.install.statusFailed"))
        : "";

  const act =
    tone === "progress"
      ? { label: t("workshop.install.expand"), run: onExpand }
      : tone === "ok" && job.needsRestart === true
        ? { label: t("workshop.install.restart"), run: onRestart }
        : null;

  return (
    <div className={`nd-install-toast ${tone}`} role="status" aria-live="polite">
      <span className="nd-install-toast-ico">
        {tone === "progress" ? <span className="nd-spin sm" /> : tone === "bad" ? "!" : "✓"}
      </span>
      <div className="nd-install-toast-main">
        <div className="nd-install-toast-title" title={title}>
          {title}
        </div>
        {sub !== "" ? <div className="nd-install-toast-sub">{sub}</div> : null}
        {act !== null ? (
          <div className="nd-install-toast-act">
            <button type="button" className="nd-install-toast-link" onClick={act.run}>
              {act.label}
            </button>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="nd-install-toast-x"
        title={t("workshop.install.close")}
        aria-label={t("workshop.install.close")}
        onClick={onDismiss}
      >
        <Icon name="x" size={12} />
      </button>
      {ttl > 0 ? <span className="nd-install-toast-bar" style={{ animationDuration: `${ttl}ms` }} /> : null}
    </div>
  );
}
