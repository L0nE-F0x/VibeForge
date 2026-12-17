import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MainContext } from "../../electron/main-context.js";
import { desktopNotifier, notifySendArgs } from "../../electron/notify.js";

const shown = vi.hoisted(() => [] as Array<{ options: Record<string, unknown>; click?: () => void }>);
vi.mock("electron", () => ({
  Notification: class {
    static isSupported = () => true;
    private readonly entry: (typeof shown)[number];
    constructor(options: Record<string, unknown>) {
      this.entry = { options };
    }
    on(event: string, run: () => void) {
      if (event === "click") this.entry.click = run;
    }
    show() {
      shown.push(this.entry);
    }
  },
}));

const reminder = { title: "Viby · jam", body: "2 hours left: Submit\nYou asked me yesterday at 21:14.", route: { view: "orchestrator" }, onCard: true } as const;

function notifier(state: { focused?: boolean; locked?: boolean } = {}) {
  const notices: unknown[] = [];
  const sent: unknown[][] = [];
  const ctx = {
    isLocked: () => Boolean(state.locked),
    win: { isDestroyed: () => false, isVisible: () => true, isFocused: () => Boolean(state.focused) },
    notice: (note: unknown) => notices.push(note),
    words: { say: (key: string) => key },
    service: { getSettings: () => ({ sounds: { on: true }, security: { redactNotificationsWhenLocked: true } }) },
    focusWindow: () => undefined,
    send: (...args: unknown[]) => sent.push(args),
  } as unknown as MainContext;
  return { notify: desktopNotifier(ctx), notices, sent };
}

describe("a reminder on the desktop", () => {
  beforeEach(() => shown.splice(0));

  it("is shown while you're in another window, and a click opens Viby", () => {
    const { notify, notices, sent } = notifier();
    notify(reminder);
    expect(shown).toHaveLength(1);
    expect(shown[0].options).toMatchObject({ title: "Viby · jam", body: reminder.body, silent: true });
    expect(shown[0].options).not.toHaveProperty("urgency");
    shown[0].click?.();
    expect(sent).toEqual([["open-route", { route: { view: "orchestrator" } }]]);
    expect(notices).toEqual([]);
  });

  it("stays up at the time itself", () => {
    notifier().notify({ ...reminder, urgent: true });
    expect(shown[0].options).toMatchObject({ urgency: "critical", timeoutType: "never" });
    expect(notifySendArgs({ title: "Viby", body: "Now", urgent: true })).toEqual(["-a", "VibeForge", "-u", "critical", "--", "Viby", "Now"]);
  });

  it("adds nothing while VibeForge is in front, where its card is", () => {
    const { notify, notices } = notifier({ focused: true });
    notify(reminder);
    expect(shown).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("says nothing of what it is about while VibeForge is locked", () => {
    const { notify, sent } = notifier({ focused: true, locked: true });
    notify({ ...reminder, urgent: true });
    expect(JSON.stringify(shown)).not.toMatch(/Submit|jam/);
    shown[0].click?.();
    expect(sent).toEqual([]);
  });
});
