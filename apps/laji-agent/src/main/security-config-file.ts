// Read/write daemon config.toml security keys for Desktop.
// settings.json is the source of truth; config.toml is derived on save and at startup.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  normalizeAllowDomain,
  normalizeProtectedPath,
  normalizeRuleInput,
  readPermissionRules,
  syncSecurityConfig,
  type DesktopSecurityPolicy,
} from "../shared/security-config";
import { daemonConfigPath } from "./mcp-config-file";

export { daemonConfigPath };

export class SecurityConfigFile {
  constructor(readonly file: string = daemonConfigPath()) {}

  /** Throws when an entry is invalid — the save path surfaces it to the user. */
  sync(policy: DesktopSecurityPolicy): { changed: boolean; path: string } {
    for (const d of policy.networkAllowDomains) {
      if (normalizeAllowDomain(d) === null) {
        throw new Error(`invalid network allow domain: ${d}`);
      }
    }
    for (const p of policy.protectedExtra) {
      if (normalizeProtectedPath(p) === null) {
        throw new Error(`invalid protected path: ${p}`);
      }
    }
    for (const r of [...(policy.allowRules ?? []), ...(policy.denyRules ?? [])]) {
      // 规则写错会让 daemon **拒绝启动**（`RuleSet::parse_all` 不静默忽略），
      // 所以在写盘前就拦住，报错给设置页。
      if (normalizeRuleInput(r) !== r) {
        throw new Error(`invalid permission rule: ${r}`);
      }
    }
    let current: string | null;
    try {
      current = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") current = null;
      else throw e;
    }
    const { text, changed } = syncSecurityConfig(current, policy);
    if (!changed && current !== null) return { changed: false, path: this.file };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return { changed: true, path: this.file };
  }

  /**
   * 从既有配置里读回 `[permissions].allow` / `.deny`，供首次启动**接管**进 settings.json。
   *
   * 不这么做的话，用户手写在 config.toml 里的规则会在设置页第一次保存时被静默抹掉。
   */
  readPermissionRules(): { allow: string[]; deny: string[] } | null {
    let current: string;
    try {
      current = fs.readFileSync(this.file, "utf8");
    } catch {
      return null;
    }
    return readPermissionRules(current);
  }
}
