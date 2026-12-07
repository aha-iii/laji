/**
 * 一部短剧在磁盘上的素材目录名：`名称-id`。
 *
 * 工作区（`Studio/default`）是所有短剧共用的，素材以前直接落在 `素材/角色/…`、
 * `素材/封面/…`，靠包里那张图的名字区分——两份包都带「封面.png」，后导入的
 * 就把上一部的图盖了，两张卡最后指向同一个文件。
 *
 * 现在每部剧一个目录：`素材/最后一班地铁-lq3f9k/角色/林知夏/定妆.png`。
 * 名称放在前面只为了在 Finder 里看得懂，真正保证不撞的是 id。
 * 老数据里的 `素材/角色/…` 路径照旧能读，不用迁移。
 */
export function dramaDirOf(id: string, name: string): string {
  const clean = name
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 40);
  const safeId = id.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "").trim();
  if (safeId === "") return clean === "" ? "未命名" : clean;
  return clean === "" ? safeId : `${clean}-${safeId}`;
}
