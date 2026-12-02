import { useI18n } from "../i18n";
import type { RunArtifact } from "../run-artifacts";
import { buildArtifactsHarnessModel } from "../harness-stream-kind";
import { Icon } from "./Icon";
import { HarnessStreamRow } from "./HarnessStreamRow";

interface Props {
  artifacts: RunArtifact[];
  /** 打开计划预览（计划产物走这条，和计划卡同一条通路）。 */
  onOpenPlan?: (payload: { callId: string; title: string; markdown: string }) => void;
  /** 打开普通产物文件。 */
  onOpenFile?: (path: string, line?: number, endLine?: number, openMode?: "diff" | "file") => void;
  /** 右栏有产物页签时只留一个入口：点它把右栏切到「产物」并定位到这一轮。 */
  onOpenArtifactsPanel?: () => void;
}

/** 入口条上一行能放下的文件名个数；再多就是 `+N`，具体的去右栏看。 */
const CHIP_NAMES = 3;

/**
 * 产物块：回答「这一轮交了什么」，与「文件变更」（改了什么、能撤销）并列。
 *
 * - **有右栏产物页时只有一行**：`[icon] 产物 · 3 个文件   a.html · b.png +1   查看全部 →`。
 *   产物清单本身由右栏承担，消息里不再摊开一份，避免同一份清单在同一屏出现两次；
 * - **没有右栏的宿主**（编辑器内聊天、VS Code）才退回可展开的清单：那时它是唯一的入口；
 * - 同一个文件可能同时出现在文件变更里，这是允许的：变更回答「改了什么」，这里回答「去哪打开」。
 */
export function RunArtifactsBlock({ artifacts, onOpenPlan, onOpenFile, onOpenArtifactsPanel }: Props) {
  const { t, tn } = useI18n();
  if (artifacts.length === 0) return null;
  const count = tn("files.count", artifacts.length);

  const open = (artifact: RunArtifact) => {
    if (artifact.plan) {
      if (onOpenPlan) {
        onOpenPlan(artifact.plan);
        return;
      }
    }
    if (artifact.path && onOpenFile) onOpenFile(artifact.path, undefined, undefined, "file");
  };

  if (onOpenArtifactsPanel) {
    const names = artifacts.slice(0, CHIP_NAMES).map((artifact) => artifact.name);
    const rest = artifacts.length - names.length;
    return (
      <button
        type="button"
        className="artifacts-entry"
        title={t("artifacts.chipHint")}
        onClick={onOpenArtifactsPanel}
      >
        <Icon name="artifacts" size={15} className="artifacts-entry-icon" />
        <span className="artifacts-entry-title">{t("artifacts.title")}</span>
        <span className="artifacts-entry-sep">·</span>
        <span className="artifacts-entry-count">{count}</span>
        <span className="artifacts-entry-sep">·</span>
        <span className="artifacts-entry-names">
          {names.join(" · ")}
          {rest > 0 ? ` · +${rest}` : ""}
        </span>
        <span className="artifacts-entry-cta">
          {t("artifacts.openInPanel")}
          <Icon name="arrowRight" size={12} />
        </span>
      </button>
    );
  }

  return (
    <details className="artifacts-harness-block">
      <summary className="artifacts-harness-summary">
        <Icon name="chevron" size={14} className="artifacts-harness-chev" />
        <HarnessStreamRow
          className="artifacts-harness-summary-row"
          model={buildArtifactsHarnessModel({
            tagLabel: t("artifacts.harnessTag"),
            name: t("artifacts.title"),
            meta: count,
          })}
          shimmerName={false}
        />
      </summary>
      <div className="artifacts-harness-body">
        <ul className="artifacts-harness-list" aria-label={t("artifacts.title")}>
          {artifacts.map((artifact) => {
            const openable = Boolean(artifact.plan && onOpenPlan) || Boolean(artifact.path && onOpenFile);
            return (
              <li key={artifact.id} className="artifacts-harness-row">
                <span className="artifacts-harness-kind">{artifact.badge}</span>
                {openable ? (
                  <button
                    type="button"
                    className="artifacts-harness-path"
                    title={artifact.path || artifact.name}
                    onClick={() => open(artifact)}
                  >
                    {artifact.name}
                  </button>
                ) : (
                  <span className="artifacts-harness-path is-muted" title={artifact.path || artifact.name}>
                    {artifact.name}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </details>
  );
}
