import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSession, TalkState } from "../../src/shared/api.js";
import { VIBY, worthSaying, type DoingView, type WaitView } from "../../src/shared/waits.js";
import { TalkChip, WaitingChip } from "../../src/ui/components/TalkMenu.js";
import { doingText } from "../../src/ui/doing-text.js";
import { loadLanguage, translate, translateCount, type Translator } from "../../src/ui/i18n/index.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";
import { NavProvider } from "../../src/ui/state.js";
import { talkText } from "../../src/ui/talk-text.js";

/** The live sessions a chip finds its own in, and the one at the other end. */
const live = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("../../src/ui/api.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/ui/api.js")>()), useLive: () => live }));

const words = (language: "en" | "de") =>
  Object.assign((key: Parameters<Translator>[0], vars?: Parameters<Translator>[1]) => translate(language, key, vars), {
    language,
    count: (base: Parameters<Translator["count"]>[0], n: number, vars?: Parameters<Translator["count"]>[2]) => translateCount(language, base, n, vars),
  }) as Translator;
const t = words("en");

const MIN = 60_000;
const wait = (patch: Partial<WaitView> = {}): WaitView => ({ id: "m1", name: "Codex", at: "b", since: Date.now() - 12.5 * MIN, began: "Which port does the server use?", ...patch });
const view = (patch: Partial<DoingView> = {}): DoingView => ({ doing: "waiting", since: Date.now() - 25.5 * MIN, background: 0, waitsFor: [], waitedOnBy: [], ring: [], ...patch });
const talk = (patch: Partial<TalkState> = {}): TalkState => ({ with: [], messages: 0, max: 8, waiting: [], held: false, review: null, reportsTo: null, toStart: [], ...patch });
const session = (ptyId: string, patch: Partial<LiveSession> = {}) => ({ ptyId, origin: "code", workspaceId: "ws", chatId: null, taskId: null, runId: null, ...patch }) as LiveSession;

const STATES: Array<[string, Partial<DoingView>]> = [
  ["Waits for Codex, and Beta for it", { waitsFor: [wait()], waitedOnBy: [wait({ name: "Beta" })], ring: ["Codex", "Beta"] }],
  ["Waits for Codex · 12m", { waitsFor: [wait()], waitedOnBy: [wait({ name: "Beta" })] }],
  ["1 command still runs", { doing: "background", background: 1, waitedOnBy: [wait()] }],
  ["3 commands still run", { doing: "background", background: 3 }],
  ["Nothing new for 25m", { doing: "stuck", waitedOnBy: [wait()] }],
  ["Codex waits for its answer · 12m", { doing: "working", waitedOnBy: [wait()] }],
  ["", { doing: "needsYou" }],
];

describe("what a CLI is doing, beside its name", () => {
  it.each(STATES)("%j is said of %j", (text, state) => {
    expect(doingText(t, worthSaying(view(state)), Date.now())).toBe(text);
  });

  it("has no time in the first minute, and says it as the language does", async () => {
    await loadLanguage("de");
    const said = (since: number) => doingText(words("de"), worthSaying(view({ waitsFor: [wait({ since })] })), 100 * MIN);
    expect(said(99.5 * MIN)).toBe("Wartet auf Codex");
    expect(said(88 * MIN)).toBe("Wartet auf Codex · 12 Min.");
  });
});

describe("its chip", () => {
  beforeEach(() => {
    live.data = [];
  });
  const chip = (doing: DoingView, { others = [session("b")], talk = null, streaming = false }: { others?: LiveSession[]; talk?: TalkState | null; streaming?: boolean } = {}) => {
    live.data = [session("a", { doing }), ...others];
    return renderToStaticMarkup(
      <NavProvider>
        <StaticPrivacyProvider active={streaming}>
          <TalkChip ptyId="a" talk={talk} focusBack={() => undefined} />
        </StaticPrivacyProvider>
      </NavProvider>,
    );
  };
  const tip = (html: string) => /class="chip pane-doing[^"]*" data-tip="([^"]*)"/.exec(html)?.[1].replaceAll("&#x27;", "'");

  it("goes to the CLI or to Viby at the other end, and is only a label where there is none", () => {
    const goes = '<button type="button" class="chip pane-doing"';
    expect(chip(view({ waitsFor: [wait()] }))).toContain(goes);
    expect(chip(view({ doing: "working", waitedOnBy: [wait()] }))).toContain(goes);
    expect(chip(view({ waitsFor: [wait({ name: "Viby", at: VIBY })] }), { others: [] })).toContain(goes);
    // Its CLI has just closed.
    expect(chip(view({ waitsFor: [wait()] }), { others: [] })).toContain('<span class="chip pane-doing"');
    expect(chip(view({ doing: "background", background: 1 }))).toContain('<span class="chip pane-doing"');
    // A circle needs you, and looks like it.
    expect(chip(view({ waitsFor: [wait()], ring: ["Codex"] }))).toContain('<button type="button" class="chip pane-doing is-ring"');
    expect(chip(view({ doing: "finished" }))).toBe("");
  });

  it("says in its tip how the question begins, masked in Streamer Mode, or what the state means", () => {
    expect(tip(chip(view({ waitsFor: [wait()] })))).toBe("Waits for Codex · 12m · Which port does the server use?");
    const folder = view({ waitsFor: [wait({ began: "Is /home/alice/notes the right folder?" })] });
    expect(tip(chip(folder))).toContain("· Is /home/alice/notes the right folder?");
    expect(tip(chip(folder, { streaming: true }))).toContain("· Is /home/••••/notes the right folder?");
    expect(tip(chip(view({ doing: "background", background: 2 })))).toBe(`2 commands still run · ${t("doing.backgroundTip")}`);
    expect(tip(chip(view({ doing: "stuck" })))).toBe(`Nothing new for 25m · ${t("doing.stuckTip")}`);
    expect(tip(chip(view({ waitsFor: [wait()], ring: ["Codex"] })))).toBe(`Waits for Codex, and Codex for it · ${t("doing.ringTip")}`);
  });

  it("leaves to the messages beside it only what it doesn't say itself", () => {
    const said = worthSaying(view({ waitsFor: [wait()] }));
    expect(talkText(t, talk({ with: ["Codex"], messages: 1 }), said)).toBe("1/8");
    expect(talkText(t, talk({ with: ["Codex", "Beta"], messages: 3 }), said)).toBe("Codex, Beta · 3/8");
    expect(talkText(t, talk({ with: ["Codex"], messages: 1 }), { kind: "background", count: 1 })).toBe("Codex · 1/8");
    // An open question is all there is: Stop is what is left.
    const html = chip(view({ waitsFor: [wait()] }), { talk: talk() });
    expect(html).not.toContain("Answer expected");
    expect(html).toContain('<span class="pane-talk"><button type="button" class="pane-talk-stop"');
    expect(chip(view({ doing: "finished" }), { talk: talk() })).toContain("Answer expected");
  });

  it("is in the header of a chat, a task and a run as well, also while no message waits", () => {
    live.data = [session("b"), session("a", { doing: view({ waitsFor: [wait()] }), talk: talk({ with: ["Codex"], messages: 1 }) })];
    const html = renderToStaticMarkup(
      <NavProvider>
        <WaitingChip ptyId="a" focusBack={() => undefined} />
      </NavProvider>,
    );
    expect(html).toContain("Waits for Codex · 12m");
    expect(html).not.toContain("pane-talk");
  });
});
