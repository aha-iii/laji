/**
 * 右下角审批通知窗。
 *
 * 内容与审批卡同源：`buildApprovalHarnessModel` 把审批还原成时间线那一行摘要
 * （Shell · 命令 / Write · 文件 / MCP · server tool），所以「是什么事」永远和
 * 会话里的卡片一字不差，不另写一套文案。
 */

import { StrictMode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { buildApprovalHarnessModel } from "@laji/ui/approval-harness-model";
import { HarnessStreamRow } from "@laji/ui/components/HarnessStreamRow";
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

function ToastCard({ view }: { view: ApprovalToastView }) {
  const { request, queued } = view;
  const i18n = useMemo(() => makeWebviewI18n(resolveWebviewLocale(view.locale)), [view.locale]);
  const t = i18n.t;
  const [settled, setSettled] = useState<ApprovalChoice | null>(null);
  const lastCallId = useRef(request.callId);

  // 换上另一条时清掉灰态。
  useEffect(() => {
    if (lastCallId.current !== request.callId) {
      lastCallId.current = request.callId;
      setSettled(null);
    }
  }, [request.callId]);

  const approval: ApprovalInfo = useMemo(
    () => ({
      callId: request.callId,
      toolName: request.toolName,
      argumentsJson: request.argumentsJson,
      reason: request.reason,
      preview: "",
      source: request.source,
      risk: request.risk,
      timeoutSecs: request.timeoutSecs,
      decision: "pending",
    }),
    [request],
  );

  const model = useMemo(() => buildApprovalHarnessModel(approval, t), [approval, t]);
  const severe = request.risk ? SEVERE.has(request.risk) : false;

  const decide = (choice: ApprovalChoice) => {
    setSettled(choice);
    window.lajiApprovalToast?.decide(choice);
  };

  return (
    <div className={`approval-toast-card${severe ? " approval-toast-card--severe" : ""}`} role="alertdialog">
      <header className="approval-toast-head">
        <span className="approval-toast-mark" aria-hidden>
          L
        </span>
        <span className="approval-toast-title">
          {t("approval.toastTitle")}
          {request.sessionTitle ? <em className="approval-toast-source">{request.sessionTitle}</em> : null}
        </span>
        <button
          type="button"
          className="approval-toast-x approval-toast-locate"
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
      </header>

      <div className="activity-stream approval-toast-stream">
        <HarnessStreamRow model={model} shimmerName={false} />
      </div>

      {request.reason ? <div className="approval-toast-reason">{request.reason}</div> : null}

      <div className="approval-toast-meta">
        {severe ? <span className="approval-toast-risk">{t("approval.risk.high")}</span> : null}
        {request.timeoutSecs && request.timeoutSecs > 0 ? (
          <span>{translate(i18n.locale, "approval.timeoutHint", { minutes: Math.max(1, Math.round(request.timeoutSecs / 60)) })}</span>
        ) : null}
        {queued > 0 ? <span>{t("approval.dock.more", { n: queued })}</span> : null}
      </div>

      <footer className="approval-toast-actions">
        {settled ? (
          <span className="approval-toast-settled">
            <span aria-hidden>{settled === "deny" ? "✕" : "✓"}</span>
            {t(settled === "deny" ? "approval.denied" : "approval.allowed")}
          </span>
        ) : (
          <>
            <button type="button" className="toast-btn toast-btn--primary" onClick={() => decide("allow")}>
              {t("approval.allow")}
            </button>
            <button type="button" className="toast-btn toast-btn--danger" onClick={() => decide("deny")}>
              {t("approval.deny")}
            </button>
            <button
              type="button"
              className="toast-btn toast-btn--ghost"
              title={t("approval.allowAll.title")}
              onClick={() => decide("allowAll")}
            >
              {t("approval.allowAll")}
            </button>
          </>
        )}
      </footer>
    </div>
  );
}

function Root() {
  const view = useView();
  const host = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const report = () => {
      const height = Math.ceil(el.getBoundingClientRect().height) + 24;
      if (height > 0) window.lajiApprovalToast?.resize(height);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);

  return (
    <div className="approval-toast-root" ref={host}>
      {view ? <ToastCard key={view.request.callId} view={view} /> : null}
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
