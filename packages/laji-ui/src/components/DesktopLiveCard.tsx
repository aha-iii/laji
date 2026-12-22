import { useLiveElapsed } from "../use-live-elapsed";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ToolItem } from "@laji/client-core/shared/model";

import { desktopSummary } from "../desktop-summary";
import { useI18n } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  tool: ToolItem;
  live: boolean;
  failed: boolean;
  elapsedMs: number;
  runId?: string;
  onApprove?: (runId: string, callId: string, choice: ApprovalChoice) => void;
}

interface ParsedDesktopArgs {
  app?: string;
  goal?: string;
  op?: string;
  action?: string;
  url?: string;
}

interface ParsedDesktopOutput {
  status?: string;
  summary?: string;
  app?: string;
  extracted: Array<{ key: string; value: string }>;
  rounds?: number;
}

const APP_DISPLAY_MAP: Record<string, string> = {
  "com.tencent.weworkmac": "企业微信",
  "wxwork": "企业微信",
  "wework": "企业微信",
  "com.tencent.xinwechat": "微信",
  "wechat": "微信",
  "com.google.chrome": "Chrome",
  "google chrome": "Chrome",
  "chrome": "Chrome",
  "com.microsoft.edgemac": "Edge",
  "msedge": "Edge",
  "microsoft edge": "Edge",
  "com.apple.safari": "Safari",
  "safari": "Safari",
  "com.apple.finder": "访达",
  "finder": "访达",
  "com.apple.mail": "邮件",
  "com.tinyspeck.slackmacgap": "Slack",
  "slack": "Slack",
  "com.t3tools.t3code": "T3 Code",
  "com.alibaba.dingtalkmac": "钉钉",
  "dingtalk": "钉钉",
  "com.electron.lark": "飞书",
  "feishu": "飞书",
  "lark": "飞书",
};

// Only strictly unambiguous universal keys are localized; everything else renders verbatim.
const FACT_KEY_LABEL: Record<string, string> = {
  email: "邮箱",
  mail: "邮箱",
  phone: "电话",
  mobile: "手机",
  url: "链接",
};

export function friendlyAppName(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase().replace(/\.exe$/i, "").replace(/\.app$/i, "");
  if (APP_DISPLAY_MAP[lower]) return APP_DISPLAY_MAP[lower]!;
  // For reverse-DNS bundle IDs like `com.vendor.AppName`, take the last segment.
  if (/^[a-z0-9-]+\.[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(trimmed)) {
    const seg = trimmed.split(".").pop() ?? trimmed;
    const segLower = seg.toLowerCase();
    if (APP_DISPLAY_MAP[segLower]) return APP_DISPLAY_MAP[segLower]!;
    return seg;
  }
  return trimmed;
}

function inferAppTrail(primaryApp: string, goal: string | undefined, steps: readonly string[]): string[] {
  const trail: string[] = [];
  const pushUnique = (name: string) => {
    const clean = friendlyAppName(name);
    if (clean && !trail.includes(clean)) trail.push(clean);
  };
  if (primaryApp) pushUnique(primaryApp);

  const combined = `${goal ?? ""} ${steps.join(" ")}`;
  const mentions: Array<[RegExp, string]> = [
    [/企业微信|wework|wxwork/i, "企业微信"],
    [/chrome|gmail|mail\.google\.com/i, "Chrome"],
    [/\bedge\b|msedge/i, "Edge"],
    [/safari/i, "Safari"],
    [/\b微信\b|wechat/i, "微信"],
    [/slack/i, "Slack"],
    [/飞书|lark|feishu/i, "飞书"],
    [/钉钉|dingtalk/i, "钉钉"],
  ];
  for (const [re, label] of mentions) {
    if (re.test(combined)) pushUnique(label);
    if (trail.length >= 3) break;
  }
  return trail.length > 0 ? trail : ["桌面操作"];
}

function parseDesktopArgs(raw: string): ParsedDesktopArgs {
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return {};
    const rec = obj as Record<string, unknown>;
    return {
      app: typeof rec.app === "string" ? rec.app.trim() : undefined,
      goal: typeof rec.goal === "string" ? rec.goal.trim() : undefined,
      op: typeof rec.op === "string" ? rec.op.trim() : undefined,
      action: typeof rec.action === "string" ? rec.action.trim() : undefined,
      url: typeof rec.url === "string" ? rec.url.trim() : undefined,
    };
  } catch {
    return {};
  }
}

/** Translate internal driver error codes into calm, human-readable product language. */
export function humanizeDesktopText(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (/target_not_frontmost|window is not foreground|目标应用未进入前台/i.test(s)) {
    return "目标窗口未处于前台，已暂停操作以防误点";
  }
  if (/目标窗口暂不可见/i.test(s)) {
    return "目标窗口暂不可见，请确认窗口未最小化后重试";
  }
  if (/stale_control|stale window/i.test(s)) {
    return "界面控件已刷新，正在重新识别窗口元素";
  }
  if (/coordinates outside/i.test(s)) {
    return "目标位置超出当前窗口范围，正在重新校准坐标";
  }
  if (/E_REOBSERVE/i.test(s)) {
    return "检测到界面变化，正在重新观察";
  }
  if (/E_INTERRUPTED/i.test(s)) {
    return "检测到你已接管或中断，已停止当前动作";
  }
  if (/blank or protected window/i.test(s)) {
    return "当前窗口暂未渲染完成，改用控件结构读取";
  }
  if (/tool timed out/i.test(s)) {
    return "本轮桌面任务耗时较长已暂停，可随时继续";
  }
  // Replace raw bundle IDs inside progress lines (e.g. "打开 / 切到 com.tencent.WeWorkMac")
  const cleaned = s
    .replace(/\bcom\.[a-z0-9_.-]+\b/gi, (m) => friendlyAppName(m))
    .replace(/\bvia=(cursor|ax|uia)\b/gi, "")
    .replace(/\bpid=\d+\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned;
}

function parseDesktopOutput(raw: string): ParsedDesktopOutput {
  const trimmed = raw.trim();
  if (!trimmed) return { extracted: [] };
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const rec = obj as Record<string, unknown>;
      const status = typeof rec.desktop_status === "string" ? rec.desktop_status : undefined;
      const msg =
        (typeof rec.summary === "string" && rec.summary.trim()) ||
        (typeof rec.message === "string" && rec.message.trim()) ||
        (typeof rec.question === "string" && rec.question.trim()) ||
        (typeof rec.reason === "string" && rec.reason.trim()) ||
        (typeof rec.error === "string" && rec.error.trim()) ||
        "";
      const app = typeof rec.app === "string" ? rec.app.trim() : undefined;
      const extracted: Array<{ key: string; value: string }> = [];
      if (rec.extracted && typeof rec.extracted === "object" && !Array.isArray(rec.extracted)) {
        for (const [k, v] of Object.entries(rec.extracted as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) {
            const label = FACT_KEY_LABEL[k.toLowerCase()] ?? k;
            extracted.push({ key: label, value: v.trim() });
          }
        }
      }
      const rounds = Array.isArray(rec.samples) ? rec.samples.length : undefined;
      return {
        status,
        summary: msg ? humanizeDesktopText(msg) : undefined,
        app,
        extracted,
        rounds,
      };
    }
  } catch {
    // plain text output
  }
  const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0) ?? trimmed;
  return {
    summary: humanizeDesktopText(firstLine.slice(0, 180)),
    extracted: [],
  };
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function DesktopElapsed({ startedAt, initial }: { startedAt: number; initial: number }) {
  const elapsed = useLiveElapsed(startedAt, initial);
  return elapsed >= 1000 ? <span className="desktop-live-time">{formatDuration(elapsed)}</span> : null;
}

type CardTone = "live" | "ok" | "warn" | "error" | "muted";

function resolveOutcomeMeta(
  live: boolean,
  failed: boolean,
  status: string | undefined,
  t: ReturnType<typeof useI18n>["t"],
): { tone: CardTone; badge: string } {
  if (live) return { tone: "live", badge: "操作中" };
  switch (status) {
    case "needs_input":
      return { tone: "warn", badge: "等你确认" };
    case "blocked":
      return { tone: "error", badge: t("desktop.blocked") };
    case "budget_exhausted":
      return { tone: "warn", badge: t("desktop.limit") };
    case "paused":
      return { tone: "warn", badge: t("desktop.paused") };
    case "stopped":
      return { tone: "muted", badge: t("desktop.stopped") };
    case "failed":
      return { tone: "error", badge: t("desktop.failed") };
    default:
      if (failed) return { tone: "error", badge: t("desktop.failed") };
      return { tone: "ok", badge: t("status.completed") };
  }
}

export function DesktopLiveCard({ tool, live, failed, elapsedMs, runId, onApprove }: Props) {
  const { t } = useI18n();
  const railRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef<boolean>(true);
  const [scrollEdges, setScrollEdges] = useState<{ top: boolean; bottom: boolean }>({
    top: false,
    bottom: false,
  });

  const approvalPending = tool.state === "awaiting" || tool.approval?.decision === "pending";
  const args = parseDesktopArgs(tool.argumentsJson);
  const parsedOut = live || approvalPending
    ? { extracted: [] as Array<{ key: string; value: string }> }
    : parseDesktopOutput(tool.output);
  const summaryMeta = desktopSummary(tool.toolName, tool.argumentsJson, t);
  const { tone, badge } = approvalPending
    ? { tone: "warn" as CardTone, badge: "等待允许" }
    : resolveOutcomeMeta(live, failed, parsedOut.status, t);

  const stepHistory = useMemo(() => {
    const raw =
      tool.progressSteps && tool.progressSteps.length > 0
        ? tool.progressSteps
        : tool.progressDetail
          ? [tool.progressDetail]
          : [];
    const out: string[] = [];
    for (const entry of raw) {
      const cleaned = humanizeDesktopText(entry);
      if (cleaned && out[out.length - 1] !== cleaned) {
        out.push(cleaned);
      }
    }
    return out;
  }, [tool.progressSteps, tool.progressDetail]);

  const [open, setOpen] = useState<boolean>(true);

  const updateScrollEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
    stickToBottomRef.current = distanceFromBottom <= 24;
    const top = el.scrollTop > 2;
    const bottom = distanceFromBottom > 2;
    setScrollEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  useEffect(() => {
    if (!open) return;
    const el = railRef.current;
    if (!el) return;
    if (live && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    updateScrollEdges();
  }, [stepHistory.length, live, open, updateScrollEdges]);

  const hasDetails =
    approvalPending ||
    live ||
    stepHistory.length > 0 ||
    parsedOut.extracted.length > 0 ||
    ((tone === "warn" || tone === "error") && Boolean(parsedOut.summary));

  // Auto-expanded while live or when action requires user attention; compact on clean completion if no steps/facts.
  const primaryApp = friendlyAppName(args.app || parsedOut.app || summaryMeta?.label);
  const appTrail = inferAppTrail(primaryApp, args.goal, stepHistory);
  const durationMs = live ? elapsedMs : Math.max(0, tool.durationMs || 0);

  if (approvalPending) {
    const callId = tool.approval?.callId ?? tool.callId;
    const targets = appTrail.filter((n) => n !== "桌面操作" && n !== "电脑操作");
    const targetLabel = targets.length > 0 ? targets.join("、") : "当前桌面";
    return (
      <div className="activity-stream-line desktop-live-wrap">
        <div className="desktop-live-card desktop-live-card--warn">
          <div className="desktop-live-inner">
            <div className="desktop-live-head">
              <div className="desktop-live-head-left">
                <Icon name="monitor" size={14} className="desktop-live-head-icon" />
                <div className="desktop-live-crumb">
                  {appTrail.map((name, i) => (
                    <span key={`${i}-${name}`} className="desktop-live-crumb-item">
                      {i > 0 ? <span className="desktop-live-crumb-sep">›</span> : null}
                      <span className="desktop-live-app">{name}</span>
                    </span>
                  ))}
                </div>
                <span className="desktop-live-badge desktop-live-badge--warn">等待允许</span>
              </div>
            </div>
            <div className="desktop-live-ask-text">
              允许使用 Computer Use 操作「{targetLabel}」？
            </div>
            {runId && onApprove ? (
              <div className="desktop-live-ask-actions">
                <button
                  type="button"
                  className="desktop-live-ask-btn is-primary"
                  onClick={() => onApprove(runId, callId, "allow")}
                >
                  允许一次
                </button>
                <button
                  type="button"
                  className="desktop-live-ask-btn"
                  onClick={() => onApprove(runId, callId, "allowAll")}
                >
                  总是允许
                </button>
                <button
                  type="button"
                  className="desktop-live-ask-btn is-ghost"
                  onClick={() => onApprove(runId, callId, "deny")}
                >
                  拒绝
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const isCompactAction =
    !args.goal &&
    args.op !== "run" &&
    !live &&
    !failed &&
    !parsedOut.status &&
    stepHistory.length === 0 &&
    parsedOut.extracted.length === 0;

  if (isCompactAction) {
    const detail =
      args.url
        ? `打开 ${args.url}`
        : summaryMeta?.detail && summaryMeta.detail !== primaryApp
          ? summaryMeta.detail
          : "";
    return (
      <div className="activity-stream-line desktop-live-wrap">
        <div className="desktop-live-pill">
          <Icon name="monitor" size={13} className="desktop-live-head-icon" />
          <span className="desktop-live-pill-app">{primaryApp || t("desktop.title")}</span>
          {detail ? <span className="desktop-live-pill-detail">{detail}</span> : null}
          {durationMs >= 1000 ? (
            <span className="desktop-live-pill-time">{formatDuration(durationMs)}</span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="activity-stream-line desktop-live-wrap">
      <div className={`desktop-live-card desktop-live-card--${tone}`}>
        {live ? <div className="desktop-live-shimmer" aria-hidden /> : null}

        <div className="desktop-live-inner">
          {/* Header: monitor icon + app breadcrumb + status pill | time + toggle */}
          <div className="desktop-live-head">
            <div className="desktop-live-head-left">
              <Icon name="monitor" size={14} className="desktop-live-head-icon" />
              <div className="desktop-live-crumb">
                {appTrail.map((name, i) => (
                  <span key={`${i}-${name}`} className="desktop-live-crumb-item">
                    {i > 0 ? <span className="desktop-live-crumb-sep">›</span> : null}
                    <span className="desktop-live-app">{name}</span>
                  </span>
                ))}
              </div>
              <span className={`desktop-live-badge desktop-live-badge--${tone}`}>{badge}</span>
            </div>

            <div className="desktop-live-head-right">
              {live ? (
                <DesktopElapsed startedAt={tool.startedAtMs} initial={elapsedMs} />
              ) : durationMs >= 1000 ? (
                <span className="desktop-live-time">{formatDuration(durationMs)}</span>
              ) : null}
              {hasDetails ? (
                <button
                  type="button"
                  className="desktop-live-toggle"
                  onClick={() => setOpen((v) => !v)}
                >
                  {open ? "收起" : "展开"}
                </button>
              ) : null}
            </div>
          </div>

          {open && hasDetails ? (
            <div className="desktop-live-body">
              {/* Vertical linear timeline rail */}
              {live || stepHistory.length > 0 ? (
                <div
                  className={`desktop-live-rail${scrollEdges.top ? " has-scroll-top" : ""}${scrollEdges.bottom ? " has-scroll-bottom" : ""}`}
                  ref={railRef}
                  onScroll={updateScrollEdges}
                >
                  <div className="desktop-live-rail-track">
                    {stepHistory.length > 1 ? (
                      <div className="desktop-live-rail-line" aria-hidden />
                    ) : null}
                    {stepHistory.length > 0 ? (
                      stepHistory.map((step, idx) => {
                        const isCurrent = live && idx === stepHistory.length - 1;
                        return (
                          <div
                            key={`${idx}-${step}`}
                            className={`desktop-live-node${isCurrent ? " is-current" : " is-done"}`}
                          >
                            <span className="desktop-live-node-dot" aria-hidden>
                              <span className="desktop-live-node-core" />
                            </span>
                            <span className="desktop-live-node-text">{step}</span>
                          </div>
                        );
                      })
                    ) : (
                      <div className="desktop-live-node is-current">
                        <span className="desktop-live-node-dot" aria-hidden>
                          <span className="desktop-live-node-core" />
                        </span>
                        <span className="desktop-live-node-text">正在观察桌面窗口并规划动作…</span>
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Alert callout only for warn / error states (never duplicate normal completed prose) */}
              {!live && (tone === "warn" || tone === "error") && parsedOut.summary ? (
                <div className={`desktop-live-callout desktop-live-callout--${tone}`}>
                  {parsedOut.summary}
                </div>
              ) : null}

              {/* Extracted key facts chips */}
              {parsedOut.extracted.length > 0 ? (
                <div className="desktop-live-chips">
                  {parsedOut.extracted.map((fact) => (
                    <span key={`${fact.key}-${fact.value}`} className="desktop-live-chip">
                      <span className="desktop-live-chip-k">{fact.key}</span>
                      <span className="desktop-live-chip-v">{fact.value}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
