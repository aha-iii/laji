import { describe, expect, it } from "vitest";

import {
  CURSOR_INFERENCE_BASE_URL,
  isCursorInferenceSettings,
  isLocalCursorInferenceHost,
} from "../src/shared/cursor-inference";
import { presetForSettings, providerPreset } from "../src/shared/providers";

describe("cursor inference preset", () => {
  it("maps to openai_compatible local proxy", () => {
    const p = providerPreset("cursor");
    expect(p.provider).toBe("openai_compatible");
    expect(p.baseUrl).toBe(CURSOR_INFERENCE_BASE_URL);
    expect(p.defaultModelId).toBe("composer-2.5");
    expect(p.requiresApiKey).toBe(isLocalCursorInferenceHost());
  });

  it("detects loopback hosts", () => {
    expect(isLocalCursorInferenceHost("127.0.0.1")).toBe(true);
    expect(isLocalCursorInferenceHost("localhost")).toBe(true);
    expect(isLocalCursorInferenceHost("192.168.1.10")).toBe(false);
  });

  it("is detected from settings", () => {
    expect(
      isCursorInferenceSettings({
        provider: "openai_compatible",
        baseUrl: CURSOR_INFERENCE_BASE_URL,
      }),
    ).toBe(true);
    expect(
      presetForSettings("openai_compatible", CURSOR_INFERENCE_BASE_URL),
    ).toBe("cursor");
    expect(
      isCursorInferenceSettings({
        provider: "openai_compatible",
        baseUrl: "https://api.groq.com/openai/v1",
      }),
    ).toBe(false);
  });
});
