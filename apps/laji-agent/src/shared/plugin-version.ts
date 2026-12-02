/**
 * 版本号比较，只服务一个问题：「市场里这一版比本地装的新吗」。
 *
 * 不引 semver 包，因为市场里的 version 是各路作者手写的（`1.1.1`、`v0.4.2`、
 * `2024.10`、`1.0.0-beta.2`），semver 遇到不合规写法直接抛错；而这里要的退化行为
 * 是「比不出大小就当相等」——宁可少提示一次更新，也不能把比本地旧的包标成
 * 可更新，那等于诱导用户降级。
 *
 * 规则：按 `.` `-` `+` 切段，两边都是纯数字就按数值比（`1.10 > 1.9`），
 * 缺段补 0（`1.2 == 1.2.0`），预发布标识（`-beta`）排在同号正式版之前。
 */

function segments(version: string): string[] {
  return version
    .trim()
    .replace(/^[vV]/, "")
    .split(/[.+-]/)
    .filter((part) => part !== "");
}

function numeric(part: string): number | null {
  return /^\d+$/.test(part) ? Number(part) : null;
}

/** a 比 b：新返回 1，旧返回 -1，相等（或无法比较）返回 0。 */
export function comparePluginVersions(a: string, b: string): number {
  const left = segments(a);
  const right = segments(b);
  if (left.length === 0 || right.length === 0) return 0;
  const width = Math.max(left.length, right.length);
  for (let i = 0; i < width; i += 1) {
    const l = left[i] ?? "0";
    const r = right[i] ?? "0";
    const ln = numeric(l);
    const rn = numeric(r);
    if (ln !== null && rn !== null) {
      if (ln !== rn) return ln < rn ? -1 : 1;
      continue;
    }
    // 只有一边是数字：数字段更新（1.0.0-beta < 1.0.0）。
    if (ln !== null) return 1;
    if (rn !== null) return -1;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/** 市场里的 `candidate` 是否严格新于本地 `current`。任一为空 → false。 */
export function isVersionNewer(candidate: string | undefined, current: string | undefined): boolean {
  if (candidate === undefined || current === undefined) return false;
  if (candidate.trim() === "" || current.trim() === "") return false;
  return comparePluginVersions(candidate, current) > 0;
}
