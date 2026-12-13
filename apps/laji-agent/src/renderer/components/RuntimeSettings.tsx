import { useEffect, useRef, useState } from "react";

import { DEFAULT_SETTINGS, type DesktopSettings } from "../../shared/settings";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { invoke } from "../bridge";
import type { ConfigEntryView } from "../../shared/config-view";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

type BudgetKey =
  | "maxWallSeconds"
  | "maxToolCalls"
  | "maxOutputTokens"
  | "subagentMaxTurns"
  | "subagentMaxToolCalls"
  | "subagentMaxWallSeconds"
  | "subagentMaxOutputTokens"
  | "maxSubagentDepth"
  | "maxDetachedSubagentsPerParent"
  | "compactPressurePct"
  | "compactKeepRecentTurns"
  | "toolResultInlineMaxBytes"
  | "toolResultSpillPreviewBytes"
  | "readPageMaxChars";

interface Field {
  key: BudgetKey;
  step: number;
  min: number;
  max: number;
  group: "run" | "sub" | "ctx";
}

const FIELDS: Field[] = [
  { key: "maxWallSeconds", step: 60, min: 1, max: 86_400, group: "run" },
  { key: "maxToolCalls", step: 10, min: 1, max: 10_000, group: "run" },
  { key: "maxOutputTokens", step: 256, min: 1, max: 200_000, group: "run" },
  { key: "subagentMaxTurns", step: 1, min: 1, max: 200, group: "sub" },
  { key: "subagentMaxToolCalls", step: 10, min: 1, max: 5_000, group: "sub" },
  { key: "subagentMaxWallSeconds", step: 60, min: 0, max: 86_400, group: "sub" },
  { key: "subagentMaxOutputTokens", step: 256, min: 1, max: 200_000, group: "sub" },
  { key: "maxSubagentDepth", step: 1, min: 0, max: 10, group: "sub" },
  { key: "maxDetachedSubagentsPerParent", step: 1, min: 0, max: 32, group: "sub" },
  { key: "compactPressurePct", step: 5, min: 0, max: 95, group: "ctx" },
  { key: "compactKeepRecentTurns", step: 1, min: 1, max: 100, group: "ctx" },
  { key: "toolResultInlineMaxBytes", step: 4_096, min: 4_096, max: 1_048_576, group: "ctx" },
  { key: "toolResultSpillPreviewBytes", step: 512, min: 512, max: 65_536, group: "ctx" },
  { key: "readPageMaxChars", step: 4_000, min: 0, max: 200_000, group: "ctx" },
];

interface Props {
  draft: DesktopSettings;
  onPatch(patch: Partial<DesktopSettings>): void;
}

export function RuntimeSettings({ draft, onPatch }: Props) {
  const t = useT();
  const [daemon, setDaemon] = useState<{ configPath: string; entries: ConfigEntryView[] } | null>(null);
  const [daemonDraft, setDaemonDraft] = useState<Record<string, string>>({});
  const [daemonErr, setDaemonErr] = useState<string | null>(null);
  const [daemonOk, setDaemonOk] = useState(false);
  const savingRef = useRef(false);
  const [daemonLoaded, setDaemonLoaded] = useState(false);

  // daemon 生效配置：值直接来自 daemon 读的那份 `config.toml`（不是应用侧 settings 的副本），
  // 所以这里显示的就是 daemon 真正会用的值；旧 daemon 没有该 RPC → null，区块降级为提示。
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const view = await invoke("config:get", {});
        if (!alive) return;
        setDaemon(view);
        if (view) setDaemonDraft(Object.fromEntries(view.entries.map((e) => [e.key, e.value])));
      } catch {
        if (alive) setDaemon(null);
      } finally {
        if (alive) setDaemonLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const dirtyDaemon = daemon
    ? daemon.entries.filter((e) => !e.readonly && (daemonDraft[e.key] ?? e.value) !== e.value)
    : [];

  const saveDaemon = async () => {
    if (dirtyDaemon.length === 0 || savingRef.current) return;
    if (dirtyDaemon.some((e) => configValueInvalid(e, daemonDraft[e.key] ?? e.value))) return;
    savingRef.current = true;
    setDaemonErr(null);
    setDaemonOk(false);
    try {
      const values = Object.fromEntries(dirtyDaemon.map((e) => [e.key, daemonDraft[e.key] ?? e.value]));
      const res = await invoke("config:update", { values });
      // 以 daemon **回读**的值为准：校验、写文件、热重载都在那边做完了，界面不做乐观更新。
      setDaemonDraft((prev) => ({
        ...prev,
        ...Object.fromEntries(res.entries.map((e) => [e.key, e.value])),
      }));
      if (res.error) setDaemonErr(res.error);
      else setDaemonOk(true);
    } catch (e) {
      setDaemonErr(e instanceof Error ? e.message : String(e));
    } finally {
      savingRef.current = false;
    }
  };

  // 改动停下 800ms 就静默写盘并热重载；只有脏值全合法时才排队，非法值留在输入框里等改对。
  const dirtySignature = dirtyDaemon.map((e) => `${e.key}=${daemonDraft[e.key] ?? e.value}`).join("|");
  useEffect(() => {
    if (dirtySignature === "") return;
    const timer = window.setTimeout(() => void saveDaemon(), 800);
    return () => window.clearTimeout(timer);
  }, [dirtySignature]);

  // 回执只闪一下：静默保存不需要常驻一行「已保存」。
  useEffect(() => {
    if (!daemonOk) return;
    const timer = window.setTimeout(() => setDaemonOk(false), 2000);
    return () => window.clearTimeout(timer);
  }, [daemonOk]);

  const reset = (group: "run" | "sub" | "ctx") => {
    const patch: Partial<DesktopSettings> = {};
    for (const field of FIELDS) {
      if (field.group === group) patch[field.key] = DEFAULT_SETTINGS[field.key];
    }
    onPatch(patch);
  };
  const tabs: SettingsTab[] = (["run", "sub", "ctx"] as const).map((group) => ({
    id: group,
    label: t(`settings.runtime.group.${group}` as MessageKey),
    actions: (
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => reset(group)}>
        {t("settings.runtime.reset")}
      </button>
    ),
    content: (
      <div className="nd-settings-card">
        {FIELDS.filter((field) => field.group === group).map((field) => (
          <BudgetRow key={field.key} field={field} value={draft[field.key]} onChange={(n) => onPatch({ [field.key]: n })} />
        ))}
      </div>
    ),
  }));
  // daemon 生效配置：值来自 config.toml，单独一个 tab，免得和上面的预算项混在一起。
  tabs.push({
    id: "daemon",
    label: t("settings.runtime.group.daemon"),
    content: (
      <>
        {daemonLoaded && daemon === null ? (
          <p className="nd-settings-err">{t("settings.runtime.daemon.unavailable")}</p>
        ) : null}
        {daemon ? (
          <div className="nd-settings-card">
            {daemon.entries.map((entry) => (
              <DaemonConfigRow
                key={entry.key}
                entry={entry}
                value={daemonDraft[entry.key] ?? entry.value}
                onChange={(next) => {
                  setDaemonOk(false);
                  setDaemonDraft((prev) => ({ ...prev, [entry.key]: next }));
                }}
              />
            ))}
          </div>
        ) : null}
        {daemonErr ? <p className="nd-settings-err">{daemonErr}</p> : null}
        {daemonOk ? <p className="nd-settings-note">{t("settings.runtime.daemon.saved")}</p> : null}
      </>
    ),
  });
  return <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.runtime")} />;
}

/** u32 键的合法性：空、非整数、越过 min/max 都算非法。 */
function configValueInvalid(entry: ConfigEntryView, value: string): boolean {
  if (entry.kind === "path_list") return pathListInvalid(value);
  if (entry.kind !== "u32") return false;
  const min = entry.min === "" ? undefined : Number(entry.min);
  const max = entry.max === "" ? undefined : Number(entry.max);
  const parsed = Number(value);
  return (
    value.trim() === "" ||
    !Number.isInteger(parsed) ||
    (min !== undefined && parsed < min) ||
    (max !== undefined && parsed > max)
  );
}

/** 路径列表的合法路径：绝对路径（`/...`、`C:\...`）或 `~/` 开头；空行不计。
 *
 * 口径必须与 daemon 侧 `set_path_list` 一致：相对路径即便写进去也会被
 * `sandbox_extra_writable_paths` 静默丢弃，所以在这里就判非法，不留「写了没生效」。
 */
function isAbsoluteishPath(s: string): boolean {
  return s === "~" || s.startsWith("~/") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s);
}

function pathListInvalid(value: string): boolean {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .some((line) => !isAbsoluteishPath(line));
}

/** daemon 宽名单键的一行：值写进 `config.toml`（不是应用侧 settings），改动停下后自动保存。 */
function DaemonConfigRow({
  entry,
  value,
  onChange,
}: {
  entry: ConfigEntryView;
  value: string;
  onChange(next: string): void;
}) {
  const t = useT();
  const titleKey = `settings.runtime.daemon.${entry.key}` as MessageKey;
  const min = entry.min === "" ? undefined : Number(entry.min);
  const max = entry.max === "" ? undefined : Number(entry.max);
  const parsed = Number(value);
  const bad = configValueInvalid(entry, value);
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{t(titleKey)}</h4>
        <p>{t(`${titleKey}.hint` as MessageKey)}</p>
        {bad ? (
          <p className="nd-settings-err">
            {entry.kind === "path_list"
              ? t("settings.runtime.invalidPath")
              : t("settings.runtime.invalid", { min: min ?? 0 })}
          </p>
        ) : null}
      </div>
      <div className="nd-settings-control">
        {entry.kind === "path_list" ? (
          <textarea
            className={`nd-settings-paths ${bad ? "bad" : ""}`}
            aria-label={t(titleKey)}
            readOnly={entry.readonly}
            rows={3}
            spellCheck={false}
            placeholder={t("settings.runtime.pathsPlaceholder")}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        ) : entry.kind === "u32" && !entry.readonly ? (
          <div className={`nd-settings-stepper ${bad ? "bad" : ""}`}>
            <button
              type="button"
              aria-label={t("settings.runtime.stepDown")}
              disabled={bad || (min !== undefined && parsed <= min)}
              onClick={() => onChange(String(Math.max(min ?? parsed - 1, parsed - 1)))}
            >
              −
            </button>
            <input
              inputMode="numeric"
              aria-label={t(titleKey)}
              value={value}
              onChange={(e) => onChange(e.target.value)}
            />
            <button
              type="button"
              aria-label={t("settings.runtime.stepUp")}
              disabled={bad || (max !== undefined && parsed >= max)}
              onClick={() => onChange(String(Math.min(max ?? parsed + 1, parsed + 1)))}
            >
              +
            </button>
          </div>
        ) : (
          <input
            inputMode="numeric"
            aria-label={t(titleKey)}
            readOnly={entry.readonly}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
        <span className="nd-settings-unit">
          {entry.unit === "sec" ? t("settings.runtime.daemon.unit.sec") : entry.unit}
        </span>
      </div>
    </div>
  );
}

function BudgetRow({ field, value, onChange }: { field: Field; value: number; onChange(next: number): void }) {
  const t = useT();
  const title = t(`settings.runtime.${field.key}` as MessageKey);
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const parsed = Number(text);
  const bad = text.trim() === "" || !Number.isInteger(parsed) || parsed < field.min || parsed > field.max;
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{t(`settings.runtime.${field.key}.hint` as MessageKey)}</p>
        {bad ? <p className="nd-settings-err">{t("settings.runtime.invalid", { min: field.min })}</p> : null}
      </div>
      <div className="nd-settings-control">
        <div className={`nd-settings-stepper ${bad ? "bad" : ""}`}>
          <button
            type="button"
            aria-label={t("settings.runtime.stepDown")}
            onClick={() => onChange(Math.max(field.min, value - field.step))}
          >
            −
          </button>
          <input
            inputMode="numeric"
            aria-label={title}
            value={text}
            onChange={(e) => {
              const next = e.target.value;
              setText(next);
              const n = Number(next);
              if (Number.isInteger(n) && n >= field.min && n <= field.max) onChange(n);
            }}
          />
          <button
            type="button"
            aria-label={t("settings.runtime.stepUp")}
            onClick={() => onChange(Math.min(field.max, value + field.step))}
          >
            +
          </button>
        </div>
        <span className="nd-settings-unit">{t(`settings.runtime.${field.key}.unit` as MessageKey)}</span>
      </div>
    </div>
  );
}
