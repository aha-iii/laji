import { describe, expect, it } from "vitest";

import {
  acknowledgeReminder,
  createReminderClock,
  dueReminder,
  markShown,
  PET_REMINDER_DEFAULTS,
  reminderAct,
  reminderText,
  tickClock,
  type PetReminderClock,
} from "../src/renderer/components/pet-reminders";

const MIN = 60_000;
const opts = PET_REMINDER_DEFAULTS;

/** 把时钟推到「累计活跃 n 分钟」。 */
function at(minutes: number, clock: PetReminderClock = createReminderClock()): PetReminderClock {
  return tickClock(clock, minutes * MIN - clock.activeMs);
}

describe("pet reminders", () => {
  it("stays quiet while the user is still fresh", () => {
    expect(dueReminder(at(0))).toBeNull();
    expect(dueReminder(at(44))).toBeNull();
  });

  it("nags to stand up after the stretch interval", () => {
    expect(dueReminder(at(45))).toBe("stretch");
  });

  it("does not count time while the window is hidden", () => {
    const clock = tickClock(createReminderClock(), 60 * MIN, false);
    expect(clock.activeMs).toBe(0);
  });

  it("snoozes after a reminder was shown", () => {
    const shown = markShown(at(46));
    expect(dueReminder(shown)).toBeNull();
    // 免打扰窗口过后才允许再弹
    expect(dueReminder(tickClock(shown, opts.snoozeMs))).not.toBeNull();
  });

  it("alternates stand-up and eye-rest on the same rhythm", () => {
    const first = at(45);
    expect(dueReminder(first)).toBe("stretch");
    // 第二轮：已经待了 90 分钟仍未起身
    expect(dueReminder(tickClock(first, 45 * MIN))).toBe("eyes");
  });

  it("resets the stretch rhythm once acknowledged", () => {
    const acked = acknowledgeReminder(at(50), "stretch");
    expect(acked.shownAt).toBeNull();
    expect(dueReminder(tickClock(acked, 20 * MIN))).toBeNull();
    expect(dueReminder(tickClock(acked, 45 * MIN))).toBe("stretch");
  });

  it("raises the AI topics reminder on its own long cadence", () => {
    const clock = at(180);
    expect(dueReminder(clock)).toBe("ai");
    const acked = acknowledgeReminder(clock, "ai");
    // 起身节奏仍按自己的间隔走，AI 则退回长周期
    expect(dueReminder(tickClock(acked, 45 * MIN))).toBe("stretch");
    expect(dueReminder(tickClock(acked, 180 * MIN))).toBe("ai");
  });

  it("returns a distinct line per round and a matching act", () => {
    const a = reminderText("stretch", 0);
    const b = reminderText("stretch", 1);
    expect(a).not.toBe(b);
    expect(reminderText("stretch", 4)).toBe(a);
    expect(reminderAct("stretch")).toBe("jump");
    expect(reminderAct("eyes")).toBe("nod");
    expect(reminderAct("ai")).toBe("floaty");
  });
});
