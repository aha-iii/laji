// Settings → 记忆（时间线版）.
//
// 布局取「设置 → 记忆 · 时间线」原型：顶部一条快捷添加，下面按 今天/昨天/本周/本月/更早 分组，
// 条目左侧一条竖线 + 圆点，条目内是内容 + 时间/来源小字，操作按钮 hover 浮现。
//
// 作用域（重要）：项目记忆是 **工作区级** 的（store 按 workspace_id 分片，文件在
// `<项目>/.laji/memory.md`），而「设置」是应用级入口 —— 两者天然错配。所以这一页必须把作用域
// 显式化：分组头下面有一行「作用域 + 工作区下拉 + 绝对路径」，默认取当前打开的工作区，但可以切到
// 任意最近项目（`workspace:state` 的 `recent`），从而跨项目管理/清理；全局记忆则单独一组并写明
// 「所有工作区」。不要把这个下拉去掉 —— 去掉就又变回「看不出这是哪个项目」的隐式状态。
//
// 作用域一致性（红线）：这条下拉就是本页唯一的作用域口径 —— 读（`memory:entries`）与写
// （`memory:add` / `memory:replace` / `memory:remove`）都必须显式带 `wsPath`。写侧曾传
// `workspace: ""`，被主进程退回 `requireWorkspace()`（= currentWorkspace），于是切了作用域再新增
// 就变成「写 A 读 B」：提示已添加、列表里却不出现，重载也不出现。动这三处前先确认作用域从哪来。
//
// 存储口径（不要改）：项目记忆必须走引擎 store（daemon `ListMemory` / `WriteMemory` /
// `RevokeMemory` / `SupersedeMemory`），**不能**写 `.laji/memory.md` —— 那个文件是 store 的
// 单向导出视图，每次 Run 启动 / `remember` / 会话摘要都会整份重写，手删的行下次导出会复活。
//
// 全局记忆（`data_dir/memory.md`）相反：没有任何流程从 store 覆盖它，所以直接写文件。
//
// 内容按契约是单行的（`validate_memory_content` 拒绝 `\n`），因此新增是单行 input + Enter 提交；
// 编辑弹框用 textarea 展示（长记忆在单行 input 里截断），Enter 同样=保存。

import { useCallback, useEffect, useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { MemoryEntriesView, MemoryEntryView, MemoryDefersView, MemoryWriteResult } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT, useLocale } from "../i18n";
import type { MessageKey } from "../i18n";
import { spaceLabel } from "../workspace-label";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

interface Props {
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
}

const SOURCE_KEYS: Record<string, MessageKey> = {
  user_confirmed: "settings.memory.source.userConfirmed",
  user_said: "settings.memory.source.userSaid",
  tool_result: "settings.memory.source.toolResult",
  session_digest: "settings.memory.source.sessionDigest",
  inferred: "settings.memory.source.inferred",
  reconsolidation: "settings.memory.source.reconsolidation",
};

type Bucket = "today" | "yesterday" | "week" | "month" | "earlier";

const BUCKET_KEYS: Record<Bucket, MessageKey> = {
  today: "settings.memory.bucket.today",
  yesterday: "settings.memory.bucket.yesterday",
  week: "settings.memory.bucket.week",
  month: "settings.memory.bucket.month",
  earlier: "settings.memory.bucket.earlier",
};

const BUCKET_ORDER: Bucket[] = ["today", "yesterday", "week", "month", "earlier"];

const DAY_MS = 86_400_000;

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function bucketOf(ms: number): Bucket {
  const diffDays = (startOfDay(Date.now()) - startOfDay(ms)) / DAY_MS;
  if (diffDays < 1) return "today";
  if (diffDays < 2) return "yesterday";
  if (diffDays < 7) return "week";
  if (diffDays < 30) return "month";
  return "earlier";
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDay(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatClock(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFull(ms: number): string {
  if (!ms) return "—";
  return `${formatDay(ms)} ${formatClock(ms)}`;
}

export function MemorySettings({ onNotify }: Props) {
  const t = useT();
  const locale = useLocale();
  const [entries, setEntries] = useState<MemoryEntriesView | null>(null);
  /** Recently opened workspaces, for the scope selector. */
  const [recentWs, setRecentWs] = useState<{ path: string; name: string; kind?: string }[]>([]);
  /** Which workspace this page is showing. Empty = none opened yet. */
  const [wsPath, setWsPath] = useState("");
  const [globalPath, setGlobalPath] = useState("");
  const [globalText, setGlobalText] = useState("");
  const [globalDirty, setGlobalDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [pendingRemove, setPendingRemove] = useState<MemoryEntryView | null>(null);
  /** Belief-defer 队列（待裁决）；null = 旧 daemon / 还没读。 */
  const [defers, setDefers] = useState<MemoryDefersView | null>(null);
  const [defersBusy, setDefersBusy] = useState(false);

  const loadEntries = useCallback(
    async (ws: string) => {
      try {
        // Explicit workspace: never fall back to "whatever is open" implicitly — the page shows
        // the scope in its own row, so the two must agree.
        const view = await invoke("memory:entries", { workspace: ws });
        setEntries(view);
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      }
    },
    [onNotify],
  );

  /**
   * 挂起待裁决的候选。单独一条通路：旧 daemon 没有这个 RPC 时只是少一张卡，记忆列表照常显示。
   */
  const loadDefers = useCallback(async (ws: string) => {
    try {
      setDefers(await invoke("memory:defers", { workspace: ws }));
    } catch {
      setDefers(null);
    }
  }, []);

  const loadFiles = useCallback(
    async (force: boolean) => {
      try {
        const view = await invoke("memory:show", {});
        const global = view.sections.find((s) => s.id === "global");
        setGlobalPath(global?.path ?? "");
        setGlobalText((prev) => (force || !globalDirty ? (global?.text ?? "") : prev));
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      }
    },
    [globalDirty, onNotify],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      setLoading(true);
      let initial = "";
      try {
        const state = await invoke("workspace:state", {});
        if (!alive) return;
        setRecentWs(state.recent.map((r) => ({ path: r.path, name: r.name, kind: r.kind })));
        initial = state.current?.path?.trim() ?? "";
        setWsPath(initial);
      } catch {
        /* no workspace list — fall through with an empty scope */
      }
      if (!alive) return;
      await Promise.all([loadEntries(initial), loadDefers(initial), loadFiles(true)]);
      if (alive) setLoading(false);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only load
  }, []);

  const switchWorkspace = async (next: string) => {
    setWsPath(next);
    setEditingId(null);
    setEditingText("");
    setDefers(null);
    setBusy(true);
    try {
      await Promise.all([loadEntries(next), loadDefers(next)]);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 裁决一条挂起候选。`accept` = 采纳（写入语义层并取代冲突条目），否则维持旧条目。
   *
   * 幂等：另一个客户端已经裁决过时 daemon 回 `outcome: "stale"`——那不是错误，刷新列表即可。
   */
  const resolveDefer = async (id: string, accept: boolean) => {
    if (defersBusy) return;
    setDefersBusy(true);
    try {
      const result = await invoke("memory:resolveDefer", { workspace: wsPath, id, accept });
      if (result.ok) {
        onNotify("info", t(accept ? "settings.memory.defer.accepted" : "settings.memory.defer.dismissed"));
      } else if (result.outcome === "stale") {
        onNotify("info", t("settings.memory.defer.stale"));
      } else {
        onNotify("error", t("settings.memory.failed", { reason: result.reason || result.outcome }));
      }
      await Promise.all([loadDefers(wsPath), loadEntries(wsPath)]);
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setDefersBusy(false);
    }
  };

  const openFile = async (filePath: string) => {
    if (filePath === "") return;
    try {
      await invoke("memory:open", { path: filePath });
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    }
  };

  /** One place for outcome → toast mapping so all mutations read the same. */
  const reportWrite = (result: MemoryWriteResult, successKey: MessageKey): boolean => {
    if (!result.ok) {
      onNotify(
        "error",
        result.outcome === "rejected"
          ? t("settings.memory.rejected", { reason: result.reason })
          : t("settings.memory.failed", { reason: result.reason || result.outcome }),
      );
      return false;
    }
    onNotify("info", result.outcome === "duplicate" ? t("settings.memory.duplicate") : t(successKey));
    return true;
  };

  const addEntry = async () => {
    const content = draft.trim();
    if (content === "" || busy) return;
    setBusy(true);
    try {
      const result = await invoke("memory:add", { workspace: wsPath, content });
      if (reportWrite(result, "settings.memory.added")) {
        setDraft("");
        await loadEntries(wsPath);
      }
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const closeEdit = () => {
    setEditingId(null);
    setEditingText("");
  };

  const saveEdit = async () => {
    const id = editingId;
    const content = editingText.trim();
    if (id === null || content === "" || busy) return;
    setBusy(true);
    try {
      const result = await invoke("memory:replace", { workspace: wsPath, id, content });
      if (reportWrite(result, "settings.memory.updated")) {
        setEditingId(null);
        setEditingText("");
        await loadEntries(wsPath);
      }
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeEntry = async () => {
    const target = pendingRemove;
    if (!target) return;
    setBusy(true);
    try {
      const result = await invoke("memory:remove", { workspace: wsPath, id: target.id });
      if (reportWrite(result, "settings.memory.removed")) {
        setPendingRemove(null);
        if (editingId === target.id) setEditingId(null);
        await loadEntries(wsPath);
      }
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveGlobal = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await invoke("memory:saveGlobal", { text: globalText });
      setGlobalDirty(false);
      onNotify("info", t("settings.memory.globalSaved"), { archive: false });
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const list = entries?.entries ?? [];
  const available = entries?.available ?? false;

  /**
   * 显式降序（最新在前）。不要信任 store 的返回顺序：daemon `list_memory` 目前是按
   * `created_at_ms` 升序排的（历史行为），这里不排序就会整页「最旧的在最上面」。
   */
  const ordered = useMemo(() => [...list].sort((a, b) => b.createdAtMs - a.createdAtMs), [list]);

  const groups = useMemo(() => {
    const byBucket = new Map<Bucket, MemoryEntryView[]>();
    for (const e of ordered) {
      const b = bucketOf(e.createdAtMs);
      const arr = byBucket.get(b);
      if (arr) arr.push(e);
      else byBucket.set(b, [e]);
    }
    return BUCKET_ORDER.filter((b) => byBucket.has(b)).map((b) => ({
      bucket: b,
      label: t(BUCKET_KEYS[b]),
      items: byBucket.get(b) ?? [],
    }));
  }, [ordered, t]);

  /** A workspace is in scope once the selector has a path — independent of whether the engine answered. */
  const hasWorkspace = wsPath !== "";

  if (loading && entries === null) {
    return <p className="nd-muted">{t("settings.memory.loading")}</p>;
  }

  const projectContent = (
    <>
        <div className="nd-memory-quickadd">
          <Icon name="plus" size={14} />
          <input
            type="text"
            className="nd-memory-quickadd-input"
            value={draft}
            placeholder={t("settings.memory.quickAdd")}
            disabled={!available}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void addEntry();
            }}
          />
          {draft.trim() === "" ? (
            <kbd className="nd-memory-kbd">Enter</kbd>
          ) : (
            <button
              type="button"
              className="nd-auto-btn primary"
              disabled={!available || busy}
              onClick={() => void addEntry()}
            >
              {t("settings.memory.add")}
            </button>
          )}
        </div>

        <section className="nd-settings-group">

          <div className="nd-memory-scope">
            <span className="nd-memory-scope-label">{t("settings.memory.scope")}</span>
            {recentWs.length > 0 ? (
              <select
                className="nd-settings-select nd-memory-scope-select"
                value={wsPath}
                disabled={busy}
                aria-label={t("settings.memory.scope")}
                onChange={(e) => void switchWorkspace(e.target.value)}
              >
                {wsPath === "" ? <option value="">{t("settings.memory.noWorkspace")}</option> : null}
                {recentWs.map((w) => (
                  <option key={w.path} value={w.path} title={w.path}>
                    {spaceLabel(t, w)}
                  </option>
                ))}
              </select>
            ) : (
              <span className="nd-memory-scope-empty">{t("settings.memory.noWorkspace")}</span>
            )}
            {wsPath !== "" ? (
              <button
                type="button"
                className="nd-memory-path nd-memory-scope-path"
                title={wsPath}
                onClick={() => void openFile(entries?.markdownPath ?? "")}
              >
                {wsPath}
              </button>
            ) : null}
          </div>

          {!available && hasWorkspace ? (
            <p className="nd-memory-banner">
              <Icon name="warning" size={13} /> {t("settings.memory.unavailable")}
            </p>
          ) : null}

          {!hasWorkspace ? (
            <div className="nd-memory-empty">
              <div className="nd-memory-empty-icon">
                <Icon name="warning" size={20} />
              </div>
              <p className="nd-memory-empty-title">{t("settings.memory.noWorkspace")}</p>
              <p className="nd-memory-empty-hint">{t("settings.memory.noWorkspaceHint")}</p>
            </div>
          ) : null}

          {available && list.length === 0 ? (
            <div className="nd-memory-empty">
              <div className="nd-memory-empty-icon">
                <Icon name="sparkles" size={20} />
              </div>
              <p className="nd-memory-empty-title">{t("settings.memory.emptyTitle")}</p>
              <p className="nd-memory-empty-hint">{t("settings.memory.emptyHint")}</p>
            </div>
          ) : null}

          {groups.map((group) => (
            <div className="nd-memory-tlgroup" key={group.bucket}>
              <p className="nd-memory-tllabel">{group.label}</p>
              <ul className="nd-memory-tllist">
                {group.items.map((entry) => {
                  return (
                    <li className="nd-memory-item" key={entry.id}>
                      <p className="nd-memory-item-text">{entry.content}</p>
                      <p className="nd-memory-item-meta">
                        <time
                          className="nd-memory-time"
                          dateTime={new Date(entry.createdAtMs).toISOString()}
                          title={formatFull(entry.createdAtMs)}
                        >
                          {formatFull(entry.createdAtMs)}
                        </time>
                        <span
                          className={`nd-memory-source nd-memory-source-${entry.source}`}
                          title={[entry.toolName, entry.toolCallId].filter(Boolean).join(" · ") || undefined}
                        >
                          {t(SOURCE_KEYS[entry.source] ?? "settings.memory.source.other")}
                        </span>
                        {entry.supersedes ? (
                          <span className="nd-memory-superseded" title={t("settings.memory.superseded")}>
                            <Icon name="history" size={10} />
                          </span>
                        ) : null}
                        <span className="grow" />
                        <span className="nd-memory-item-ops">
                          <button
                            type="button"
                            className="nd-memory-action"
                            disabled={!available || busy}
                            onClick={() => {
                              setEditingId(entry.id);
                              setEditingText(entry.content);
                            }}
                          >
                            <Icon name="pencil" size={11} /> {t("settings.memory.edit")}
                          </button>
                          <button
                            type="button"
                            className="nd-memory-action danger"
                            disabled={!available || busy}
                            onClick={() => setPendingRemove(entry)}
                          >
                            <Icon name="trash" size={11} /> {t("settings.memory.delete")}
                          </button>
                        </span>
                      </p>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
    </>
  );

  const globalContent = (
          <div className="nd-memory-global-card">
            <textarea
              className="nd-memory-textarea"
              value={globalText}
              rows={6}
              onChange={(e) => {
                setGlobalText(e.target.value);
                setGlobalDirty(true);
              }}
            />
            <div className="nd-memory-foot-meta">
              <span className="grow" />
              <button
                type="button"
                className="nd-memory-path"
                title={globalPath}
                onClick={() => void openFile(globalPath)}
              >
                {globalPath}
              </button>
            </div>
          </div>
  );

  // 待裁决候选是 daemon 可选能力，没有这个 RPC 时不出这个 tab。
  const defersContent = defers && defers.available ? (
          <section className="nd-settings-group nd-memory-defers" aria-label={t("settings.memory.defer.title")}>
            {defers.defers.length > 0 ? (
              <p className="nd-muted nd-memory-defer-hint">{t("settings.memory.defer.hint")}</p>
            ) : null}
            <ul className="nd-memory-defer-list">
              {defers.defers.map((d) => (
                <li key={d.id} className="nd-memory-defer">
                  <div className="nd-memory-defer-side">
                    <span className="nd-memory-defer-tag">{t("settings.memory.defer.candidate")}</span>
                    <span className="nd-memory-defer-text">{d.candidateContent}</span>
                  </div>
                  <div className="nd-memory-defer-side">
                    <span className="nd-memory-defer-tag">{t("settings.memory.defer.existing")}</span>
                    <span className="nd-memory-defer-text">
                      {d.conflictsWithContent === ""
                        ? t("settings.memory.defer.noExisting")
                        : d.conflictsWithContent}
                    </span>
                  </div>
                  <div className="nd-memory-defer-meta">
                    {t("settings.memory.defer.reason")}：{d.reason} · {formatFull(d.createdAtMs)}
                  </div>
                  <div className="nd-memory-defer-actions">
                    <button
                      type="button"
                      className="nd-auto-btn primary"
                      disabled={defersBusy}
                      onClick={() => void resolveDefer(d.id, true)}
                    >
                      {t("settings.memory.defer.accept")}
                    </button>
                    <button
                      type="button"
                      className="nd-auto-btn"
                      disabled={defersBusy}
                      onClick={() => void resolveDefer(d.id, false)}
                    >
                      {t("settings.memory.defer.dismiss")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
  ) : null;

  const tabs: SettingsTab[] = [
    {
      id: "project",
      label: t("settings.memory.project"),
      actions: list.length > 0 ? (
        <span className="nd-memory-headhint">
          {t("settings.memory.entryCount", { count: String(list.length) })}
        </span>
      ) : undefined,
      content: projectContent,
    },
    {
      id: "global",
      label: t("settings.memory.global"),
      actions: (
        <>
          {globalDirty ? <span className="nd-memory-dirty">{t("settings.memory.dirty")}</span> : null}
          <button
            type="button"
            className="nd-auto-btn primary"
            disabled={busy || !globalDirty}
            onClick={() => void saveGlobal()}
          >
            {t("settings.memory.globalSave")}
          </button>
        </>
      ),
      content: globalContent,
    },
  ];
  if (defersContent) {
    tabs.push({
      id: "defers",
      label: t("settings.memory.defer.title"),
      content: defersContent,
    });
  }

  return (
    <section className="nd-memory-settings">
      <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.memory")} />

      {editingId !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={busy ? undefined : closeEdit}>
          <div
            className="nd-dialog nd-memory-edit-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="nd-memory-edit-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="nd-confirm-inner">
              <div className="nd-confirm-head">
                <h2 id="nd-memory-edit-title">{t("settings.memory.editTitle")}</h2>
                <button
                  type="button"
                  className="nd-confirm-close"
                  disabled={busy}
                  aria-label={t("settings.memory.cancel")}
                  onClick={closeEdit}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
              <div className="nd-memory-edit-body">
                {/* 契约仍是单行内容（validate_memory_content 拒绝 \n），但展示用 textarea：
                    长记忆在单行 input 里会被截断成一条缝。Enter=保存，Shift+Enter 才换行
                    （换行内容保存时会被校验拒绝并提示，与旧行为一致）。 */}
                <textarea
                  className="nd-memory-edit-input"
                  rows={3}
                  value={editingText}
                  autoFocus
                  aria-label={t("settings.memory.editContent")}
                  onChange={(e) => setEditingText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void saveEdit();
                    }
                    if (e.key === "Escape" && !busy) closeEdit();
                  }}
                />
              </div>
              <div className="nd-confirm-actions">
                <button type="button" className="nd-confirm-btn nd-confirm-btn-cancel" disabled={busy} onClick={closeEdit}>
                  {t("settings.memory.cancel")}
                </button>
                <button
                  type="button"
                  className="nd-confirm-btn nd-confirm-btn-primary"
                  disabled={busy || editingText.trim() === ""}
                  onClick={() => void saveEdit()}
                >
                  {t("settings.memory.save")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {pendingRemove ? (
        <ConfirmDialog
          title={t("settings.memory.deleteTitle")}
          message={t("settings.memory.deleteBody")}
          confirmLabel={t("settings.memory.delete")}
          danger
          busy={busy}
          onConfirm={() => void removeEntry()}
          onClose={() => setPendingRemove(null)}
        />
      ) : null}
    </section>
  );
}
