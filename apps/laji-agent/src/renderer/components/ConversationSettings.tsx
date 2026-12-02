import { useEffect, useState } from "react";

import type { DesktopSettings, TodosHintMode } from "../../shared/settings";
import type { ComposerBusyPolicy, ComposerQueuedSendPolicy, ConversationUsageSummary, ConversationRenderMode } from "../../shared/conversation-prefs";
import { useT } from "../i18n";
import { SettingsTabs } from "./SettingsTabs";
import type { SettingsTab } from "./SettingsTabs";

interface Props {
  draft: DesktopSettings;
  onCommit(patch: Partial<DesktopSettings>): void;
}

export function ConversationSettings({ draft, onCommit }: Props) {
  const t = useT();
  // 「排队时的发送时机」只在「排队等待」档下有意义：并行档不排队。
  const sendTimingDisabled = draft.composerBusyPolicy !== "queue";
  const tabs: SettingsTab[] = [
    {
      id: "send",
      label: t("settings.conversation.group.send"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.ctrlEnter")}
            hint={t("settings.conversation.ctrlEnter.hint")}
            checked={draft.composerCtrlEnterSend}
            onChange={(composerCtrlEnterSend) => onCommit({ composerCtrlEnterSend })}
          />
        </div>
      ),
    },
    {
      id: "live",
      label: t("settings.conversation.group.live"),
      content: (
        <div className="nd-settings-card">
          <SelectRow
            title={t("settings.conversation.busy")}
            hint={t("settings.conversation.busy.hint")}
            value={draft.composerBusyPolicy}
            options={[
              { id: "queue", label: t("settings.conversation.busy.queue") },
              { id: "parallel", label: t("settings.conversation.busy.parallel") },
            ]}
            onChange={(composerBusyPolicy) => onCommit({ composerBusyPolicy: composerBusyPolicy as ComposerBusyPolicy })}
          />
          <SelectRow
            title={t("settings.conversation.queuedSend")}
            hint={t("settings.conversation.queuedSend.hint")}
            value={draft.composerQueuedSendPolicy}
            disabled={sendTimingDisabled}
            muted={sendTimingDisabled}
            options={[
              { id: "interrupt", label: t("settings.conversation.queuedSend.interrupt") },
              { id: "wait", label: t("settings.conversation.queuedSend.wait") },
            ]}
            onChange={(composerQueuedSendPolicy) =>
              onCommit({ composerQueuedSendPolicy: composerQueuedSendPolicy as ComposerQueuedSendPolicy })
            }
          />
          <ToggleRow
            title={t("settings.conversation.resume")}
            hint={t("settings.conversation.resume.hint")}
            checked={draft.resumeRunsAfterReconnect}
            onChange={(resumeRunsAfterReconnect) => onCommit({ resumeRunsAfterReconnect })}
          />
          <ToggleRow
            title={t("settings.conversation.planAutoExecute")}
            hint={t("settings.conversation.planAutoExecute.hint")}
            checked={draft.planApproveAutoExecute}
            onChange={(planApproveAutoExecute) => onCommit({ planApproveAutoExecute })}
          />
          <ToggleRow
            title={t("settings.conversation.livePolicySwitch")}
            hint={t("settings.conversation.livePolicySwitch.hint")}
            checked={draft.livePolicySwitch}
            onChange={(livePolicySwitch) => onCommit({ livePolicySwitch })}
          />
        </div>
      ),
    },
    {
      id: "view",
      label: t("settings.conversation.group.view"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.memoryRows")}
            hint={t("settings.conversation.memoryRows.hint")}
            checked={draft.showMemoryRows}
            onChange={(showMemoryRows) => onCommit({ showMemoryRows })}
          />
          <ToggleRow
            title={t("settings.conversation.compactRows")}
            hint={t("settings.conversation.compactRows.hint")}
            checked={draft.showCompactRows}
            onChange={(showCompactRows) => onCommit({ showCompactRows })}
          />
          <SelectRow
            title={t("settings.conversation.usageSummary")}
            hint={t("settings.conversation.usageSummary.hint")}
            value={draft.conversationUsageSummary}
            options={[
              { id: "auto", label: t("settings.conversation.usageSummary.auto") },
              { id: "always", label: t("settings.conversation.usageSummary.always") },
              { id: "never", label: t("settings.conversation.usageSummary.never") },
            ]}
            onChange={(conversationUsageSummary) =>
              onCommit({ conversationUsageSummary: conversationUsageSummary as ConversationUsageSummary })
            }
          />
          <ToggleRow
            title={t("settings.conversation.runStatusBar")}
            hint={t("settings.conversation.runStatusBar.hint")}
            checked={draft.showRunStatusBar}
            onChange={(showRunStatusBar) => onCommit({ showRunStatusBar })}
          />
        </div>
      ),
    },
    {
      // 待办清单：档位 + 自动门槛。门槛只在「按需」档有意义，其余档置灰。
      id: "todos",
      label: t("settings.conversation.group.todos"),
      content: (
        <div className="nd-settings-card">
          <SelectRow
            title={t("settings.conversation.todosHint")}
            hint={t("settings.conversation.todosHint.hint")}
            value={draft.todosHint}
            options={[
              { id: "auto", label: t("settings.conversation.todosHint.auto") },
              { id: "always", label: t("settings.conversation.todosHint.always") },
              { id: "off", label: t("settings.conversation.todosHint.off") },
            ]}
            onChange={(todosHint) => onCommit({ todosHint: todosHint as TodosHintMode })}
          />
          <NumberRow
            title={t("settings.conversation.todosMinSteps")}
            hint={t("settings.conversation.todosMinSteps.hint")}
            unit={t("settings.conversation.todosMinSteps.unit")}
            value={draft.todosMinSteps}
            min={2}
            max={10}
            step={1}
            disabled={draft.todosHint !== "auto"}
            muted={draft.todosHint !== "auto"}
            onChange={(todosMinSteps) => onCommit({ todosMinSteps })}
          />
        </div>
      ),
    },
    {
      // 过程显示：开关 + 最近展开轮数，关闭时数字行置灰。
      id: "process",
      label: t("settings.conversation.group.process"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.processCollapsed")}
            hint={t("settings.conversation.processCollapsed.hint")}
            checked={draft.processDefaultCollapsed}
            onChange={(processDefaultCollapsed) => onCommit({ processDefaultCollapsed })}
          />
          <NumberRow
            title={t("settings.conversation.processKeepRecent")}
            hint={t("settings.conversation.processKeepRecent.hint")}
            unit={t("settings.conversation.processKeepRecent.unit")}
            value={draft.processKeepRecentTurns}
            min={0}
            max={50}
            step={1}
            disabled={!draft.processDefaultCollapsed}
            muted={!draft.processDefaultCollapsed}
            onChange={(processKeepRecentTurns) => onCommit({ processKeepRecentTurns })}
          />
        </div>
      ),
    },
    {
      // 记忆画像归纳：开关 + 两个阈值，关闭时两个数字行置灰。
      id: "memoryInduction",
      label: t("settings.conversation.group.memoryInduction"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.memoryInduction")}
            hint={t("settings.conversation.memoryInduction.hint")}
            checked={draft.memoryInductionEnabled}
            onChange={(memoryInductionEnabled) => onCommit({ memoryInductionEnabled })}
          />
          <NumberRow
            title={t("settings.conversation.memoryInductionMinSessions")}
            hint={t("settings.conversation.memoryInductionMinSessions.hint")}
            unit={t("settings.conversation.memoryInductionMinSessions.unit")}
            value={draft.memoryInductionMinSessions}
            min={1}
            max={1000}
            step={1}
            disabled={!draft.memoryInductionEnabled}
            muted={!draft.memoryInductionEnabled}
            onChange={(memoryInductionMinSessions) => onCommit({ memoryInductionMinSessions })}
          />
          <NumberRow
            title={t("settings.conversation.memoryInductionIntervalHours")}
            hint={t("settings.conversation.memoryInductionIntervalHours.hint")}
            unit={t("settings.conversation.memoryInductionIntervalHours.unit")}
            value={draft.memoryInductionIntervalHours}
            min={1}
            max={168}
            step={1}
            disabled={!draft.memoryInductionEnabled}
            muted={!draft.memoryInductionEnabled}
            onChange={(memoryInductionIntervalHours) => onCommit({ memoryInductionIntervalHours })}
          />
        </div>
      ),
    },
    {
      // 只影响打开速度与滚动/流式流畅度的项集中一块，和纯显示开关分开。
      id: "performance",
      label: t("settings.conversation.group.performance"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.lazyHistory")}
            hint={t("settings.conversation.lazyHistory.hint")}
            checked={draft.conversationLazyHistory}
            onChange={(conversationLazyHistory) => onCommit({ conversationLazyHistory })}
          />
          <SelectRow
            title={t("settings.conversation.immediateTurns")}
            hint={t("settings.conversation.immediateTurns.hint")}
            value={String(draft.conversationImmediateTurns)}
            options={[
              { id: "1", label: t("settings.conversation.immediateTurns.1") },
              { id: "2", label: t("settings.conversation.immediateTurns.2") },
              { id: "3", label: t("settings.conversation.immediateTurns.3") },
              { id: "6", label: t("settings.conversation.immediateTurns.6") },
            ]}
            onChange={(next) => onCommit({ conversationImmediateTurns: Number(next) })}
          />
          <SelectRow
            title={t("settings.conversation.renderMode")}
            hint={t("settings.conversation.renderMode.hint")}
            value={draft.conversationRenderMode}
            options={[
              { id: "window", label: t("settings.conversation.renderMode.window") },
              { id: "fold", label: t("settings.conversation.renderMode.fold") },
              { id: "full", label: t("settings.conversation.renderMode.full") },
            ]}
            onChange={(conversationRenderMode) =>
              onCommit({ conversationRenderMode: conversationRenderMode as ConversationRenderMode })
            }
          />
        </div>
      ),
    },
    {
      id: "composer",
      label: t("settings.conversation.group.composer"),
      content: (
        <div className="nd-settings-card">
          <ToggleRow
            title={t("settings.conversation.composerHide.memory")}
            hint={t("settings.conversation.composerHide.memory.hint")}
            checked={draft.composerHidden.memory}
            onChange={(memory) => onCommit({ composerHidden: { ...draft.composerHidden, memory } })}
          />
          <ToggleRow
            title={t("settings.conversation.composerHide.sandbox")}
            hint={t("settings.conversation.composerHide.sandbox.hint")}
            checked={draft.composerHidden.sandbox}
            onChange={(sandbox) => onCommit({ composerHidden: { ...draft.composerHidden, sandbox } })}
          />
          <ToggleRow
            title={t("settings.conversation.composerHide.mode")}
            hint={t("settings.conversation.composerHide.mode.hint")}
            checked={draft.composerHidden.mode}
            onChange={(mode) => onCommit({ composerHidden: { ...draft.composerHidden, mode } })}
          />
        </div>
      ),
    },
  ];
  return <SettingsTabs tabs={tabs} ariaLabel={t("settings.nav.conversation")} />;
}

function ToggleRow({
  title,
  hint,
  checked,
  onChange,
}: {
  title: string;
  hint: string;
  checked: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <div className="nd-settings-row">
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <label className="nd-switch">
        <input type="checkbox" checked={checked} aria-label={title} onChange={(e) => onChange(e.target.checked)} />
        <span className="nd-switch-track" />
      </label>
    </div>
  );
}

function SelectRow({
  title,
  hint,
  value,
  options,
  onChange,
  disabled = false,
  muted = false,
}: {
  title: string;
  hint: string;
  value: string;
  options: { id: string; label: string }[];
  onChange(id: string): void;
  disabled?: boolean;
  muted?: boolean;
}) {
  return (
    <div className={`nd-settings-row${muted ? " nd-settings-row--muted" : ""}`}>
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
      </div>
      <select
        className="nd-settings-select"
        value={value}
        disabled={disabled}
        aria-label={title}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function NumberRow({
  title,
  hint,
  unit,
  value,
  min,
  max,
  step,
  onChange,
  disabled = false,
  muted = false,
}: {
  title: string;
  hint: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange(next: number): void;
  disabled?: boolean;
  muted?: boolean;
}) {
  const t = useT();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const parsed = Number(text);
  const bad = text.trim() === "" || !Number.isInteger(parsed) || parsed < min || parsed > max;
  return (
    <div className={`nd-settings-row${muted ? " nd-settings-row--muted" : ""}`}>
      <div>
        <h4>{title}</h4>
        <p>{hint}</p>
        {bad ? <p className="nd-settings-err">{t("settings.conversation.numberInvalid", { min, max })}</p> : null}
      </div>
      <div className="nd-settings-control">
        <div className={`nd-settings-stepper ${bad ? "bad" : ""}`}>
          <button type="button" aria-label="-" disabled={disabled} onClick={() => onChange(Math.max(min, value - step))}>
            −
          </button>
          <input
            inputMode="numeric"
            aria-label={title}
            value={text}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value;
              setText(next);
              const n = Number(next);
              if (Number.isInteger(n) && n >= min && n <= max) onChange(n);
            }}
          />
          <button type="button" aria-label="+" disabled={disabled} onClick={() => onChange(Math.min(max, value + step))}>
            +
          </button>
        </div>
        <span className="nd-settings-unit">{unit}</span>
      </div>
    </div>
  );
}
