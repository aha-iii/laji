// 把 DSH 厂商/模型清单（Markdown）转成两个内置目录文件：
//   shared/provider-catalog.ts  —— 厂商元数据（main + renderer 共用）
//   renderer/shared/model-catalog.ts —— 每个厂商的模型清单（只有 renderer 需要全量）
// 一次性数据搬运脚本；重跑需要新的清单文档。
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const [, , srcPath, outVendors, outModels] = process.argv;
const md = readFileSync(srcPath, "utf8");
const lines = md.split(/\r?\n/);

/** 第三节：| # | `id` | 显示名 | 对话 | 图像 | 鉴权 | */
const vendors = new Map();
for (const line of lines) {
  const m = /^\|\s*\d+\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\d*)\s*\|\s*([^|]*?)\s*\|$/.exec(line.trim());
  if (!m) continue;
  vendors.set(m[1], {
    id: m[1],
    label: m[2],
    chatCount: Number(m[3]),
    imageCount: m[4] === "" ? 0 : Number(m[4]),
    auth: m[5],
    endpoint: "",
    models: [],
  });
}

/** 第四节：### 名称（`id`，N 个） + 端点行 + 模型表 */
let cur = null;
for (const line of lines) {
  const h = /^###\s+(.+?)（`([^`]+)`，(\d+)\s*个）/.exec(line.trim());
  if (h) {
    cur = vendors.get(h[2]) ?? null;
    continue;
  }
  if (!cur) continue;
  const ep = /^端点：(.+?)\s*｜\s*鉴权：(.+)$/.exec(line.trim());
  if (ep) {
    const raw = ep[1].trim();
    cur.endpoint = /^https?:\/\//.test(raw) ? raw : "";
    if (cur.auth.trim() === "") cur.auth = ep[2].trim();
    continue;
  }
  const row = /^\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|\s*([^|]*?)\s*\|\s*(✓?)\s*\|$/.exec(line.trim());
  if (row) cur.models.push({ id: row[1], name: row[2], context: row[3], reasoning: row[4] === "✓" });
}

const list = [...vendors.values()];
const missing = list.filter((v) => v.models.length === 0);
if (missing.length > 0) {
  console.error("vendors without models:", missing.map((v) => v.id));
  process.exit(1);
}

const vendorOut = `// 内置模型厂商目录。由厂商清单文档生成，请勿手改 —— 要改清单请重跑生成脚本。
// 端点为空字符串表示该厂商没有固定端点（区域化 / 账号网关），添加时需用户填写。

export interface CatalogVendor {
  readonly id: string;
  readonly label: string;
  /** 厂商端点，作为「添加服务商」的预填值；空字符串 = 需用户填写。 */
  readonly endpoint: string;
  /** 鉴权方式说明（环境变量名 / OAuth）。 */
  readonly auth: string;
  /** 对话模型数（选择器可选项）。 */
  readonly chatCount: number;
  /** 图像模型数，仅用于说明。 */
  readonly imageCount: number;
  /** 该厂商走哪种 wire 协议；端点以 /anthropic 结尾的走 anthropic。 */
  readonly wire: "openai_compatible" | "anthropic";
  /** 默认模型（目录第一条）。 */
  readonly defaultModelId: string;
  /** 推荐模型（目录前 8 条），「添加服务商」一次性写入的对象。 */
  readonly recommended: readonly string[];
}

export const CATALOG_VENDORS: readonly CatalogVendor[] = [
${list.map((v) => {
  const wire = /\/anthropic\/?$/.test(v.endpoint) || v.id.startsWith("anthropic") ? "anthropic" : "openai_compatible";
  const recommended = v.models.slice(0, 8).map((m) => m.id);
  return `  { id: ${JSON.stringify(v.id)}, label: ${JSON.stringify(v.label)}, endpoint: ${JSON.stringify(v.endpoint)}, auth: ${JSON.stringify(v.auth)}, chatCount: ${v.chatCount}, imageCount: ${v.imageCount}, wire: ${JSON.stringify(wire)}, defaultModelId: ${JSON.stringify(v.models[0].id)}, recommended: [${recommended.map((r) => JSON.stringify(r)).join(", ")}] },`;
}).join("\n")}
];

export function catalogVendor(id: string): CatalogVendor | undefined {
  return CATALOG_VENDORS.find((v) => v.id === id);
}
`;

const modelsOut = `// 每个厂商的模型清单（id / 名称 / 上下文 / 是否推理）。由厂商清单文档生成，请勿手改。

export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  readonly context: string;
  readonly reasoning: boolean;
}

export const CATALOG_MODELS: Readonly<Record<string, readonly CatalogModel[]>> = {
${list
  .map(
    (v) =>
      `  ${JSON.stringify(v.id)}: [\n${v.models
        .map(
          (m) =>
            `    { id: ${JSON.stringify(m.id)}, name: ${JSON.stringify(m.name)}, context: ${JSON.stringify(m.context)}, reasoning: ${m.reasoning} },`,
        )
        .join("\n")}\n  ],`,
  )
  .join("\n")}
};
`;

mkdirSync(dirname(outVendors), { recursive: true });
mkdirSync(dirname(outModels), { recursive: true });
writeFileSync(outVendors, vendorOut);
writeFileSync(outModels, modelsOut);

const total = list.reduce((a, v) => a + v.models.length, 0);
console.log(`vendors: ${list.length}, models: ${total}`);
console.log(`no endpoint: ${list.filter((v) => v.endpoint === "").map((v) => v.id).join(", ")}`);
console.log(`bytes: vendors ${vendorOut.length}, models ${modelsOut.length}`);
