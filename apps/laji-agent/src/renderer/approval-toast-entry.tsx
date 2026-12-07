/**
 * 右下角审批通知窗。
 *
 * 内容与审批卡同源：`buildApprovalHarnessModel` 把审批还原成「动作 + 目标」
 * （运行 npm test / 修改 server.ts / server tool），所以「是什么事」永远和
 * 会话里的卡片一字不差，不另写一套文案。
 *
 * 版式只有四件东西：logo、一句问句、一句灰字、一排药丸按钮；和电脑授权
 * 弹层（monitor.swift）共用同一套尺寸，两处看起来是同一个产品。
 */

import { StrictMode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { buildApprovalHarnessModel } from "@laji/ui/approval-harness-model";
import { makeWebviewI18n, resolveWebviewLocale } from "@laji/ui/i18n";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";

import { translate } from "@laji/ui/i18n";

import type { ApprovalToastView } from "../shared/approval-toast";

import "./theme.css";
import "@laji/ui/ui-styles.css";
import "./approval-toast.css";

declare global {
  interface Window {
    lajiApprovalToast?: {
      onUpdate: (cb: (view: ApprovalToastView) => void) => void;
      decide: (choice: ApprovalChoice) => void;
      close: () => void;
      locate: () => void;
      resize: (height: number) => void;
    };
  }
}

const SEVERE = new Set(["high", "critical"]);

function useView(): ApprovalToastView | null {
  const [view, setView] = useState<ApprovalToastView | null>(null);
  useEffect(() => {
    window.lajiApprovalToast?.onUpdate(setView);
  }, []);
  return view;
}

/** 卡片明暗跟主窗：每收到一帧就对齐一次 `data-theme`（切主题后会生效）。 */
function useTheme(theme: "light" | "dark" | undefined): void {
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
  }, [theme]);
}

function ToastCard({ view }: { view: ApprovalToastView }) {
  const { item, queued } = view;
  const i18n = useMemo(() => makeWebviewI18n(resolveWebviewLocale(view.locale)), [view.locale]);
  const t = i18n.t;
  const [settled, setSettled] = useState<ApprovalChoice | null>(null);
  const lastCallId = useRef(item.callId);

  // 换上另一条时清掉灰态。
  useEffect(() => {
    if (lastCallId.current !== item.callId) {
      lastCallId.current = item.callId;
      setSettled(null);
    }
  }, [item.callId]);

  const request = item.kind === "approval" ? item : null;
  const prompt = item.kind === "approval" ? null : item;

  const approval = useMemo<ApprovalInfo | null>(
    () => request
      ? {
        callId: request.callId,
        toolName: request.toolName,
        argumentsJson: request.argumentsJson,
        reason: request.reason,
        preview: "",
        source: request.source,
        risk: request.risk,
        timeoutSecs: request.timeoutSecs,
        decision: "pending",
      }
      : null,
    [request],
  );

  const model = useMemo(() => (approval ? buildApprovalHarnessModel(approval, t) : null), [approval, t]);
  const quote = i18n.locale.startsWith("zh") ? ["「", "」"] : ["“", "”"];
  const action = model
    ? `${model.verb ? `${model.verb} ` : ""}${quote[0]}${model.name}${quote[1]}`
    : "";

  const inSession = item.sessionTitle ? t("approval.toast.inSession", { title: item.sessionTitle }) : null;
  const timeout = request?.timeoutSecs && request.timeoutSecs > 0
    ? translate(i18n.locale, "approval.timeoutHint", { minutes: Math.max(1, Math.round(request.timeoutSecs / 60)) })
    : null;

  // 审批：风险 / 超时 / 原因挤一行，卡上直接决策。
  // 提问 / 计划 / 模式切换：只讲清「什么事 + 去哪儿」，选项和编辑器都在主窗。
  let heading: string;
  let parts: Array<string | null>;
  if (item.kind === "approval") {
    const approvalItem = item;
    heading = settled
      ? `${settled === "deny" ? "✕" : "✓"} ${t(settled === "deny" ? "approval.denied" : "approval.allowed")}：${action}`
      : t("approval.toast.ask", { action });
    parts = [
      approvalItem.risk && SEVERE.has(approvalItem.risk) ? t("approval.risk.high") : null,
      timeout,
      approvalItem.reason?.trim() || inSession || t("approval.toast.fallbackWhy"),
    ];
  } else if (item.kind === "questions") {
    heading = item.headline;
    parts = [
      item.stepCount && item.stepCount > 1
        ? t("attention.toast.step", { i: item.stepIndex ?? 1, n: item.stepCount })
        : null,
      item.optionCount
        ? t(item.multiSelect ? "attention.toast.optionsMulti" : "attention.toast.options", { n: item.optionCount })
        : null,
      inSession,
    ];
  } else if (item.kind === "plan") {
    heading = t("attention.toast.plan");
    parts = [item.detail ?? null, inSession];
  } else {
    heading = t("attention.toast.modeSwitch", { mode: item.headline });
    parts = [item.detail ?? null, inSession];
  }
  if (queued > 0) parts.push(t("attention.toast.queued", { n: queued }));
  const desc = parts.filter(Boolean).join("　");

  const nextLabel = item.kind === "questions"
    ? t("attention.toast.goAnswer")
    : item.kind === "plan"
      ? t("attention.toast.goReview")
      : item.kind === "modeSwitch"
        ? t("attention.toast.goDecide")
        : "";

  const decide = (choice: ApprovalChoice) => {
    setSettled(choice);
    window.lajiApprovalToast?.decide(choice);
  };

  return (
    <div className="approval-toast-card" role="alertdialog">
      <div className="approval-toast-marks">
        <button
          type="button"
          className="approval-toast-x"
          title={t("approval.dock.locate.title")}
          aria-label={t("approval.dock.locate")}
          onClick={() => window.lajiApprovalToast?.locate()}
        >
          ↗
        </button>
        <button
          type="button"
          className="approval-toast-x"
          title={t("approval.dock.close.title")}
          aria-label={t("approval.dock.close")}
          onClick={() => window.lajiApprovalToast?.close()}
        >
          ✕
        </button>
      </div>

      <div className="approval-toast-head">
        <span className="approval-toast-mark" aria-hidden />
        <div className="approval-toast-text">
          <div className="approval-toast-title" title={heading}>
            {heading}
          </div>
          <div className="approval-toast-desc" title={desc}>
            {settled ? t("approval.toast.closing") : desc}
          </div>
        </div>
      </div>

      {request && settled ? null : request ? (
        <div className="approval-toast-actions">
          <button type="button" className="toast-btn" onClick={() => decide("deny")}>
            {t("approval.deny")}
          </button>
          <button
            type="button"
            className="toast-btn"
            title={t("approval.allowAll.title")}
            onClick={() => decide("allowAll")}
          >
            {t("approval.allowAllShort")}
          </button>
          <button type="button" className="toast-btn toast-btn--primary" onClick={() => decide("allow")}>
            {t("approval.allow")}
          </button>
        </div>
      ) : (
        // 提示类不在这里做决策：忽略只是收起卡片，处理都在主窗。
        <div className="approval-toast-actions">
          <button type="button" className="toast-btn" onClick={() => window.lajiApprovalToast?.close()}>
            {t("attention.toast.ignore")}
          </button>
          <button type="button" className="toast-btn toast-btn--primary" onClick={() => window.lajiApprovalToast?.locate()}>
            {nextLabel}
          </button>
        </div>
      )}
    </div>
  );
}

function Root() {
  const view = useView();
  const host = useRef<HTMLDivElement | null>(null);
  useTheme(view?.theme);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const report = () => {
      // 卡片自带 10px 外边距（给阴影留位），高度直接用量到的值，不再额外加透明边。
      const height = Math.ceil(el.getBoundingClientRect().height);
      if (height > 0) window.lajiApprovalToast?.resize(height);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);

  return (
    <div className="approval-toast-root" ref={host}>
      {view ? <ToastCard key={view.item.callId} view={view} /> : null}
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
