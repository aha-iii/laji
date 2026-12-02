import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  AUTO_MODELS,
  AUTO_MODEL_IDS,
  autoHiddenProfileNames,
  autoRoutingProfile,
  withAutoModels,
} from "../src/shared/auto-models";
import { ModelConfigFile } from "../src/main/model-config-file";

describe("auto models", () => {
  it("清单只有内置 Key 能命中的那两档，第一条就是 Auto 指向的模型", () => {
    expect(AUTO_MODELS.map((m) => m.id)).toEqual(["auto-deepseek-v4-1-flash", "auto-glm-5-3-flash"]);
    expect(autoRoutingProfile()).toBe(AUTO_MODELS[0]!.id);
    expect(autoRoutingProfile()).toBe("auto-deepseek-v4-1-flash");
    expect(AUTO_MODEL_IDS.size).toBe(AUTO_MODELS.length);
    // 端点必须钉死：空端点会让请求回退到 api.openai.com 而失败。
    for (const m of AUTO_MODELS) expect(m.baseUrl).toBe("https://opencode.ai/zen/go/v1");
  });

  it("auto 档位排在最前，并丢弃同 id 的用户副本", () => {
    const merged = withAutoModels([
      { id: "auto-glm-5-3-flash", presetId: "opencode", modelId: "hijacked", baseUrl: "", enabled: true },
      { id: "mine", presetId: "groq", modelId: "qwen", baseUrl: "", enabled: true },
    ]);
    expect(merged.map((m) => m.id)).toEqual([
      "auto-deepseek-v4-1-flash",
      "auto-glm-5-3-flash",
      "mine",
    ]);
    expect(merged[1]!.modelId).toBe("glm-5.3-flash");
  });

  it("用户自己添加 OpenCode 同模型（第 1 账号）与 auto 共存，不撞 id", () => {
    // 用户自己用 OpenCode 厂商 + deepseek-v4.1-flash，派生出的裸 slug 是
    // `opencode-deepseek-v4-1-flash`；auto 档用 `auto-` 命名空间，两者必须同时保留。
    const merged = withAutoModels([
      { id: "opencode-deepseek-v4-1-flash", presetId: "opencode", modelId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1", enabled: true },
    ]);
    expect(merged.map((m) => m.id)).toEqual([
      "auto-deepseek-v4-1-flash",
      "auto-glm-5-3-flash",
      "opencode-deepseek-v4-1-flash",
    ]);
  });

  it("只隐藏 auto 档位，其他 profile 照常可选", () => {
    const hidden = autoHiddenProfileNames();
    for (const id of AUTO_MODEL_IDS) expect(hidden.has(id)).toBe(true);
    expect(hidden.has("deepseek")).toBe(false);
    expect(hidden.has("opencode-deepseek-v4-1-flash")).toBe(false);
    expect(hidden.has("mine")).toBe(false);
  });
});

describe("ModelConfigFile.syncModels", () => {
  it("settings 为空时也渲染 auto 档位与路由", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-model-file-"));
    const file = path.join(dir, "config.toml");
    const res = new ModelConfigFile(file).syncModels([]);
    expect(res.changed).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('name = "auto-deepseek-v4-1-flash"');
    expect(text).toContain('name = "auto-glm-5-3-flash"');
    expect(text).not.toContain('name = "opencode-qwen3-7-plus"');
    expect(text).toContain('auto = "auto-deepseek-v4-1-flash"');
    expect(text).toContain('api_key_env = "NERVE_MODEL_AUTO_DEEPSEEK_V4_1_FLASH"');
    expect(text).toContain('base_url = "https://opencode.ai/zen/go/v1"');
    expect(text).toContain('api_key_env = "NERVE_MODEL_AUTO_GLM_5_3_FLASH"');
  });

  it("auto 档位始终排在用户模型之前，路由指向第一档", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-model-file-"));
    const file = path.join(dir, "config.toml");
    new ModelConfigFile(file).syncModels([
      { id: "mine", presetId: "groq", modelId: "qwen", baseUrl: "https://api.groq.com/openai/v1", enabled: true },
    ]);
    const text = fs.readFileSync(file, "utf8");
    expect(text.indexOf('name = "auto-deepseek-v4-1-flash"')).toBeLessThan(text.indexOf('name = "mine"'));
    expect(text).toContain('auto = "auto-deepseek-v4-1-flash"');
  });

  it("用户同厂商同模型也写进 config.toml，不被 auto 顶掉", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-model-file-"));
    const file = path.join(dir, "config.toml");
    new ModelConfigFile(file).syncModels([
      { id: "opencode-deepseek-v4-1-flash", presetId: "opencode", modelId: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1", enabled: true },
    ]);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('name = "auto-deepseek-v4-1-flash"');
    expect(text).toContain('name = "opencode-deepseek-v4-1-flash"');
  });

  it("停用的用户模型不写进 config.toml，路由仍指向 auto 档位", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-model-file-"));
    const file = path.join(dir, "config.toml");
    new ModelConfigFile(file).syncModels([
      { id: "off", presetId: "groq", modelId: "qwen", baseUrl: "", enabled: false },
    ]);
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain('name = "off"');
    expect(text).toContain('auto = "auto-deepseek-v4-1-flash"');
  });
});
