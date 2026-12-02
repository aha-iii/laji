/** Expert hub avatar helpers (id-based; display name may come from spawn `agent` + catalog later). */

import type { IconName } from "./components/Icon";

/**
 * 专家包 id → 角色 glyph（方案 A：前端映射表；未来 metadata.json 落 `icon` 字段后可被 B 方案覆盖）。
 * 未映射的 id 回落首字母 monogram（`expertIconLetter`）。
 */
const EXPERT_GLYPHS: Record<string, IconName> = {
  // 开发
  "software-developer": "code",
  "aicoding-arch-team": "users",
  "software-company": "building2",
  // 审查 / 验证 / 规划 / 调试 / 安全
  "code-reviewer": "scanSearch",
  verifier: "shield",
  "implementation-planner": "listChecks",
  "root-cause-debugger": "bug",
  "security-auditor": "shieldAlert",
  // 产品
  "product-prd-writer": "file",
  "product-ux-designer": "pencil",
  "product-user-researcher": "search",
  "product-design-team": "users",
  // 金融
  "finance-investment-analyst": "trendingUp",
  "finance-portfolio-advisor": "pieChart",
  "finance-report-analyst": "barChart3",
  "finance-research-team": "users",
  // 游戏
  "game-studio-team": "gamepad2",
  "game-level-designer": "layers",
  "game-numerics-designer": "sigma",
  "game-system-designer": "box",
  // 日常办公
  "daily-task-planner": "listChecks",
  "daily-meeting-scribe": "mic",
  "daily-doc-writer": "pencil",
  "daily-ops-team": "users",
};

/** 已映射专家的角色图标名；未知 id 返回 undefined（渲染层回落 monogram）。 */
export function expertIconName(id: string): IconName | undefined {
  return EXPERT_GLYPHS[id.trim().toLowerCase()];
}

/**
 * id → display label registry (e.g. member id 「software-engineer」 → 「码的好 · 工程师」).
 * Populated by the app shell from the experts IPC (`displayNames`); falls back to Title Case.
 */
let expertDisplayNames: Record<string, string> = {};

/** member id → owning team display label (e.g. 「software-engineer」 → 「软件开发团队」). */
let expertMemberTeams: Record<string, string> = {};

export function setExpertDisplayNames(
  map: Record<string, string> | undefined,
  memberTeams?: Record<string, string>,
): void {
  expertDisplayNames = map && typeof map === "object" ? map : {};
  expertMemberTeams = memberTeams && typeof memberTeams === "object" ? memberTeams : {};
}

export function expertRegistryDisplayName(id: string): string | undefined {
  return expertDisplayNames[id];
}

/** Owning team label for a team member id (empty when the id is a standalone expert). */
export function expertTeamName(id: string): string {
  return expertMemberTeams[id] ?? "";
}

export function expertAvatarHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

export function expertIconLetter(id: string): string {
  const parts = id.split("-").filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return (id[0] ?? "?").toUpperCase();
}

/** Registry label first (real member name), Title Case of the id as fallback. */
export function expertIdDisplayName(id: string): string {
  const fromRegistry = expertDisplayNames[id];
  if (fromRegistry) return fromRegistry;
  const parts = id.split("-").filter(Boolean);
  if (parts.length === 0) return id;
  return parts.map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}
