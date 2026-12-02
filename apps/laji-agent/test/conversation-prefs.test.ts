import { shouldShowInChatUsageSummary } from "@laji/client-core/shared/conversation-prefs";
import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";
import { currentCalendarMonthRangeMs } from "../src/shared/conversation-prefs";

describe("conversation prefs", () => {
  it("normalizes invalid enum values", () => {
    const s = normalizeSettings({
      composerBusyPolicy: "drop",
      composerQueuedSendPolicy: "later",
      conversationUsageSummary: "sometimes",
    });
    expect(s.composerBusyPolicy).toBe(DEFAULT_SETTINGS.composerBusyPolicy);
    expect(s.composerQueuedSendPolicy).toBe(DEFAULT_SETTINGS.composerQueuedSendPolicy);
    expect(s.conversationUsageSummary).toBe(DEFAULT_SETTINGS.conversationUsageSummary);
  });

  it("returns a calendar month window", () => {
    const { sinceMs, untilMs } = currentCalendarMonthRangeMs(Date.parse("2026-03-15T12:00:00"));
    expect(new Date(sinceMs).getMonth()).toBe(2);
    expect(new Date(sinceMs).getDate()).toBe(1);
    expect(new Date(untilMs).getMonth()).toBe(2);
    expect(new Date(untilMs).getDate()).toBe(31);
  });

  it("gates in-chat usage footer", () => {
    expect(shouldShowInChatUsageSummary("never", true)).toBe(false);
    expect(shouldShowInChatUsageSummary("auto", false)).toBe(false);
    expect(shouldShowInChatUsageSummary("auto", true)).toBe(true);
    expect(shouldShowInChatUsageSummary("always", false)).toBe(true);
  });
});
