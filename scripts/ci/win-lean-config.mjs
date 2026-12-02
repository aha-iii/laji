#!/usr/bin/env node
// 生成 Windows 精简打包配置，供 CI 使用。
//
// 仓库未入库的开发资源（packs/plugins、samples/skin-packs、pack/internal-test）
// 在 fresh clone 上并不存在，而 electron-builder.yml 的 extraResources 会硬性引用
// 它们；libc++.dll / libunwind.dll 只存在于 llvm-mingw 交叉产物里，CI 用的是
// MSVC 原生构建。这里把这几条从 win.extraResources 摘掉，其余保持不变。
//
// 用法：node scripts/ci/win-lean-config.mjs
// 输出：apps/laji-agent/electron-builder.ci.yml

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const here = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.resolve(here, "../../apps/laji-agent");
const source = path.join(agentDir, "electron-builder.yml");
const output = path.join(agentDir, "electron-builder.ci.yml");

const DROP = [
  /packs[\\/]plugins/,
  /samples[\\/]skin-packs/,
  /pack[\\/]internal-test/,
  /libc\+\+\.dll$/,
  /libunwind\.dll$/,
];

const config = yaml.load(fs.readFileSync(source, "utf8"));
const kept = [];
const dropped = [];
for (const entry of config.win.extraResources) {
  const from = entry.from ?? "";
  if (DROP.some((re) => re.test(from))) dropped.push(from);
  else kept.push(entry);
}
config.win.extraResources = kept;
config.win.target = [{ target: "nsis", arch: ["x64"] }];

fs.writeFileSync(output, yaml.dump(config, { lineWidth: 120 }), "utf8");
console.log(`extraResources: ${kept.length + dropped.length} -> ${kept.length}`);
for (const from of dropped) console.log(`  dropped ${from}`);
