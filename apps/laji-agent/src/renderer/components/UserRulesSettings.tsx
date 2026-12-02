// Personal User Rules: `.laji/rules/` (workspace) + `user-rules/` (global).

import { useCallback, useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { UserRulesView } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { spaceLabel } from "../workspace-label";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

interface Props {
  onNotify(level: "info" | "error", message: string): void;
}

export function UserRulesSettings({ onNotify }: Props) {
  const t = useT();
  const [view, setView] = useState<UserRulesView | null>(null);
  const [loading, setLoading] = useState(true);
  /** 与「记忆」页同源：最近打开的工作区列表 + 当前选中的工作区。 */
  const [recentWs, setRecentWs] = useState<{ path: string; name: string; kind?: string }[]>([]);
  const [wsPath, setWsPath] = useState("");

  const refresh = useCallback(
    async (ws: string) => {
      setLoading(true);
      try {
        // 显式带 workspace：页面上的作用域必须与实际读取的目录一致，
        // 不能隐式回退到「当前打开的工作区」。
        const v = await invoke("userRules:show", { workspace: ws || undefined });
        setView(v);
      } catch (e) {
        onNotify("error", e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      let initial = "";
      try {
        const state = await invoke("workspace:state", {});
        if (!alive) return;
        setRecentWs(state.recent.map((r) => ({ path: r.path, name: r.name, kind: r.kind })));
        initial = state.current?.path?.trim() ?? "";
        setWsPath(initial);
      } catch {
        /* 拿不到工作区列表时保留空作用域，只剩全局规则 */
      }
      if (!alive) return;
      await refresh(initial);
    })();
    return () => {
      alive = false;
    };
    // 只在挂载时取一次当前工作区；之后以用户在下拉里的选择为准，不能被父组件重渲染重置。
  }, []);

  const openFile = async (filePath: string) => {
    try {
      await invoke("userRules:open", { path: filePath });
      void refresh(wsPath);
    } catch (e) {
      onNotify("error", e instanceof Error ? e.message : String(e));
    }
  };

  const switchWorkspace = (next: string) => {
    setWsPath(next);
    void refresh(next);
  };

  // 一个作用域一个 tab：工作区规则 / 全局规则。sections 是 daemon 返回的，加载后才有。
  const tabs: SettingsTab[] = (view?.sections ?? []).map((sec) => ({
    id: sec.id,
    label:
      sec.id === "workspace"
        ? (() => {
            const ws = recentWs.find((w) => w.path === wsPath);
            return ws ? spaceLabel(t, ws) : t("settings.userRules.workspace");
          })()
        : t(`settings.userRules.${sec.id}` as MessageKey),
    actions: (
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openFile(sec.defaultFile)}>
        <Icon name="diff" size={11} /> {t("settings.userRules.open")}
      </button>
    ),
    content: (
      <ul className="nd-user-rules-list">
        <li className="nd-user-rules-item">
          <code className="nd-user-rules-path">{sec.dir}/</code>
          {sec.files.length === 0 ? (
            <p className="nd-muted">{t("settings.userRules.empty")}</p>
          ) : (
            <ul className="nd-user-rules-files">
              {sec.files.map((f) => (
                <li key={f.path}>
                  <button type="button" className="nd-user-rules-file-link" onClick={() => void openFile(f.path)}>
                    {f.name}
                  </button>
                  {f.text ? (
                    <pre className="nd-user-rules-preview">
                      {f.text.slice(0, 400)}
                      {f.text.length > 400 ? "…" : ""}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </li>
      </ul>
    ),
  }));

  // 作用域选择器插在 tab 栏下方：先选分类，再选工作区。
  const scopeSelect = (
    <div className="nd-memory-scope">
      <span className="nd-memory-scope-label">{t("settings.memory.scope")}</span>
      {recentWs.length > 0 ? (
        <select
          className="nd-settings-select nd-memory-scope-select"
          value={wsPath}
          disabled={loading}
          aria-label={t("settings.memory.scope")}
          onChange={(e) => switchWorkspace(e.target.value)}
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
    </div>
  );

  return (
    <section>
      {loading && !view ? (
        <p className="nd-muted">{t("settings.userRules.loading")}</p>
      ) : tabs.length > 0 ? (
        <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.userRules")} afterTabs={scopeSelect} />
      ) : (
        // 旧 daemon / 读目录失败时不要留一页空白。
        <p className="nd-muted">{t("settings.userRules.empty")}</p>
      )}
    </section>
  );
}
