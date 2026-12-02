// 右上角通知收件箱：铃铛点开的那块。只做两件事——看清全部、挑一条放到右下角，
// 决策按钮仍然只在坞里，这样审批/计划/提问/模式的裁决逻辑不会长出第二份。

import { useEffect, useMemo, useRef, useState } from "react";

import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { ApprovalCountdown } from "./ApprovalCountdown";
import { attentionCallId, attentionRowModel } from "./ApprovalDock";
import type { AttentionItem } from "./ApprovalDock";

const TABS = ["all", "approval", "plan", "questions", "modeSwitch"] as const;
type Tab = (typeof TABS)[number];

const TAB_LABEL: Record<Tab, MessageKey> = {
  all: "attention.inbox.all",
  approval: "attention.inbox.approval",
  plan: "attention.inbox.plan",
  questions: "attention.inbox.questions",
  modeSwitch: "attention.inbox.modeSwitch",
};

interface Props {
  open: boolean;
  items: AttentionItem[];
  /** 坞里当前展开的那一条：行上标「已打开」，免得点了像没反应。 */
  activeCallId?: string | null;
  onClose(): void;
  /** 点行 / Enter：把这条打开到右下角那张卡。 */
  onOpenItem(callId: string): void;
}

export function AttentionInbox({ open, items, activeCallId, onClose, onOpenItem }: Props) {
  const t = useT();
  const [tab, setTab] = useState<Tab>("all");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const count = (kind: Tab) => (kind === "all" ? items.length : items.filter((it) => it.kind === kind).length);

  const rows = useMemo(
    () =>
      items
        .filter((it) => tab === "all" || it.kind === tab)
        .map((it) => ({ id: attentionCallId(it), item: it, model: attentionRowModel(it, t) })),
    [items, tab, t],
  );

  useEffect(() => {
    setCursor(0);
  }, [tab]);

  // 面板常驻：只认 Esc / ✕ / 再点铃铛。切会话、点正文都不关。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        event.preventDefault();
        return;
      }
      if (rows.length === 0) return;
      if (event.key === "ArrowDown") {
        setCursor((n) => (n + 1) % rows.length);
        event.preventDefault();
      } else if (event.key === "ArrowUp") {
        setCursor((n) => (n - 1 + rows.length) % rows.length);
        event.preventDefault();
      } else if (event.key === "Enter") {
        const row = rows[cursor];
        if (row) onOpenItem(row.id);
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, rows, cursor, onClose, onOpenItem]);

  // 键盘移出可视区时把那一行滚进来（列表本身可滚动）。
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const row = list.children[cursor] as HTMLElement | undefined;
    row?.scrollIntoView({ block: "nearest" });
  }, [cursor, tab, open]);

  if (!open) return null;

  return (
    <div className="attention-inbox" role="dialog" aria-label={t("attention.inbox.title")}>
      <div className="attention-inbox-hd">
        <span className="attention-inbox-ttl">{t("attention.inbox.title")}</span>
        <span className="attention-inbox-n">{items.length}</span>
        <button type="button" className="attention-inbox-x" title={t("attention.inbox.close")} aria-label={t("attention.inbox.close")} onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="attention-inbox-tabs" role="tablist">
        {TABS.map((kind) => {
          const n = count(kind);
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={tab === kind}
              className={`attention-inbox-tab${tab === kind ? " is-on" : ""}`}
              onClick={() => setTab(kind)}
            >
              {t(TAB_LABEL[kind])}
              {n > 0 ? <span className="attention-inbox-tab-n">{n}</span> : null}
            </button>
          );
        })}
      </div>

      <div className="attention-inbox-list" ref={listRef}>
        {rows.length === 0 ? <div className="attention-inbox-empty">{t("attention.inbox.empty")}</div> : null}
        {rows.map(({ id, item, model }, index) => (
          <button
            key={id}
            type="button"
            className={`attention-inbox-row${model.severe ? " is-severe" : ""}${id === activeCallId ? " is-active" : ""}${
              index === cursor ? " is-cursor" : ""
            }`}
            onClick={() => onOpenItem(id)}
            onMouseEnter={() => setCursor(index)}
          >
            <span className="attention-inbox-dot" aria-hidden />
            <span className="attention-inbox-body">
              <span className="attention-inbox-row1">
                <span className="approval-dock-chip">{model.tag}</span>
                <span className="attention-inbox-name">{model.name}</span>
                {model.timeoutSecs ? <ApprovalCountdown timeoutSecs={model.timeoutSecs} /> : null}
              </span>
              <span className="attention-inbox-row2">
                {item.sessionTitle ? (
                  <span className="attention-inbox-src">{t("approval.dock.source", { title: item.sessionTitle })}</span>
                ) : null}
                {id === activeCallId ? <span className="attention-inbox-here">{t("attention.inbox.opened")}</span> : null}
              </span>
            </span>
            <span className="attention-inbox-chev" aria-hidden>
              ›
            </span>
          </button>
        ))}
      </div>

      <div className="attention-inbox-foot">{t("attention.inbox.keys")}</div>
    </div>
  );
}
