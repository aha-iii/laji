// Security settings: seven in-page tabs mirroring docs/prototypes/setting/security-split-b.html.
//
// The tabs are the navigation unit — one module per screen — so the page stays short as the
// security surface grows. Every control saves immediately (`onCommit` → full save → main writes
// config.toml and hot-reloads the daemon), so there is no draft/Save split inside this page.
//
// Every row here drives a real field. The only read-only blocks are the ones that describe
// something the daemon owns — the protected-path catalogue and the factory hard-deny list — and
// they are fetched from the daemon rather than duplicated here: a client-side copy would
// eventually disagree with what the gate actually enforces.

import { useEffect, useState } from "react";

import { invoke } from "../bridge";
import { DesktopPermissionsCard } from "./DesktopPermissionsCard";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import {
  normalizeAllowDomain,
  normalizeProtectedPath,
  normalizeRuleInput,
  type ExtSource,
  type SecurityCatalogView,
  type SecuritySectionPolicy,
  type ShellIsolation,
} from "../../shared/security-config";
import type { DesktopSettings } from "../../shared/settings";

/** 只读清单每组默认显示的条数；超出折叠。 */
const PATH_LIMIT = 5;

/** 页内二级 tab；顺序与原型一致。 */
type TabId = "access" | "fs" | "supply" | "system" | "net" | "data";

const TABS: ReadonlyArray<{ id: TabId; labelKey: MessageKey }> = [
  { id: "access", labelKey: "settings.security.tab.access" },
  { id: "fs", labelKey: "settings.security.tab.fs" },
  { id: "supply", labelKey: "settings.security.tab.supply" },
  { id: "system", labelKey: "settings.security.tab.system" },
  { id: "net", labelKey: "settings.security.tab.net" },
  { id: "data", labelKey: "settings.security.tab.data" },
];

/** 「什么时候需要确认」的取值即会话模式枚举，避免另造一套档位名。 */
const MODES: ReadonlyArray<DesktopSettings["defaultMode"]> = ["ask", "auto", "readonly", "plan"];

const FILE_SCOPES: ReadonlyArray<{ value: SecuritySectionPolicy["fileScope"]; key: MessageKey }> = [
  { value: "workspace", key: "settings.security.access.scope.workspace" },
  { value: "read_only", key: "settings.security.access.scope.readOnly" },
  { value: "unrestricted", key: "settings.security.access.scope.unrestricted" },
];

const ISOLATIONS: ReadonlyArray<{ value: ShellIsolation; key: MessageKey }> = [
  { value: "platform", key: "settings.security.access.isolation.platform" },
  { value: "linux_bwrap", key: "settings.security.access.isolation.linuxBwrap" },
  { value: "windows_job", key: "settings.security.access.isolation.windowsJob" },
  { value: "docker_exec", key: "settings.security.access.isolation.dockerExec" },
  { value: "none", key: "settings.security.access.isolation.none" },
];

const EXT_SOURCES: ReadonlyArray<{ value: ExtSource; key: MessageKey }> = [
  { value: "local", key: "settings.security.net.extSource.local" },
  { value: "signed", key: "settings.security.net.extSource.signed" },
  { value: "all", key: "settings.security.net.extSource.all" },
];

const AUDIT_KEEP: ReadonlyArray<{ value: number; key: MessageKey }> = [
  { value: 7, key: "settings.security.data.auditKeep.d7" },
  { value: 30, key: "settings.security.data.auditKeep.d30" },
  { value: 90, key: "settings.security.data.auditKeep.d90" },
  { value: 0, key: "settings.security.data.auditKeep.forever" },
];

const STATE_KEEP: ReadonlyArray<{ value: number; key: MessageKey }> = [
  { value: 7, key: "settings.security.data.stateKeep.d7" },
  { value: 30, key: "settings.security.data.stateKeep.d30" },
  { value: 90, key: "settings.security.data.stateKeep.d90" },
  { value: 365, key: "settings.security.data.stateKeep.d365" },
  { value: 0, key: "settings.security.data.stateKeep.forever" },
];

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string): void;
}

export function SecuritySettings({ draft, onCommit, onNotify }: Props) {
  const t = useT();
  const [tab, setTab] = useState<TabId>("access");
  const [catalog, setCatalog] = useState<SecurityCatalogView | null>(null);
  const [domainInput, setDomainInput] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [allowInput, setAllowInput] = useState("");
  const [denyInput, setDenyInput] = useState("");

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const view = await invoke("security:catalog", {});
        if (alive) setCatalog(view);
      } catch {
        if (alive) setCatalog(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const sec = draft.security;
  const patchSecurity = (patch: Partial<SecuritySectionPolicy>) =>
    onCommit({ security: { ...sec, ...patch } });

  /* -------------------------------------------------------- 放行 / 拒绝规则 */

  // `undefined` = 尚未接管 `[permissions].allow/deny`（配置文件里可能还有手写规则，
  // 主进程启动时已读回 settings.json）。界面按空列表呈现，用户一增删就写成具体数组。
  const allowRules = draft.allowRules ?? [];
  const denyRules = draft.denyRules ?? [];
  const builtinDeny = catalog?.hardDeny ?? [];

  const addRule = (which: "allow" | "deny") => {
    const raw = which === "allow" ? allowInput : denyInput;
    const rule = normalizeRuleInput(raw);
    if (rule === null) {
      onNotify("error", t("settings.security.access.rule.invalid"));
      return;
    }
    // 拒绝优先：同一条规则不能既放行又拒绝，否则用户不知道该信哪一栏。
    const denied = builtinDeny.includes(rule) || denyRules.includes(rule);
    const allowed = allowRules.includes(rule);
    if ((which === "allow" && allowed) || (which === "deny" && denied)) {
      onNotify("error", t("settings.security.access.rule.duplicate"));
      return;
    }
    if ((which === "allow" && denied) || (which === "deny" && allowed)) {
      onNotify("error", t("settings.security.access.rule.conflict"));
      return;
    }
    if (which === "allow") {
      onCommit({ allowRules: [...allowRules, rule] });
      setAllowInput("");
    } else {
      onCommit({ denyRules: [...denyRules, rule] });
      setDenyInput("");
    }
  };

  /* ------------------------------------------------------------ 联网白名单 */

  const addDomain = () => {
    const normalized = normalizeAllowDomain(domainInput);
    if (normalized === null) {
      onNotify("error", t("settings.security.invalidDomain"));
      return;
    }
    if (draft.networkAllowDomains.some((d) => d === normalized)) {
      setDomainInput("");
      return;
    }
    onCommit({ networkAllowDomains: [...draft.networkAllowDomains, normalized] });
    setDomainInput("");
  };

  const removeDomain = (domain: string) => {
    onCommit({ networkAllowDomains: draft.networkAllowDomains.filter((d) => d !== domain) });
  };

  /* ------------------------------------------------------------ 受保护路径 */

  const builtinGroups = (catalog?.protectedGroups ?? []).filter((g) => g.id !== "user_added");
  const builtinEntries = new Set(builtinGroups.flatMap((g) => g.entries));

  const addProtectedPath = () => {
    const normalized = normalizeProtectedPath(pathInput);
    if (normalized === null) {
      onNotify("error", t("settings.security.paths.invalid"));
      return;
    }
    if (builtinEntries.has(normalized) || sec.protectedExtra.includes(normalized)) {
      onNotify("error", t("settings.security.paths.duplicate"));
      return;
    }
    patchSecurity({ protectedExtra: [...sec.protectedExtra, normalized] });
    setPathInput("");
  };

  const removeProtectedPath = (entry: string) => {
    patchSecurity({ protectedExtra: sec.protectedExtra.filter((p) => p !== entry) });
  };

  return (
    <>
      <div className="nd-security-tabs" role="tablist" aria-label={t("settings.nav.security")}>
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? "on" : ""}
            onClick={() => setTab(item.id)}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>

      {/* ------------------------------------------------------------ 权限与放行 */}
      {tab === "access" && (
        <>
          <TabHead titleKey="settings.security.tab.access" />
          <DesktopPermissionsCard onNotify={onNotify} />
          <section className="nd-settings-group">
            <div className="nd-settings-card">
              <SelectRow
                titleKey="settings.security.access.mode.title"
                hintKey="settings.security.access.mode.hint"
                value={draft.defaultMode}
                options={MODES.map((m) => ({ value: m, label: t(`mode.${m}` as MessageKey) }))}
                onChange={(v) => onCommit({ defaultMode: v as DesktopSettings["defaultMode"] })}
              />
              <SelectRow
                titleKey="settings.security.access.scope.title"
                hintKey="settings.security.access.scope.hint"
                value={sec.fileScope}
                options={FILE_SCOPES.map((o) => ({ value: o.value, label: t(o.key) }))}
                onChange={(v) => patchSecurity({ fileScope: v as SecuritySectionPolicy["fileScope"] })}
              />
              <SelectRow
                titleKey="settings.security.access.isolation.title"
                hintKey="settings.security.access.isolation.hint"
                value={draft.shellIsolation}
                options={ISOLATIONS.map((o) => ({ value: o.value, label: t(o.key) }))}
                onChange={(v) => onCommit({ shellIsolation: v as ShellIsolation })}
              />
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.access.allow.title")}</h3>
              <span className="nd-settings-hint-inline">{allowRules.length}</span>
            </div>
            <div className="nd-settings-card">
              <RuleList
                rules={allowRules}
                emptyLabel={t("settings.security.access.rule.empty")}
                removeLabel={t("settings.security.access.rule.remove")}
                onRemove={(r) => onCommit({ allowRules: allowRules.filter((x) => x !== r) })}
              />
              <RuleAdd
                value={allowInput}
                placeholder={t("settings.security.access.rule.placeholder")}
                addLabel={t("settings.security.access.rule.add")}
                onChange={setAllowInput}
                onAdd={() => addRule("allow")}
              />
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.access.deny.title")}</h3>
              <span className="nd-settings-hint-inline">{builtinDeny.length + denyRules.length}</span>
            </div>
            <div className="nd-settings-card">
              {builtinDeny.length > 0 ? (
                <div className="nd-security-sub">
                  <h5>
                    {t("settings.security.access.deny.builtin")}
                    <span>{builtinDeny.length}</span>
                  </h5>
                  <ReadonlyList
                    entries={builtinDeny}
                    showAllLabel={(n) => t("settings.security.paths.showAll").replace("{n}", String(n))}
                    collapseLabel={t("settings.security.paths.collapse")}
                  />
                </div>
              ) : null}
              <div className="nd-security-sub">
                <h5>
                  {t("settings.security.access.deny.mine")}
                  <span>{denyRules.length}</span>
                </h5>
                <RuleList
                  rules={denyRules}
                  emptyLabel={t("settings.security.access.rule.empty")}
                  removeLabel={t("settings.security.access.rule.remove")}
                  onRemove={(r) => onCommit({ denyRules: denyRules.filter((x) => x !== r) })}
                />
                <RuleAdd
                  value={denyInput}
                  placeholder={t("settings.security.access.rule.placeholder")}
                  addLabel={t("settings.security.access.rule.add")}
                  onChange={setDenyInput}
                  onAdd={() => addRule("deny")}
                />
              </div>
            </div>
          </section>
        </>
      )}

      {/* ------------------------------------------------------- 文件与系统保护 */}
      {tab === "fs" && (
        <>
          <TabHead titleKey="settings.security.tab.fs" />
          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.paths.title")}</h3>
            </div>
            <div className="nd-settings-card">
              <div className="nd-settings-row" style={{ display: "block" }}>
                {builtinGroups.map((g) => (
                  <div className="nd-security-sub" key={g.id}>
                    <h5>
                      {g.label}
                      <span>{g.entries.length}</span>
                    </h5>
                    <ReadonlyList
                      entries={g.entries}
                      showAllLabel={(n) => t("settings.security.paths.showAll").replace("{n}", String(n))}
                      collapseLabel={t("settings.security.paths.collapse")}
                    />
                  </div>
                ))}
                <div className="nd-security-sub">
                  <h5>
                    {t("settings.security.paths.group.mine")}
                    <span>{sec.protectedExtra.length}</span>
                  </h5>
                  {sec.protectedExtra.length === 0 ? (
                    <p className="nd-rule-empty">{t("settings.security.paths.mineEmpty")}</p>
                  ) : (
                    <ul className="nd-rule-list">
                      {sec.protectedExtra.map((p) => (
                        <li key={p} className="nd-rule-row">
                          <code>{p}</code>
                          <button
                            type="button"
                            className="nd-rule-del"
                            aria-label={`${t("settings.security.paths.remove")}: ${p}`}
                            title={t("settings.security.paths.remove")}
                            onClick={() => removeProtectedPath(p)}
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="nd-inline nd-settings-domain-add">
                    <input
                      type="text"
                      value={pathInput}
                      placeholder={t("settings.security.paths.placeholder")}
                      onChange={(e) => setPathInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addProtectedPath();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="nd-auto-btn primary"
                      disabled={pathInput.trim() === ""}
                      onClick={addProtectedPath}
                    >
                      {t("settings.security.paths.add")}
                    </button>
                  </div>
                </div>
              </div>

              <ToggleRow
                titleKey="settings.security.paths.reads.title"
                hintKey="settings.security.paths.reads.hint"
                checked={sec.protectReads}
                onChange={(v) => patchSecurity({ protectReads: v })}
              />
              <ToggleRow
                titleKey="settings.security.fs.autoEdit.title"
                hintKey="settings.security.fs.autoEdit.hint"
                checked={sec.autoEdit}
                onChange={(v) => patchSecurity({ autoEdit: v })}
              />
              <ToggleRow
                titleKey="settings.security.fs.trashFirst.title"
                hintKey="settings.security.fs.trashFirst.hint"
                checked={sec.trashFirst}
                onChange={(v) => patchSecurity({ trashFirst: v })}
              />
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.group.delete")}</h3>
            </div>
            <div className="nd-settings-card">
              <div className="nd-settings-row">
                <div>
                  <h4>{t("settings.security.delete.max.title")}</h4>
                  <p>{t("settings.security.delete.max.hint")}</p>
                </div>
                <div className="nd-security-stepper">
                  <input
                    type="number"
                    min={0}
                    max={999}
                    value={sec.deleteBudget.maxFilesPerRun}
                    aria-label={t("settings.security.delete.max.title")}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (!Number.isFinite(n)) return;
                      patchSecurity({
                        deleteBudget: {
                          ...sec.deleteBudget,
                          maxFilesPerRun: Math.min(999, Math.max(0, Math.round(n))),
                        },
                      });
                    }}
                  />
                  <span className="nd-settings-hint-inline">{t("settings.security.delete.unit")}</span>
                </div>
              </div>
              <div className="nd-settings-row">
                <div>
                  <h4>{t("settings.security.delete.enforcement.title")}</h4>
                  <p>{t("settings.security.delete.enforcement.hint")}</p>
                </div>
                <select
                  className="nd-settings-select"
                  value={sec.deleteBudget.enforcement === "deny" ? "deny" : "confirm"}
                  aria-label={t("settings.security.delete.enforcement.title")}
                  disabled={sec.deleteBudget.maxFilesPerRun === 0}
                  onChange={(e) =>
                    patchSecurity({
                      deleteBudget: {
                        ...sec.deleteBudget,
                        enforcement: e.target.value === "deny" ? "deny" : "confirm",
                      },
                    })
                  }
                >
                  <option value="confirm">{t("settings.security.delete.enforcement.confirm")}</option>
                  <option value="deny">{t("settings.security.delete.enforcement.deny")}</option>
                </select>
              </div>
            </div>
          </section>
        </>
      )}

      {/* ------------------------------------------------------------ 脚本与自启 */}
      {tab === "supply" && (
        <>
          <TabHead titleKey="settings.security.tab.supply" />
          {/* 本组开关是「允许直接执行」极性：存储与 daemon 契约仍是 true = 逐次确认，
              所以 checked / onChange 都取反一次。 */}
          <section className="nd-settings-group">
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.supply.netScript.title"
                hintKey="settings.security.supply.netScript.hint"
                checked={!sec.supplyChain.netScript}
                onChange={(v) => patchSecurity({ supplyChain: { ...sec.supplyChain, netScript: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.supply.pkgScript.title"
                hintKey="settings.security.supply.pkgScript.hint"
                checked={!sec.supplyChain.pkgScript}
                onChange={(v) => patchSecurity({ supplyChain: { ...sec.supplyChain, pkgScript: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.supply.gitHook.title"
                hintKey="settings.security.supply.gitHook.hint"
                checked={!sec.supplyChain.gitHook}
                onChange={(v) => patchSecurity({ supplyChain: { ...sec.supplyChain, gitHook: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.supply.cronTask.title"
                hintKey="settings.security.supply.cronTask.hint"
                checked={!sec.supplyChain.cronTask}
                onChange={(v) => patchSecurity({ supplyChain: { ...sec.supplyChain, cronTask: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.supply.autoStart.title"
                hintKey="settings.security.supply.autoStart.hint"
                checked={!sec.supplyChain.autoStart}
                onChange={(v) => patchSecurity({ supplyChain: { ...sec.supplyChain, autoStart: !v } })}
              />
            </div>
          </section>
        </>
      )}

      {/* -------------------------------------------------------------- 系统操作 */}
      {tab === "system" && (
        <>
          <TabHead titleKey="settings.security.tab.system" />
          <section className="nd-settings-group">
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.sys.privilege.title"
                hintKey="settings.security.sys.privilege.hint"
                checked={!sec.systemOps.privilege}
                onChange={(v) => patchSecurity({ systemOps: { ...sec.systemOps, privilege: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.sys.sysPkg.title"
                hintKey="settings.security.sys.sysPkg.hint"
                checked={!sec.systemOps.sysPkg}
                onChange={(v) => patchSecurity({ systemOps: { ...sec.systemOps, sysPkg: !v } })}
              />
              <ToggleRow
                titleKey="settings.security.sys.envVar.title"
                hintKey="settings.security.sys.envVar.hint"
                checked={!sec.systemOps.envVar}
                onChange={(v) => patchSecurity({ systemOps: { ...sec.systemOps, envVar: !v } })}
              />
            </div>
          </section>
        </>
      )}

      {/* ---------------------------------------------------- 网络与外部资源 */}
      {tab === "net" && (
        <>
          <TabHead titleKey="settings.security.tab.net" />
          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.networkGroup")}</h3>
            </div>
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.net.tools.title"
                hintKey="settings.security.net.tools.hint"
                checked={sec.networkTools}
                onChange={(v) => patchSecurity({ networkTools: v })}
              />
              <ToggleRow
                titleKey="settings.security.networkConfirm.title"
                hintKey="settings.security.networkConfirm.hint"
                checked={draft.networkConfirm}
                onChange={(v) => onCommit({ networkConfirm: v })}
              />
              <div className="nd-settings-row" style={{ display: "block" }}>
                <div>
                  <h4>
                    {t("settings.security.allowlist.title")}
                    <span className="nd-settings-hint-inline">{draft.networkAllowDomains.length}</span>
                  </h4>
                  <p>
                    {t(
                      draft.networkConfirm
                        ? "settings.security.allowlist.hint"
                        : "settings.security.allowlist.hintOff",
                    )}
                  </p>
                </div>
                {draft.networkAllowDomains.length === 0 ? (
                  <p className="nd-rule-empty">{t("settings.security.allowlist.empty")}</p>
                ) : (
                  <ul className="nd-rule-list">
                    {draft.networkAllowDomains.map((d) => (
                      <li key={d} className="nd-rule-row">
                        <code>{d}</code>
                        <button
                          type="button"
                          className="nd-rule-del"
                          aria-label={`${t("settings.security.allowlist.remove")}: ${d}`}
                          title={t("settings.security.allowlist.remove")}
                          onClick={() => removeDomain(d)}
                        >
                          ×
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="nd-inline nd-settings-domain-add">
                  <input
                    type="text"
                    value={domainInput}
                    placeholder={t("settings.security.allowlist.placeholder")}
                    onChange={(e) => setDomainInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addDomain();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="nd-auto-btn primary"
                    disabled={domainInput.trim() === ""}
                    onClick={addDomain}
                  >
                    {t("settings.security.allowlist.add")}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.group.egress")}</h3>
            </div>
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.egress.outbound.title"
                hintKey="settings.security.egress.outbound.hint"
                checked={!sec.egress.outboundConfirm}
                onChange={(v) => patchSecurity({ egress: { outboundConfirm: !v } })}
              />
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.net.extTitle")}</h3>
            </div>
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.net.mcpGrant.title"
                hintKey="settings.security.net.mcpGrant.hint"
                checked={sec.mcpGrant}
                onChange={(v) => patchSecurity({ mcpGrant: v })}
              />
              <ToggleRow
                titleKey="settings.security.net.mcpTrust.title"
                hintKey="settings.security.net.mcpTrust.hint"
                checked={sec.trustMcpReadonly}
                onChange={(v) => patchSecurity({ trustMcpReadonly: v })}
              />
              <SelectRow
                titleKey="settings.security.net.extSource.title"
                hintKey="settings.security.net.extSource.hint"
                value={sec.extSource}
                options={EXT_SOURCES.map((o) => ({ value: o.value, label: t(o.key) }))}
                onChange={(v) => patchSecurity({ extSource: v as ExtSource })}
              />
            </div>
          </section>
        </>
      )}

      {/* ---------------------------------------------------------- 数据与隐私 */}
      {tab === "data" && (
        <>
          <TabHead titleKey="settings.security.tab.data" />
          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.data.audit.title")}</h3>
            </div>
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.data.audit.title"
                hintKey="settings.security.data.audit.hint"
                checked={draft.auditLog}
                onChange={(v) => onCommit({ auditLog: v })}
              />
              <SelectRow
                titleKey="settings.security.data.auditKeep.title"
                hintKey="settings.security.data.auditKeep.hint"
                value={String(sec.auditKeepDays)}
                options={AUDIT_KEEP.map((o) => ({ value: String(o.value), label: t(o.key) }))}
                onChange={(v) => patchSecurity({ auditKeepDays: Number(v) })}
              />
              {/* 会话历史保留期：run_events 只增不减，不删就会长到十 GB，重查询直接把界面拖成未响应。 */}
              <SelectRow
                titleKey="settings.security.data.stateKeep.title"
                hintKey="settings.security.data.stateKeep.hint"
                value={String(draft.stateKeepDays)}
                options={STATE_KEEP.map((o) => ({ value: String(o.value), label: t(o.key) }))}
                onChange={(v) => onCommit({ stateKeepDays: Number(v) })}
              />
              <div className="nd-settings-row" style={{ display: "block" }}>
                <div>
                  <p className="nd-security-note">{t("settings.security.data.audit.state")}</p>
                </div>
              </div>
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.data.secret.title")}</h3>
            </div>
            <div className="nd-settings-card">
              <div className="nd-settings-row" style={{ display: "block" }}>
                <div>
                  <p>{t("settings.security.data.secret.body")}</p>
                </div>
              </div>
            </div>
          </section>

          <section className="nd-settings-group">
            <div className="nd-settings-group-head">
              <h3>{t("settings.security.data.usage.title")}</h3>
            </div>
            <div className="nd-settings-card">
              <ToggleRow
                titleKey="settings.security.data.usage.title"
                hintKey="settings.security.data.usage.hint"
                checked={draft.telemetry}
                onChange={(v) => onCommit({ telemetry: v })}
              />
            </div>
          </section>
        </>
      )}

    </>
  );
}

/** 模块标题。原型里的「已落地 / 占位」标记是设计稿的评审信息，不进产品界面。 */
function TabHead({ titleKey }: { titleKey: MessageKey }) {
  const t = useT();
  return (
    <div className="nd-security-tabhead">
      <h3>{t(titleKey)}</h3>
    </div>
  );
}

function ToggleRow({
  titleKey,
  hintKey,
  checked,
  onChange,
}: {
  titleKey: MessageKey;
  hintKey: MessageKey;
  checked: boolean;
  onChange(v: boolean): void;
}) {
  const t = useT();
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{t(titleKey)}</h4>
        <p>{t(hintKey)}</p>
      </div>
      <Switch checked={checked} label={t(titleKey)} onChange={onChange} />
    </div>
  );
}

function SelectRow({
  titleKey,
  hintKey,
  value,
  options,
  onChange,
}: {
  titleKey: MessageKey;
  hintKey: MessageKey;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange(v: string): void;
}) {
  const t = useT();
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{t(titleKey)}</h4>
        <p>{t(hintKey)}</p>
      </div>
      <select
        className="nd-settings-select"
        value={value}
        aria-label={t(titleKey)}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange(v: boolean): void;
}) {
  return (
    <label className="nd-switch">
      <input
        type="checkbox"
        checked={checked}
        aria-label={label}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="nd-switch-track" />
    </label>
  );
}

/** 一条放行 / 拒绝规则；无边框行 + hover 高亮，删除是行尾的 × 小键（原型同款）。 */
function RuleList({
  rules,
  emptyLabel,
  removeLabel,
  onRemove,
}: {
  rules: readonly string[];
  emptyLabel: string;
  removeLabel: string;
  onRemove(rule: string): void;
}) {
  if (rules.length === 0) return <p className="nd-rule-empty">{emptyLabel}</p>;
  return (
    <ul className="nd-rule-list">
      {rules.map((r) => (
        <li key={r} className="nd-rule-row">
          <code>{r}</code>
          <button
            type="button"
            className="nd-rule-del"
            aria-label={`${removeLabel}: ${r}`}
            title={removeLabel}
            onClick={() => onRemove(r)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

function RuleAdd({
  value,
  placeholder,
  addLabel,
  onChange,
  onAdd,
}: {
  value: string;
  placeholder: string;
  addLabel: string;
  onChange(v: string): void;
  onAdd(): void;
}) {
  return (
    <div className="nd-inline nd-settings-domain-add">
      <input
        type="text"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onAdd();
          }
        }}
      />
      <button type="button" className="nd-auto-btn primary" disabled={value.trim() === ""} onClick={onAdd}>
        {addLabel}
      </button>
    </div>
  );
}

/** 只读清单（出厂内置）；超过 `PATH_LIMIT` 条时折叠，行样式与可编辑清单一致但不可删。 */
function ReadonlyList({
  entries,
  showAllLabel,
  collapseLabel,
}: {
  entries: readonly string[];
  showAllLabel(n: number): string;
  collapseLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const shown = open ? entries : entries.slice(0, PATH_LIMIT);
  const hidden = entries.length - shown.length;
  return (
    <>
      <ul className="nd-rule-list locked">
        {shown.map((e) => (
          <li key={e} className="nd-rule-row">
            <code>{e}</code>
          </li>
        ))}
      </ul>
      {hidden > 0 || (open && entries.length > PATH_LIMIT) ? (
        <button type="button" className="nd-link-btn" onClick={() => setOpen(!open)}>
          {open ? collapseLabel : showAllLabel(entries.length)}
        </button>
      ) : null}
    </>
  );
}
