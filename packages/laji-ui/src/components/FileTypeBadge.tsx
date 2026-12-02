import { fileKindBadge, fileKindOf } from "../file-kind";

/**
 * 附件左侧的类型徽标：按扩展名显示 `XLSX` / `ZIP` / `MD` … 并各自配色，
 * 气泡与输入框共用，保证同一份附件在两处长得一样。
 */
export function FileTypeBadge({ path }: { path: string }) {
  return (
    <span className="file-type-badge" data-kind={fileKindOf(path)} aria-hidden="true">
      {fileKindBadge(path)}
    </span>
  );
}
