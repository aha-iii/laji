/**
 * 卡面简介的清洗。
 *
 * 项目包里的人设是 markdown（`# 林知夏` / `## 外形` / `---` / `- 沈屿：…`），
 * 早期导进来的卡把整份原文存成了 desc，卡上就满屏 `#`。展示前把标记剥掉，
 * 老的卡不重导也能看；编辑框里仍然是原文，改字不受影响。
 *
 * 主进程（cast-pack.ts 的 plainTextOf）有一份同逻辑的实现，那边在导入时就把
 * 简介压成一句话；渲染层这份是给已经存在 localStorage 里的老数据兜底。
 */
export function plainDesc(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}#{1,6}[^\n]*$/gm, "")
    .replace(/^\s{0,3}[-*_]{3,}\s*$/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
