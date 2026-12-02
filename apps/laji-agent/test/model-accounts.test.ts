import { describe, expect, it } from "vitest";

import { providerPreset } from "../src/shared/providers";
import { normalizeSettings } from "../src/shared/settings";
import {
  accountLabel,
  accountOrdinal,
  accountUidOf,
  ensureModelAccounts,
  entryAccountId,
  newUserModelFromPreset,
  newUserModelsForPreset,
  nextModelAccount,
  providerAccountId,
  providerKeyId,
  type ModelAccount,
} from "../src/shared/user-models";

const PROFILE_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** 同一个厂商的第二个账号：Key 槽与 profile id 都不能和第一个撞。 */
describe("provider accounts", () => {
  it("derives stable key slots per account", () => {
    expect(providerAccountId("openrouter", 1)).toBe("provider-openrouter");
    expect(providerAccountId("openrouter", 2)).toBe("provider-openrouter-2");
    expect(providerKeyId("openrouter")).toBe(providerAccountId("openrouter", 1));
  });

  it("gives every new account a unique id that does not depend on order", () => {
    const first = nextModelAccount([], "openrouter", { name: "Work" });
    const second = nextModelAccount([first], "openrouter");
    const other = nextModelAccount([first, second], "groq");
    expect(first.id.startsWith("provider-openrouter-")).toBe(true);
    expect(second.id.startsWith("provider-openrouter-")).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(other.id.startsWith("provider-groq-")).toBe(true);
    expect(second.name).toBeUndefined();
  });

  it("labels an unnamed second account with its ordinal", () => {
    const first: ModelAccount = { id: "provider-openrouter", presetId: "openrouter" };
    const second: ModelAccount = { id: "provider-openrouter-2", presetId: "openrouter" };
    const named: ModelAccount = { id: "provider-openrouter-3", presetId: "openrouter", name: "Team" };
    const accounts = [first, second, named];
    const vendor = providerPreset("openrouter").label;
    expect(accountLabel(first, accounts)).toBe(vendor);
    expect(accountLabel(second, accounts)).toBe(`${vendor} 2`);
    expect(accountLabel(named, accounts)).toBe("Team");
    expect(accountOrdinal(accounts, named)).toBe(3);
  });

  it("treats legacy entries as the first account and custom entries as their own", () => {
    const legacy = { id: "openrouter-x", presetId: "openrouter" as const, modelId: "x", baseUrl: "", enabled: true };
    const custom = { id: "my-gateway", presetId: "custom" as const, modelId: "gpt-4o", baseUrl: "https://x/v1", enabled: true };
    expect(entryAccountId(legacy)).toBe("provider-openrouter");
    expect(entryAccountId(custom)).toBe("my-gateway");
  });

  it("backfills modelAccounts from settings that predate the field", () => {
    const s = normalizeSettings({
      models: [
        { id: "openrouter-x", presetId: "openrouter", modelId: "x", baseUrl: "https://proxy/v1", enabled: true },
        { id: "my-gateway", presetId: "custom", modelId: "gpt-4o", baseUrl: "https://x/v1", enabled: true },
      ],
    });
    expect(s.modelAccounts.map((a) => a.id)).toEqual(["provider-openrouter", "my-gateway"]);
    // 与厂商默认端点不同才回填到账号上，避免每条账号都存一份默认值。
    expect(s.modelAccounts[0]?.baseUrl).toBe("https://proxy/v1");
    expect(s.modelAccounts[1]?.baseUrl).toBe("https://x/v1");
  });

  it("keeps an explicit account name across a settings round-trip", () => {
    const s = normalizeSettings({
      models: [{ id: "openrouter-x", presetId: "openrouter", modelId: "x", baseUrl: "", enabled: true, accountId: "provider-openrouter" }],
      modelAccounts: [{ id: "provider-openrouter", presetId: "openrouter", name: "Work" }],
    });
    expect(s.modelAccounts).toHaveLength(1);
    expect(s.modelAccounts[0]?.name).toBe("Work");
  });

  it("does not duplicate accounts that already exist", () => {
    const models = [
      { id: "openrouter-a", presetId: "openrouter" as const, modelId: "a", baseUrl: "", enabled: true, accountId: "provider-openrouter" },
      { id: "openrouter-b", presetId: "openrouter" as const, modelId: "b", baseUrl: "", enabled: true, accountId: "provider-openrouter" },
    ];
    expect(ensureModelAccounts(models, []).map((a) => a.id)).toEqual(["provider-openrouter"]);
  });
});

describe("adding the same provider twice", () => {
  const accounts: ModelAccount[] = [];
  const first = nextModelAccount(accounts, "openrouter");
  accounts.push(first);
  const firstModels = newUserModelsForPreset("openrouter", { existing: [], account: first, accounts });
  const second = nextModelAccount(accounts, "openrouter", { name: "Second" });
  accounts.push(second);
  // 同一批推荐模型 + 已有条目：第二个账号仍然能全部写入（旧实现会静默返回空数组）。
  const secondModels = newUserModelsForPreset("openrouter", {
    existing: firstModels,
    account: second,
    accounts,
  });

  it("writes the same recommendation set for both accounts", () => {
    expect(firstModels.length).toBeGreaterThan(0);
    expect(secondModels).toHaveLength(firstModels.length);
  });

  it("suffixes the second account with its own unique id", () => {
    const uid = second.id.slice("provider-openrouter-".length);
    const bare = newUserModelFromPreset("openrouter", "anthropic/claude-fable-5").id;
    expect(secondModels[0]?.id).toBe(`${bare}-${uid}`);
    expect(PROFILE_NAME_RE.test(secondModels[0]?.id ?? "")).toBe(true);
  });

  it("tags every entry with the account that owns its key", () => {
    expect(firstModels.every((m) => m.accountId === first.id)).toBe(true);
    expect(secondModels.every((m) => m.accountId === second.id)).toBe(true);
  });

  it("does not re-add models that already exist on the same account", () => {
    const again = newUserModelsForPreset("openrouter", {
      existing: [...firstModels, ...secondModels],
      account: first,
      accounts,
    });
    expect(again).toHaveLength(0);
  });

  it("keeps the second account's profile ids after the first account is removed", () => {
    const before = newUserModelsForPreset("openrouter", { existing: [], account: second, accounts });
    const after = newUserModelsForPreset("openrouter", { existing: [], account: second, accounts: [second] });
    expect(after.map((m) => m.id)).toEqual(before.map((m) => m.id));
    expect(after.length).toBeGreaterThan(0);
  });
});

describe("account-scoped profile ids", () => {
  it("keeps the unsuffixed id for a legacy first account", () => {
    const entry = newUserModelFromPreset("groq", "llama-3.1-8b-instant", { id: "provider-groq" });
    expect(entry.id).toBe("groq-llama-3-1-8b-instant");
    expect(entry.accountId).toBe("provider-groq");
  });

  it("derives the suffix from the account id, not from its position in the list", () => {
    const second: ModelAccount = { id: "provider-groq-7", presetId: "groq" };
    expect(accountUidOf(second.id, "groq")).toBe("7");
    const entry = newUserModelFromPreset("groq", "llama-3.1-8b-instant", { id: second.id });
    expect(entry.id).toBe("groq-llama-3-1-8b-instant-7");
    expect(PROFILE_NAME_RE.test(entry.id)).toBe(true);
    expect(accountUidOf("provider-groq", "groq")).toBe("");
  });
});
