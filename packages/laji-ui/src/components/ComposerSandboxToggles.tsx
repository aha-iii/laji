import { useMemo, useState } from "react";

import type { UiSandboxScope } from "@laji/client-core/shared/run-policy";
import type { UiMode } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { ComposerPicker, type PickerOption } from "./ComposerPicker";
import { FullPermissionConfirmModal, isFullPermissionConfirmed } from "./FullPermissionConfirmModal";

const SCOPES: UiSandboxScope[] = ["workspace", "read_only", "unrestricted"];

interface Props {
  value: UiSandboxScope;
  mode: UiMode;
  disabled?: boolean;
  onChange(scope: UiSandboxScope): void;
}

/** 工具栏沙箱：单下拉（工作区读写 / 仅可查看 / 完全权限），与 + 菜单审批模式分开。 */
export function ComposerSandboxToggles({ value, mode, disabled, onChange }: Props) {
  const t = useT();
  const [fullOpen, setFullOpen] = useState(false);
  const [pendingScope, setPendingScope] = useState<UiSandboxScope | null>(null);
  const planLocksReadonly = mode === "plan" || mode === "readonly";
  const pickerDisabled = disabled || planLocksReadonly;

  const options = useMemo((): PickerOption[] => {
    return SCOPES.map((id) => ({
      id,
      label:
        id === "workspace"
          ? t("composer.sandbox.workspace.label")
          : id === "read_only"
            ? t("composer.sandbox.readOnly.label")
            : t("composer.sandbox.full.label"),
      hint:
        id === "workspace"
          ? t("composer.sandbox.workspace.hint")
          : id === "read_only"
            ? t("composer.sandbox.readOnly.hint")
            : t("composer.sandbox.full.hint"),
    }));
  }, [t]);

  const displayValue = planLocksReadonly ? "read_only" : value;

  const applyScope = (scope: UiSandboxScope) => {
    if (scope === "unrestricted" && !isFullPermissionConfirmed()) {
      setPendingScope(scope);
      setFullOpen(true);
      return;
    }
    onChange(scope);
  };

  const closeFullModal = () => {
    setFullOpen(false);
    setPendingScope(null);
  };

  const confirmFull = () => {
    if (pendingScope !== "unrestricted") return;
    closeFullModal();
    onChange("unrestricted");
  };

  return (
    <>
      <div
        className={`composer-sandbox-picker${displayValue === "unrestricted" ? " composer-sandbox-picker--full" : ""}`}
      >
        <ComposerPicker
          value={displayValue}
          options={options}
          onChange={(id) => applyScope(id as UiSandboxScope)}
          disabled={pickerDisabled}
          ariaLabel={t("composer.sandbox.aria")}
          fallbackLabel={t("composer.sandbox.workspace.label")}
          showOptionHints
          leadIcon="shield"
          adaptiveLabel
        />
      </div>
      <FullPermissionConfirmModal
        open={fullOpen}
        titleId="composer-full-title"
        onClose={closeFullModal}
        onConfirm={confirmFull}
      />
    </>
  );
}
