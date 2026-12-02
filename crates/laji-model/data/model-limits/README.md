# 模型输出上限内置表（max_output_tokens）

把「每家模型单次能写多少 token」维护成一份本地表，在**发起工具调用之前**做校验与截断预防。
直接解决上一轮那类故障：单次输出超限 → 参数 JSON 被腰斩 → 重试空转 → 断轮。

---

## 一、业界确实有内置表，三条来源路线

| 路线 | 代表 | 覆盖 | 能否拿到 output 上限 |
|---|---|---|---|
| **社区统一表** | LiteLLM `model_prices_and_context_window.json` | 89 provider / 3000+ 模型 | ✅ 有 `max_output_tokens` |
| **社区统一表** | models.dev `api.json` | 社区 TOML，opencode 在用 | ✅ `limit.output` |
| **官方 API 元数据** | Gemini `models.list` | 仅 Google | ✅ `outputTokenLimit`（唯一官方直给） |
| **官方 API 元数据** | OpenRouter `/api/v1/models` | 中转聚合 | ✅ `top_provider.max_completion_tokens` |
| **自家静态表** | 各团队自己写死 | 只覆盖自用模型 | 需人工维护，会腐化 |

**各家官方实际能拿到什么：**

| 厂商 | models 端点 | 含输出上限 | 结论 |
|---|---|---|---|
| Google Gemini | `generativelanguage.googleapis.com/v1beta/models` | ✅ `outputTokenLimit` | 可直接拉，唯一官方源 |
| OpenAI | `/v1/models` | ❌ | 只能靠 LiteLLM |
| Anthropic | 无公开 API | ❌ | 只能靠 LiteLLM |
| xAI / Groq / Cerebras / Fireworks | 有 models 端点 | ❌ | 只能靠 LiteLLM |
| Together AI | 有，含价格 | ❌ | 价格可直接拉 |
| OpenRouter | 有 | ✅ | 实时，适合中转场景 |

**结论**：不要自己写死。以 **LiteLLM 表为主源**、**models.dev 为备源**、**本地覆盖层为修正**。

---

## 二、本套件

```
model-limits/
├── refresh.mjs                      一键刷新：下载 → 抽取 → 生成（多源自动回退）
├── build-table.mjs                  3 MB 原始表 → 345 KB 精简表 + 可疑值标记
├── resolve-limit.mjs                查询器：8 级回退链 + suggestSafeOutput()
├── gen-artifacts.mjs                生成精选表 + 可视化总览
├── model-output-limits.json         全量表（89 provider / 3038 模型 / 345 KB）
├── model-output-limits.curated.json 精选表（14 家 / 211 模型 / 23 KB）← 适合内嵌
├── model-output-limits.json         全量表（89 provider / 3038 模型 / 345 KB）← 当前实际内嵌的就是它
├── index.html                       离线可视化总览
└── litellm_raw.json                 上游原始表（缓存，勿手工编辑）
```

> `litellm_raw.json`（3 MB 上游缓存）**不入库**，`node refresh.mjs` 会重新下载。

### 使用

```bash
node refresh.mjs                                   # 刷新（建议每月或按需）
node resolve-limit.mjs gpt-5.2 claude-sonnet-4-5   # 查询单个模型
```

```js
import { resolveLimit, suggestSafeOutput } from './resolve-limit.mjs';

const r = suggestSafeOutput('claude-sonnet-4-5-20250929');
// { out: 64000, suggested_out: 16384, matched_by: 'exact', confidence: 'high', ... }
```

---

## 三、查询回退链（命中率的关键）

裸模型名千奇百怪（带日期、带 `-latest`、带中转前缀），精确匹配必然漏。逐级回退：

1. **本地覆盖层** `OVERRIDES` —— 修上游滞后与中转差异，优先级最高
2. **精确匹配** `provider/model` 前缀形式
3. **跨 provider 精确扫描** —— 多命中时按「原厂 > 中转/聚合商 > 路径更短 > out 更大」排序
4. **小写归一化**
5. **逐级去后缀** —— 剥 `-20250929` / `-latest` / `-preview` 后重试
6. **家族前缀** —— 最短扩展名优先，避免撞上远期变体
7. **provider 默认值**
8. **全局兜底 4096** —— 宁可少写，也不触发截断

第 1 步是**必须保留的人工入口**：自动化拿不到的真实上限，就在 `OVERRIDES` 里钉死。

---

## 四、坑：上游数据是脏的

实测 3038 条里有 **551 条可疑值**——上游把 `max_tokens` 同时塞进 `in` 和 `out`，于是出现
`mistral/mistral-large-latest` 的 `out = 262144`（等于上下文窗口，明显失真）。

处置：
- 抽取时对 `out === in && out > 65536` 打 `suspect: 1` 标记；
- 查询时降级为 `confidence: 'low'`，`matched_by` 追加 `(suspect)`；
- `suggestSafeOutput()` 遇到可疑值退回 provider 保守默认，**不采信原值**。

**这就是「有表」和「表能用」的区别**——不做净化，内置表会把错误放大到每一次调用。

---

## 五、集成建议：接到工具调用前的闸门

```
模型要发工具调用
   ↓
估算 args token 数  ── 超阈值 ──► 拒绝 + 回喂「请拆成 N 段追加写」
   ↓ 未超
查内置表取 out 上限
   ↓
按 min(out × 0.8, hardCap) 设定本次 max_tokens
   ↓
发送；若仍 stop_reason=length → 落盘已产出部分 + 记录 offset → 发续写请求（不原样重试）
```

---

### Laji 这边的落地

- 表随 `laji-model` 编译进二进制：`crates/laji-model/src/model_limits.rs` 用 `include_str!`
  内嵌本目录的 `model-output-limits.json`，首次查询时惰性解析（`OnceLock`）。
- 查询链在 Rust 侧完整重写（`resolve_limit` / `output_ceiling`），8 级回退与本文档一致；
  人工入口是同名的 `OVERRIDES` 常量，在 `model_limits.rs` 顶部。
- **只降不升**：`output_ceiling()` 只在命中可信值时才返回 `Some`，调用方
  （`openai_adapter.rs` / `anthropic.rs` 的 `request_max_tokens`）拿它和预算取 `min`。
  家族前缀 / provider 默认 / 全局兜底 / 上游脏值这些猜测一律返回 `None`，保持调用方原值——
  宁可漏判，不可误判：误判会把一个本来能用的模型压到 4096。
- 与 `suggestSafeOutput()` 的「`out × 0.8` 顶格用满」不同：Laji 侧**不做上调**。本案的故障
  是单次输出太长，放宽上限正是要抑制的方向。
- 应用层的闸门不在这张表里，在 `crates/laji-tools/src/edit_common.rs::MAX_CALL_CONTENT_BYTES`
  （12 KiB，`write_file` / `apply_patch` / `edit_files` 共闸）与
  `crates/laji-system-prompt/src/sections/tools/file_io.rs` 的 File I/O 硬约束。

---

## 六、维护契约

| 项 | 做法 |
|---|---|
| 刷新频率 | 每月一次，或新模型上线后手动 `node refresh.mjs` |
| 主源 | LiteLLM 表（经 jsdelivr CDN 镜像，见下） |
| 备源 | models.dev `api.json` |
| 数据校验 | 刷新时强制 `JSON.parse` 通过才落盘；`< 100 KB` 视为异常拒绝 |
| 人工修正 | 一律写进 `resolve-limit.mjs` 的 `OVERRIDES`，**不要改生成物** |
| 人工修正（Rust 侧） | 同样写进 `crates/laji-model/src/model_limits.rs` 的 `OVERRIDES`；改完跑 `cargo test -p laji-model` |
| 回归 | `node resolve-limit.mjs` 无参数即跑内置样例，输出应稳定 |

### 环境注意事项（踩过的坑）

- **`raw.githubusercontent.com` 在本机不可达** → 走 `cdn.jsdelivr.net/gh/BerriAI/litellm@main/...` 镜像；备选 `gcore.` / `fastly.` 前缀。
- **Windows 上 Node 里 `execFileSync('curl', ...)` 会 `spawnSync EBUSY`** → 改用 Node 22 内置 `fetch`，已在 `refresh.mjs` 中落地。
