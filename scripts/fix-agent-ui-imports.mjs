// One-off: point laji-ui at @laji/client-core/shared instead of extension-relative paths.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../packages/laji-ui/src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(ent.name)) {
      let text = readFileSync(p, "utf8");
      const next = text
        .replace(/from "\.\.\/\.\.\/\.\.\/src\/shared\//g, 'from "@laji/client-core/shared/')
        .replace(/from "\.\.\/\.\.\/src\/shared\//g, 'from "@laji/client-core/shared/')
        .replace(/import\("\.\.\/\.\.\/src\/shared\//g, 'import("@laji/client-core/shared/');
      if (next !== text) writeFileSync(p, next);
    }
  }
}

walk(root);
console.log("fixed agent-ui shared imports under", root);
