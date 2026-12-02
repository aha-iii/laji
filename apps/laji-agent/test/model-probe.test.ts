import { describe, expect, it } from "vitest";

import { classifyNetworkError, classifyStatus, parseModelIds, probeEndpoint, probeModelProvider } from "../src/main/model-probe";
import type { FetchLike } from "../src/main/model-probe";
import { presetForSettings, providerPreset } from "../src/shared/providers";

function fetchReturning(status: number, body: string, seen: string[] = []): FetchLike {
  return async (url) => {
    seen.push(url);
    return { status, text: async () => body };
  };
}

describe("probeEndpoint", () => {
  it("derives the models URL per provider and rejects non-http bases", () => {
    expect(probeEndpoint({ provider: "openai_compatible", baseUrl: "https://api.deepseek.com/v1/", apiKey: "k", modelId: "" })).toBe("https://api.deepseek.com/v1/models");
    expect(probeEndpoint({ provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "k", modelId: "" })).toBe("https://api.anthropic.com/v1/models");
    expect(probeEndpoint({ provider: "anthropic", baseUrl: "https://gw/v1", apiKey: "k", modelId: "" })).toBe("https://gw/v1/models");
    expect(probeEndpoint({ provider: "openai_compatible", baseUrl: "", apiKey: "k", modelId: "" })).toBeNull();
    expect(probeEndpoint({ provider: "openai_compatible", baseUrl: "ftp://x", apiKey: "k", modelId: "" })).toBeNull();
    expect(probeEndpoint({ provider: "openai_compatible", baseUrl: "not a url", apiKey: "k", modelId: "" })).toBeNull();
  });
});

describe("classification", () => {
  it("maps HTTP statuses", () => {
    expect(classifyStatus(200)).toBeNull();
    expect(classifyStatus(401)).toBe("unauthorized");
    expect(classifyStatus(403)).toBe("forbidden");
    expect(classifyStatus(404)).toBe("not_found");
    expect(classifyStatus(429)).toBe("rate_limited");
    expect(classifyStatus(503)).toBe("server_error");
    expect(classifyStatus(418)).toBe("http");
  });

  it("maps transport errors", () => {
    expect(classifyNetworkError(Object.assign(new Error("aborted"), { name: "AbortError" })).reason).toBe("timeout");
    expect(classifyNetworkError({ cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND host" } }).reason).toBe("dns");
    expect(classifyNetworkError({ cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" } }).reason).toBe("refused");
    expect(classifyNetworkError({ cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", message: "unable to verify the first certificate" } }).reason).toBe("tls");
  });

  it("parses OpenAI and Anthropic model listings", () => {
    expect(parseModelIds(JSON.stringify({ object: "list", data: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }] }))).toEqual(["gpt-4o-mini", "gpt-4o"]);
    expect(parseModelIds(JSON.stringify({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude" }] }))).toEqual(["claude-sonnet-4-5"]);
    expect(parseModelIds(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }] }))).toEqual(["qwen2.5-coder:7b"]);
    expect(parseModelIds("<html>")).toBeNull();
    expect(parseModelIds(JSON.stringify({ ok: true }))).toBeNull();
  });
});

describe("probeModelProvider", () => {
  it("refuses an empty key for hosted providers but not for a local gateway", async () => {
    const hosted = await probeModelProvider({ provider: "openai_compatible", baseUrl: "https://api.openai.com/v1", apiKey: "", modelId: "" }, fetchReturning(200, "{}"));
    expect(hosted).toMatchObject({ ok: false, reason: "missing_key" });
    const seen: string[] = [];
    const local = await probeModelProvider({ provider: "openai_compatible", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", modelId: "llama3" }, fetchReturning(200, JSON.stringify({ data: [{ id: "llama3" }] }), seen));
    expect(local).toMatchObject({ ok: true, models: ["llama3"], modelListed: true });
    expect(seen).toEqual(["http://127.0.0.1:11434/v1/models"]);
  });

  it("reports status failures with the server message and flags a model missing from the list", async () => {
    const denied = await probeModelProvider({ provider: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "bad", modelId: "" }, fetchReturning(401, JSON.stringify({ error: { message: "invalid x-api-key" } })));
    expect(denied).toEqual({ ok: false, reason: "unauthorized", detail: "HTTP 401: invalid x-api-key", endpoint: "https://api.anthropic.com/v1/models" });
    const listed = await probeModelProvider({ provider: "openai_compatible", baseUrl: "https://gw", apiKey: "k", modelId: "gpt-x" }, fetchReturning(200, JSON.stringify({ data: [{ id: "gpt-4o" }] })));
    expect(listed).toMatchObject({ ok: true, modelListed: false });
    const html = await probeModelProvider({ provider: "openai_compatible", baseUrl: "https://gw", apiKey: "k", modelId: "" }, fetchReturning(200, "<html>login</html>"));
    expect(html).toMatchObject({ ok: false, reason: "invalid_response" });
  });

  it("classifies a rejected fetch", async () => {
    const failing: FetchLike = async () => {
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:1" } });
    };
    expect(await probeModelProvider({ provider: "openai_compatible", baseUrl: "http://127.0.0.1:1", apiKey: "", modelId: "" }, failing)).toMatchObject({ ok: false, reason: "refused" });
  });
});

describe("provider presets", () => {
  it("maps stored settings back to a preset", () => {
    expect(presetForSettings("openai_compatible", "https://api.groq.com/openai/v1")).toBe("groq");
    expect(presetForSettings("openai_compatible", "https://generativelanguage.googleapis.com/v1beta/openai")).toBe("gemini");
    expect(presetForSettings("openai_compatible", "https://api.deepseek.com/v1")).toBe("deepseek");
    expect(presetForSettings("openai_compatible", "https://api.deepseek.com/v1/")).toBe("deepseek");
    expect(presetForSettings("anthropic", "")).toBe("anthropic");
    expect(presetForSettings("openai_compatible", "")).toBe("openai");
    expect(presetForSettings("openai_compatible", "https://my.gateway/v1")).toBe("custom");
    expect(providerPreset("groq").defaultModelId).toBe("llama-3.1-8b-instant");
    expect(providerPreset("gemini").defaultModelId).toBe("gemini-2.0-flash");
    expect(providerPreset("ollama").requiresApiKey).toBe(false);
  });
});
