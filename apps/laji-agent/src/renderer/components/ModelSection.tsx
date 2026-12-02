// Settings → Model：只列用户自己添加的服务商账号。内置模型与 Auto 档位不在这里出现
// （Auto 的模型清单见 `shared/auto-models.ts`）。
//
// 一个「服务商账号」= 厂商 + 一份 Key + 可选的显示名 / 端点。同一厂商可以加多次
// （不同 Key 并存），所以这里按账号一行，而不是按厂商一行。

import { useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { shippedBuiltinProfileNames } from "@laji/client-core/shared/builtin-models";

import type { DesktopSettings } from "../../shared/settings";
import { autoHiddenProfileNames } from "../../shared/auto-models";
import { providerPreset } from "../../shared/providers";
import {
  accountLabel,
  ensureModelAccounts,
  entryAccountId,
  type ModelAccount,
  type UserModelEntry,
} from "../../shared/user-models";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { AddProviderDialog } from "./AddProviderDialog";
import { EditProviderDialog } from "./EditProviderDialog";
import { providerBrand } from "./provider-brand";
import { confirmDialog } from "./confirmBus";

interface Props {
  embedded: boolean;
  draft: DesktopSettings;
  onPatch(p: Partial<DesktopSettings>): void;
  onSave(override?: Partial<DesktopSettings>): void;
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
}

/** 设置页按「服务商账号」列出已添加内容：一个账号一行，行内是它名下的全部模型。 */
interface ProviderRow {
  account: ModelAccount;
  entries: UserModelEntry[];
  enabled: boolean;
  label: string;
  /** 厂商原名（品牌名，不参与翻译）；自定义网关用 i18n 的「自定义」。 */
  vendor: string;
}

type ModelDialogState = null | { mode: "provider" } | { mode: "edit"; row: ProviderRow };

/** 账号按 id 合并：已存在就更新名字 / 端点，不会因为再添加一次而丢掉旧字段。 */
function upsertAccount(accounts: readonly ModelAccount[], next: ModelAccount): ModelAccount[] {
  const index = accounts.findIndex((a) => a.id === next.id);
  if (index < 0) return [...accounts, next];
  const merged: ModelAccount = {
    ...accounts[index]!,
    ...next,
    ...(next.name?.trim() ? { name: next.name.trim() } : {}),
  };
  return accounts.map((a, i) => (i === index ? merged : a));
}

export function ModelSection({ embedded, draft, onPatch, onSave, onNotify }: Props) {
  const t = useT();
  const [dialog, setDialog] = useState<ModelDialogState>(null);

  const shippedBuiltinIds = useMemo(() => shippedBuiltinProfileNames(), []);
  const hiddenProfileIds = useMemo(() => autoHiddenProfileNames(), []);

  // 历史 settings 里可能还留着内置条目（2.0.2 之前写入的），它们不是用户添加的服务商。
  const addedModels = useMemo(
    () => draft.models.filter((m) => !shippedBuiltinIds.has(m.id) && !hiddenProfileIds.has(m.id)),
    [draft.models, shippedBuiltinIds, hiddenProfileIds],
  );
  // 旧 settings 没有 `modelAccounts`：按条目补出来，编辑 / 改名才有落点。
  const accounts = useMemo(
    () => ensureModelAccounts(addedModels, draft.modelAccounts ?? []),
    [addedModels, draft.modelAccounts],
  );

  const providerRows = useMemo<ProviderRow[]>(() => {
    const groups = new Map<string, UserModelEntry[]>();
    for (const m of addedModels) {
      const id = entryAccountId(m);
      const list = groups.get(id);
      if (list) list.push(m);
      else groups.set(id, [m]);
    }
    return [...groups].map(([accountId, entries]) => {
      const found = accounts.find((a) => a.id === accountId);
      // 极端情况（账号表被手改过）：按条目派生一个，免得整行消失。
      const account: ModelAccount = found ?? { id: accountId, presetId: entries[0]!.presetId };
      const preset = providerPreset(account.presetId);
      return {
        account,
        entries,
        enabled: entries.some((e) => e.enabled),
        label: accountLabel(account, accounts),
        vendor: account.presetId === "custom" ? t("settings.model.addProvider.custom") : preset.label || account.presetId,
      };
    });
  }, [addedModels, accounts, t]);

  /** 账号粒度开关：一次切换该账号名下全部模型（开关仍落在每条 profile 条目上）。 */
  const toggleProvider = (row: ProviderRow, enabled: boolean) => {
    const ids = new Set(row.entries.map((e) => e.id));
    onPatch({ models: draft.models.map((m) => (ids.has(m.id) ? { ...m, enabled } : m)) });
  };

  const removeProvider = async (row: ProviderRow) => {
    const ok = await confirmDialog({
      title: t("settings.model.remove.title"),
      message: t("settings.model.removeProviderConfirm", { name: row.label, n: row.entries.length }),
      confirmLabel: t("common.remove"),
      danger: true,
    });
    if (!ok) return;
    const ids = new Set(row.entries.map((e) => e.id));
    const models = draft.models.filter((m) => !ids.has(m.id));
    const modelAccounts = (draft.modelAccounts ?? []).filter((a) => a.id !== row.account.id);
    onPatch({ models, modelAccounts });
    onSave({ models, modelAccounts });
    // Key 挂在账号上：删账号就清它自己那一份，同厂商的其他账号不受影响。
    void invoke("secrets:setModelApiKey", { modelId: row.account.id, apiKey: "" }).catch(() => undefined);
    onNotify("info", t("settings.model.removed"));
  };

  /** 「添加模型服务商」写入该账号下的推荐模型 + 账号本身。 */
  const onProviderAdded = (entries: readonly UserModelEntry[], account: ModelAccount | null) => {
    const existingIds = new Set(draft.models.map((m) => m.id));
    const added = entries.filter((e) => !existingIds.has(e.id));
    const modelAccounts = account ? upsertAccount(draft.modelAccounts ?? [], account) : (draft.modelAccounts ?? []);
    if (added.length === 0) {
      // 同一账号重复添加同一批模型：把名字 / 端点更新上去，并明确告诉用户没有新增。
      if (account) {
        onPatch({ modelAccounts });
        onSave({ modelAccounts });
      }
      onNotify("info", t("settings.model.addProvider.nothingAdded"));
      return;
    }
    const models = [...draft.models, ...added];
    onPatch({ models, modelAccounts });
    onSave({ models, modelAccounts });
  };

  /** 编辑账号：改显示名 / 端点、重填 Key（留空不动）。 */
  const saveAccountEdit = (row: ProviderRow, patch: { name: string; baseUrl: string; apiKey: string }) => {
    const name = patch.name.trim();
    const baseUrl = patch.baseUrl.trim();
    const fallbackBase = providerPreset(row.account.presetId).baseUrl;
    const nextBase = baseUrl === "" ? fallbackBase : baseUrl;
    const onlyCustomEntry = row.account.presetId === "custom" && row.entries.length === 1;
    const models = draft.models.map((m) => {
      if (entryAccountId(m) !== row.account.id) return m;
      const next: UserModelEntry = { ...m, baseUrl: nextBase };
      // 自定义网关一个账号只有一个模型，账号名就是它在 Composer 里的显示名。
      if (onlyCustomEntry) {
        if (name === "") delete next.name;
        else next.name = name;
      }
      return next;
    });
    const modelAccounts = (draft.modelAccounts ?? []).map((a) => {
      if (a.id !== row.account.id) return a;
      const next: ModelAccount = { ...a, presetId: row.account.presetId };
      if (name === "") delete next.name;
      else next.name = name;
      if (baseUrl === "") delete next.baseUrl;
      else next.baseUrl = baseUrl;
      return next;
    });
    onPatch({ models, modelAccounts });
    onSave({ models, modelAccounts });
    const key = patch.apiKey.trim();
    if (key !== "") {
      void invoke("secrets:setModelApiKey", { modelId: row.account.id, apiKey: key }).catch((e: unknown) =>
        onNotify("error", e instanceof Error ? e.message : String(e)),
      );
    }
    onNotify("info", t("settings.model.provider.saved"), { archive: false });
  };

  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!embedded) {
      setToolbarSlot(null);
      return;
    }
    setToolbarSlot(document.getElementById("nd-settings-model-toolbar"));
  }, [embedded]);

  const hasModels = addedModels.length > 0;

  const toolbar = (
    <div className="nd-model-section-actions">
      <button type="button" className="nd-auto-btn primary" onClick={() => setDialog({ mode: "provider" })}>
        <Icon name="plus" size={14} />
        {t("settings.model.addProvider")}
      </button>
    </div>
  );

  const switchControl = (checked: boolean, onChange: (next: boolean) => void, title: string) => (
    <label className="nd-switch sm" title={title}>
      <input type="checkbox" checked={checked} aria-label={t("settings.model.toggle")} onChange={(e) => onChange(e.target.checked)} />
      <span className="nd-switch-track" />
    </label>
  );

  return (
    <section className={`nd-settings-block nd-model-section ${embedded ? "embedded" : ""}`}>
      <div className={`nd-model-section-head ${embedded ? "embedded" : ""}`}>
        {!embedded ? <h3>{t("settings.model.title")}</h3> : null}
        {embedded && toolbarSlot ? createPortal(toolbar, toolbarSlot) : embedded ? null : toolbar}
      </div>

      {!hasModels ? <p className="muted nd-model-custom-empty">{t("settings.model.customEmpty")}</p> : (
        <div className="nd-model-group">
          <h4>{t("settings.model.localGroup")}</h4>
          <ul className="nd-model-cards">
            {providerRows.map((row) => {
              const brand = providerBrand(row.account.presetId, row.vendor);
              // 显示名已经是厂商名（没改名，或同厂商第二个账号加了序号）时就不重复一遍。
              const showVendor = !row.label.startsWith(row.vendor);
              return (
                <li key={`account:${row.account.id}`} className="nd-model-card">
                  <div className="nd-model-card-head">
                    <span className="nd-provider-logo" style={{ background: brand.bg }} aria-hidden="true">
                      {brand.glyph}
                    </span>
                    <div className="nd-model-card-main">
                      <span className="nd-model-card-name">{row.label}</span>
                      <span className="nd-model-card-meta" title={showVendor ? row.vendor : undefined}>
                        {showVendor
                          ? t("settings.model.cardSub", { vendor: row.vendor, n: row.entries.length })
                          : t("settings.model.modelCount", { n: row.entries.length })}
                      </span>
                    </div>
                  </div>
                  <div className="nd-model-card-ops">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-label={t("settings.model.provider.edit")}
                      title={t("settings.model.provider.edit")}
                      onClick={() => setDialog({ mode: "edit", row })}
                    >
                      <Icon name="pencil" size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm danger"
                      aria-label={t("settings.model.remove")}
                      title={t("settings.model.remove")}
                      onClick={() => void removeProvider(row)}
                    >
                      <Icon name="x" size={12} />
                    </button>
                    {switchControl(
                      row.enabled,
                      (next) => toggleProvider(row, next),
                      row.enabled ? t("settings.model.disable") : t("settings.model.enable"),
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {dialog?.mode === "provider" ? (
        <AddProviderDialog
          existing={draft.models}
          accounts={accounts}
          onClose={() => setDialog(null)}
          onAdded={onProviderAdded}
          onNotify={onNotify}
        />
      ) : null}
      {dialog?.mode === "edit" ? (
        <EditProviderDialog
          row={dialog.row.account}
          label={dialog.row.label}
          modelCount={dialog.row.entries.length}
          onClose={() => setDialog(null)}
          onSave={(patch) => saveAccountEdit(dialog.row, patch)}
        />
      ) : null}
    </section>
  );
}
