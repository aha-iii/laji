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
  /**
   * 会话登记的外部目录（composer 的「可写目录」区）。`undefined` = 宿主未接线，
   * 整块不渲染：读/写根由桌面端写进 `.laji/reference-dirs.json`，没有宿主就没有登记表。
   */
  referenceScopes?: ReadonlyArray<{ path: string; mode: "read" | "write" }>;
  /** 当前工作区根：列表里固定显示的第一行，只展示、不可操作。 */
  workspaceRoot?: string | null;
  onAddReferenceDir?(): void;
  onSetReferenceDirMode?(path: string, mode: "read" | "write"): void;
  onRemoveReferenceDir?(path: string): void;
}

/** 工具栏沙箱：单下拉（工作区读写 / 仅可查看 / 完全权限），与 + 菜单审批模式分开。 */
export function ComposerSandboxToggles({
  value,
  mode,
  disabled,
  onChange,
  referenceScopes,
  workspaceRoot,
  onAddReferenceDir,
  onSetReferenceDirMode,
  onRemoveReferenceDir,
}: Props) {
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
          footer={
            referenceScopes === undefined ? null : (
              <ReferenceDirsFooter
                scope={displayValue}
                scopes={referenceScopes}
                workspaceRoot={workspaceRoot ?? null}
                disabled={disabled === true}
                onAdd={onAddReferenceDir}
                onSetMode={onSetReferenceDirMode}
                onRemove={onRemoveReferenceDir}
              />
            )
          }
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

/**
 * 路径太长时只留末尾几级。
 *
 * 菜单只有 244px 宽，绝对路径在左侧截断会留下 `/Users/…` 这种没有识别信息的开头，
 * 真正区分条目的是末尾的目录名，所以省略号放前面。完整路径仍走 tooltip。
 */
function shortPath(path: string, levels: number): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length <= levels ? path : `…/${parts.slice(-levels).join("/")}`;
}

/**
 *
 * 只在工作区档展开：只读档根本不写文件，完全权限档已经不受工作区限制，
 * 两档都只给一句说明，不留一块空区。
 *
 * 第一行固定是当前工作区，只展示、不可操作（不可切模式、不可移除）——
 * 它不是登记项，而是间轴：下面那几行才是用户加的。
 */
function ReferenceDirsFooter({
  scope,
  scopes,
  workspaceRoot,
  disabled,
  onAdd,
  onSetMode,
  onRemove,
}: {
  scope: UiSandboxScope;
  scopes: ReadonlyArray<{ path: string; mode: "read" | "write" }>;
  workspaceRoot: string | null;
  disabled: boolean;
  onAdd?: () => void;
  onSetMode?: (path: string, mode: "read" | "write") => void;
  onRemove?: (path: string) => void;
}) {
  const t = useT();
  if (scope !== "workspace") return null;
  const workspaceName = workspaceRoot === null ? null : (workspaceRoot.split(/[\\/]/).filter(Boolean).pop() ?? workspaceRoot);
  return (
    <div className="sandbox-dirs">
      <div className="sandbox-dirs-head">
        <span>{t("composer.sandbox.dirs.head")}</span>
        <button
          type="button"
          className="sandbox-dirs-add"
          disabled={disabled || !onAdd}
          title={t("composer.sandbox.dirs.add")}
          aria-label={t("composer.sandbox.dirs.add")}
          onClick={() => onAdd?.()}
        >
          +
        </button>
      </div>
      {workspaceName === null ? null : (
        <div className="sandbox-dirs-row sandbox-dirs-row--workspace" title={workspaceRoot ?? undefined}>
          <span className="sandbox-dirs-path">{workspaceName}</span>
          <span className="sandbox-dirs-tag is-locked">{t("composer.sandbox.dirs.workspace")}</span>
        </div>
      )}
      {scopes.map((dir) => (
        <div className="sandbox-dirs-row" key={dir.path}>
          <span className="sandbox-dirs-path" title={dir.path}>
            {shortPath(dir.path, 2)}
          </span>
          <button
            type="button"
            className={`sandbox-dirs-tag is-${dir.mode}`}
            disabled={disabled || !onSetMode}
            title={t("composer.sandbox.dirs.toggleMode")}
            onClick={() => onSetMode?.(dir.path, dir.mode === "write" ? "read" : "write")}
          >
            {dir.mode === "write" ? t("composer.sandbox.dirs.write") : t("composer.sandbox.dirs.read")}
          </button>
          <button
            type="button"
            className="sandbox-dirs-remove"
            disabled={disabled || !onRemove}
            title={t("composer.sandbox.dirs.remove")}
            aria-label={t("composer.sandbox.dirs.remove")}
            onClick={() => onRemove?.(dir.path)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
