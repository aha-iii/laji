// Settings → 已归档的聊天。
//
// 侧栏底部那个折叠分组只能看到当前窗口已经取回的会话，翻页/别的工作区就可能漏；
// 这一页是「完整口径」：把渲染层手上所有会话（`runs`）按 `archivedTaskIdsByPath`
// 过滤后全量列出，允许搜索、按工作区过滤，并逐条「取消归档 / 删除」。
//
// 数据来源刻意不新增 IPC：归档标记本来就在 `workspace:state` 里，会话列表也已经在
// `runs` 中，重开一个 ListRuns 只会和侧栏拉出两份不同的快照。

import { useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { RunListEntry } from "../../shared/run-list";
import { isRunArchived } from "../../shared/run-list";
import { useLocale, useT } from "../i18n";

interface Props {
  /** 侧栏同一份会话列表（每会话一行，已按工作区带上 workspaceRoot）。 */
  runs: readonly RunListEntry[];
  /** `workspace:state` 的归档映射：工作区路径 → 已归档的会话根 run id。 */
  archivedTaskIdsByPath?: Readonly<Record<string, readonly string[]>>;
  /** 取消归档；行随即从本页消失，不需要本地状态镜像。 */
  onUnarchive(run: RunListEntry): void | Promise<void>;
  /** 删除会话：沿用侧栏那条确认流程，本页只负责发起。 */
  onDismiss(run: RunListEntry): void;
  /** 点标题打开这条会话（由调用方决定是否先关掉设置）。 */
  onOpen(run: RunListEntry): void;
}

interface Group {
  /** 空串 = 没有工作区归属的会话。 */
  path: string;
  label: string;
  items: RunListEntry[];
}

/** 工作区没注册时也要有个名字可看：取路径最后一段。 */
function folderName(path: string, fallback: string): string {
  if (path === "") return fallback;
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function activityOf(run: RunListEntry): number {
  return run.latestActivityAtMs ?? run.createdAtMs;
}

export function ArchivedChatsSettings({ runs, archivedTaskIdsByPath, onUnarchive, onDismiss, onOpen }: Props) {
  const t = useT();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");

  const fmtDate = useMemo(
    () =>
      new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-CN", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    [locale],
  );

  /** 归档会话按最近活动倒序；草稿行（还没创建会话）永远不进归档。 */
  const archived = useMemo(
    () =>
      runs
        .filter((run) => !run.isDraft && isRunArchived(run, archivedTaskIdsByPath))
        .sort((a, b) => activityOf(b) - activityOf(a)),
    [runs, archivedTaskIdsByPath],
  );

  const scopes = useMemo(() => {
    const seen = new Set<string>();
    for (const run of archived) seen.add(run.workspaceRoot);
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [archived]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return archived.filter((run) => {
      if (scope !== "" && run.workspaceRoot !== scope) return false;
      if (needle === "") return true;
      return `${run.title} ${run.prompt}`.toLowerCase().includes(needle);
    });
  }, [archived, query, scope]);

  const groups = useMemo<Group[]>(() => {
    const byPath = new Map<string, RunListEntry[]>();
    for (const run of filtered) {
      const bucket = byPath.get(run.workspaceRoot);
      if (bucket) bucket.push(run);
      else byPath.set(run.workspaceRoot, [run]);
    }
    return [...byPath.entries()].map(([path, items]) => ({
      path,
      label: folderName(path, t("settings.archived.noProject")),
      items,
    }));
  }, [filtered, t]);

  if (archived.length === 0) {
    return (
      <section className="nd-settings-group">
        <div className="nd-memory-empty">
          <div className="nd-memory-empty-icon">
            <Icon name="archive" size={20} />
          </div>
          <p className="nd-memory-empty-title">{t("settings.archived.emptyTitle")}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="nd-settings-group">
      <div className="nd-arch-bar">
        <label className="nd-arch-search">
          <Icon name="search" size={13} />
          <input
            type="search"
            value={query}
            placeholder={t("settings.archived.search")}
            aria-label={t("settings.archived.search")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          className="nd-settings-select nd-arch-picker"
          value={scope}
          aria-label={t("settings.archived.allProjects")}
          onChange={(e) => setScope(e.target.value)}
        >
          <option value="">{t("settings.archived.allProjects")}</option>
          {scopes.map((path) => (
            <option key={path} value={path} title={path}>
              {folderName(path, t("settings.archived.noProject"))}
            </option>
          ))}
        </select>
        <span className="nd-arch-count">{t("settings.archived.total", { count: filtered.length })}</span>
      </div>

      {groups.length === 0 ? (
        <p className="nd-arch-nomatch">{t("settings.archived.noMatch")}</p>
      ) : (
        groups.map((group) => (
          <div className="nd-arch-group" key={group.path}>
            <p className="nd-arch-group-head">
              <Icon name="folder" size={13} />
              <span className="nd-arch-group-name" title={group.path || undefined}>
                {group.label}
              </span>
              <span className="nd-arch-group-count">{t("settings.archived.projectCount", { count: group.items.length })}</span>
            </p>
            <ul className="nd-arch-list">
              {group.items.map((run) => (
                <li className="nd-arch-row" key={`${run.workspaceRoot}\0${run.runId}`}>
                  <button type="button" className="nd-arch-row-main" title={run.title || run.prompt} onClick={() => onOpen(run)}>
                    <span className="nd-arch-row-title">{run.title || run.prompt}</span>
                    <span className="nd-arch-row-date">{fmtDate.format(activityOf(run))}</span>
                  </button>
                  <span className="nd-arch-row-actions">
                    <button
                      type="button"
                      className="nd-auto-btn"
                      onClick={() => void Promise.resolve(onUnarchive(run))}
                    >
                      {t("sidebar.tasks.menu.unarchive")}
                    </button>
                    <button type="button" className="nd-auto-btn danger" onClick={() => onDismiss(run)}>
                      {t("settings.archived.delete")}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
