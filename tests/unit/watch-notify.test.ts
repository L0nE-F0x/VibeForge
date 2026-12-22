import { beforeEach, describe, expect, it, vi } from "vitest";
import { deskHost } from "../../electron/host-lifecycle.js";
import type { MainContext } from "../../electron/main-context.js";
import { desktopNotifier } from "../../electron/notify.js";
import { MainText } from "../../src/core/main-text.js";
import type { WatchAsk, WatchEntry, WatchReport } from "../../src/shared/watch.js";
import { watchLine, watchReportText, watchShort } from "../../src/shared/watch-words.js";
import { LANGUAGES } from "../../src/ui/i18n/index.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { blocked, finish, MINUTE, open, tell } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";
import { hours, onWatch, planner, watch } from "./fixtures/watch-clis.js";

// The desktop notifications of a watch: that something waits for the person, and that it is over.

const shown = vi.hoisted(() => [] as Array<{ title: string; body: string }>);
vi.mock("electron", () => ({
  Notification: class {
    static isSupported = () => true;
    constructor(private readonly options: { title: string; body: string }) {}
    on() {}
    show() {
      shown.push(this.options);
    }
  },
}));

const need: WatchEntry = { at: Date.now(), what: "wants", ask: "person", name: "Codex · shop", detail: "Is /home/me/keys/shop.pem the right one?", key: "person:1" };
const report: WatchReport = { goal: "The search page is done.", from: Date.now() - 60 * MINUTE, to: Date.now(), how: "time", names: ["Codex · shop"], happened: [], decided: [], needs: [{ ...need, count: 1 }], woken: 1 };

async function desktop({ language = "en", notify = true, streaming = false, locked = false } = {}) {
  const words = new MainText();
  await words.use(language, "");
  const ctx = {
    words,
    isLocked: () => locked,
    service: { getSettings: () => ({ notify, sounds: { on: true }, security: { privacyMode: streaming, redactNotificationsWhenLocked: true } }) },
  } as unknown as MainContext;
  return { host: deskHost(ctx, desktopNotifier(ctx)), words };
}

describe("a watch on the desktop", () => {
  beforeEach(() => shown.splice(0));

  it.each(LANGUAGES.map(({ code }) => code))("says in the window's language what waits, and that it is over (%s)", async (language) => {
    const { host, words } = await desktop({ language });
    host.watchNeeds!(need);
    const said = host.watchEnded!(report);
    expect(said).toEqual({ text: watchReportText(report, words.watch()), short: watchShort(report, words.watch()) });
    const title = words.say("watch.title");
    expect(shown).toMatchObject([{ title, body: watchLine(need, words.watch(), Date.now()) }, { title, body: said.short }]);
  });

  it("masks what it says in Streamer Mode, and says nothing of it while VibeForge is locked", async () => {
    (await desktop({ streaming: true })).host.watchNeeds!(need);
    expect(shown.splice(0)).toMatchObject([{ body: "Codex · shop: Is /••••/•••• the right one?" }]);
    const { host, words } = await desktop({ locked: true });
    host.watchNeeds!(need);
    host.watchEnded!(report);
    const nothing = { title: words.say("main.lockedNotifyTitle"), body: words.say("main.lockedNotifyBody") };
    expect(shown).toMatchObject([nothing, nothing]);
  });

  it("is quiet with notifications off, and still gives its report", async () => {
    const { host } = await desktop({ notify: false });
    host.watchNeeds!(need);
    expect(host.watchEnded!(report).text).toContain("The search page is done.");
    expect(shown).toEqual([]);
  });

  it("isn't told a second time of what the window says of every CLI: a prompt, and messages that wait for the person", async () => {
    const w = fakeClis();
    const { svc, host } = w.ctx;
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxMessages: 1 } });
    const elsewhere = svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const told: Array<WatchAsk | undefined> = [];
    host.watchNeeds = (entry) => void told.push(entry.ask);
    planner(w);
    const [one, two, far] = [await open(w, "claude"), await open(w, "codex"), await open(w, "agy", { open: { workspaceId: elsewhere.id } })];
    watch(w, [one, two, far]);
    await hours(w, MINUTE);
    await tell(w, one, two, "The list goes left.", { kind: "update" });
    await finish(w, two);
    await tell(w, two, one, "Then the map goes right.", { kind: "update" });
    await tell(w, far, one, "Which port is free?");
    await blocked(w, far);
    void svc.orchestrator.crew.receive(two.pty, "ask", "Red or blue?", 5000, new AbortController().signal);
    await hours(w, MINUTE);
    expect(onWatch(w)?.needs.map((line) => line.ask).sort()).toEqual(["introduce", "limit", "prompt", "question"]);
    expect(told).toEqual(["question"]);
  });
});
