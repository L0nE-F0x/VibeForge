import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaestroNote, OrchestratorTurn } from "../../src/shared/api.js";
import { forgetDraft, seedDraft } from "../../src/ui/drafts.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { OrchestratorView, THREAD_WINDOW_SIZE } from "../../src/ui/views/Orchestrator.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { blocked, busy, DAY, got, HOUR, MINUTE, reopen, SECOND, talkOf, unseen, type Opened } from "./fixtures/message-clis.js";
import { ask, crew, linked, turns } from "./fixtures/viby-clis.js";

// The card of a CLI's question, as it is drawn. What happens as a person types, presses Enter or
// waits for a draft needs a page: e2e/viby-questions.e2e.ts.

/** The conversation on screen. */
const orchestrator = vi.hoisted(() => ({ data: {} as unknown }));
vi.mock("../../src/ui/api.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/ui/api.js")>()), useOrchestrator: () => orchestrator }));

type Crew = NonNullable<MaestroNote["crew"]>;

const card = (id: string, patch: Partial<MaestroNote> = {}, crew?: Partial<Crew>): OrchestratorTurn => ({
  id,
  at: new Date(Date.now() - 3 * 3600_000).toISOString(),
  from: "vibeforge",
  text: "",
  note: {
    kind: "question", question: `m-${id}`, engine: "Codex", workspace: "Atlas", ptyId: "codex", runId: null, workspaceId: null, copyId: null, changes: null, reply: "Which database?", ...patch,
    ...(crew ? { crew: { id: `m-${id}`, auto: false, canDraft: true, pending: true, drafting: false, away: false, review: false, ...crew } } : {}),
  },
});

function conversation(...turns: OrchestratorTurn[]): string {
  orchestrator.data = { engineId: "claude", engineReady: true, mode: "go", thinking: false, turns, copies: [] };
  return renderToStaticMarkup(<NavProvider><ToastProvider><ConfirmProvider><OrchestratorView /></ConfirmProvider></ToastProvider></NavProvider>);
}

/** Each card's markup from its question on, oldest first. */
const cards = (html: string) => html.split('<div class="orch-crew ').slice(1);
/** What a card says and offers, without its markup. */
const words = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
const boxOf = (html: string) => /<input [^>]*value="([^"]*)"/.exec(html)?.[1];
const button = (html: string, name: string) => new RegExp(`<button[^>]*>(?:<svg.*?</svg>)?${name}</button>`).exec(html)?.[0];

afterEach(() => forgetDraft("viby-question:m-q"));

describe("the card of a question to Viby", () => {
  it("says who asks, where and since when, and sets Viby's words apart from the question", () => {
    const html = conversation(card("q", {}, { passed: "Whether the shop may move to Postgres." }));
    expect(words(html)).toContain("|Codex in Atlas has a question.| ·\u00a0|3 hr ago|");
    expect(words(html)).toContain("|Which database?|Viby leaves this to you|Whether the shop may move to Postgres.|");
    expect(html).toContain('<div class="crew-passed vstack"><span class="crew-hint">Viby leaves this to you</span>');
    expect(boxOf(html)).toBe("");
  });

  it("shows a draft in a box that was left alone, and never in place of what the person typed", () => {
    const drafted = () => conversation(card("q", {}, { draft: "SQLite, as in the other shop." }));
    expect(boxOf(drafted())).toBe("SQLite, as in the other shop.");
    expect(button(drafted(), "Draft with Viby")).not.toContain("disabled");
    seedDraft("viby-question:m-q", "Postgres, and");
    expect(boxOf(drafted())).toBe("Postgres, and");
    expect(button(drafted(), "Draft with Viby")).toContain("disabled");
    expect(button(drafted(), "Send")).not.toContain("disabled");
  });

  it("takes an answer for a CLI that is closed, and offers nothing that needs it open", () => {
    const html = conversation(card("q", { ptyId: "" }, { away: true, canDraft: false }));
    expect(words(html)).toContain("Codex closed with VibeForge. Your reply goes in once you continue its session.");
    expect(boxOf(html)).toBe("");
    expect(button(html, "Send")).toBeTruthy();
    expect(button(html, "Dismiss")).toContain('data-tip="This CLI hears that its question was closed without an answer."');
    expect(button(html, "Draft with Viby") ?? button(html, "Auto-reply")).toBeUndefined();
  });

  it("says why Viby doesn't answer any more by itself", () => {
    expect(words(conversation(card("q", {}, { auto: true, limited: 8 })))).toContain("|Viby has answered this CLI by itself as often as you allow (8). This one waits for you.|");
  });

  it("shows the answer and whose it is, or that there was none", () => {
    const [person, viby, closed] = cards(conversation(card("a", { answer: { by: "person", text: "Postgres." } }), card("b", { answer: { by: "viby", text: "SQLite." } }), card("c")));
    expect(words(person)).toContain("|Which database?|Your reply · Postgres.|");
    expect(words(viby)).toContain("|Which database?|Viby’s advice · SQLite.|");
    expect(words(closed)).toContain("|Which database?|Closed without a reply|");
    for (const html of [person, viby, closed]) expect(boxOf(html)).toBeUndefined();
  });

  it("has one auto-reply switch for each CLI: on its newest open question, or else on its newest card", () => {
    const switches = (...turns: OrchestratorTurn[]) => cards(conversation(...turns)).map((html) => Boolean(button(html, "(?:Auto-reply|Stop auto-reply)")));
    const update = card("u", { kind: "status", question: undefined, reply: "Tests passed." }, { pending: false });
    expect(switches(card("a", {}, {}), card("b", {}, {}), card("c", { ptyId: "claude" }, {}), update)).toEqual([false, true, true, false]);
    expect(switches(card("a", { answer: { by: "viby", text: "SQLite." } }), update)).toEqual([false, true]);
  });

  it("stays in sight for as long as it is open, however much came after it", () => {
    const later = Array.from({ length: THREAD_WINDOW_SIZE + 5 }, (_, i): OrchestratorTurn => ({ id: `t${i}`, at: new Date().toISOString(), from: "you", text: `Later ${i}.` }));
    const html = conversation(card("q", {}, {}), ...later);
    expect(boxOf(html)).toBe("");
    expect(html).toContain("Show earlier (5)");
    expect(words(html)).not.toContain("|Later 4.|");
    expect(cards(conversation(card("q"), ...later))).toHaveLength(0);
  });
});

describe("the card of a question whose answer got lost", () => {
  const card = (w: World) => words(conversation(...turns(w)));
  const NEVER = "|Which colour?|Your reply · Blue.|This never went in.|";
  const UNSURE = "|Which colour?|Your reply · Blue.|Nothing shows that this arrived.|";
  /** Answered while its CLI waits for an approval: the answer waits too. */
  async function answered() {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const id = await ask(w, one, "Which colour?");
    await busy(w, one);
    await blocked(w, one);
    await crew(w).respond(id, "send", "Blue.");
    await w.pass(2 * SECOND);
    expect(card(w)).toContain("|Which colour?|Your reply · Blue.|");
    expect(card(w)).not.toContain("never went in");
    return { w, one };
  }

  it.each([
    ["its CLI closes", (w: World, one: Opened) => w.quit(one.pty)],
    ["the person stops that CLI's messages", ({ ctx: { svc } }: World, one: Opened) => svc.stopTalk(one.pty)],
    ["the person takes it back", (w: World, one: Opened) => w.ctx.svc.withdrawMessage(talkOf(w, one)!.waiting[0].id)],
  ])("says that it never went in when %s first", async (_what, lose) => {
    const { w, one } = await answered();
    await lose(w, one);
    await w.pass(2 * SECOND);
    expect(card(w)).toContain(NEVER);
  });

  it("says so in the conversation where it was answered, also when another one is on screen by then", async () => {
    const { w, one } = await answered();
    const { svc } = w.ctx;
    const then = svc.orchestratorView().activeThreadId!;
    svc.orchestratorClear();
    await w.quit(one.pty);
    await w.pass(2 * SECOND);
    svc.orchestratorSelectThread(then);
    expect(card(w)).toContain(NEVER);
  });

  it("says that it never went in when nobody continues its CLI for a week after a restart", async () => {
    let w = fakeClis();
    const id = await ask(w, await linked(w, "claude"), "Which colour?");
    w = await w.restart(HOUR);
    await crew(w).respond(id, "send", "Blue.");
    w.clock.pass(6 * DAY);
    await w.pass(SECOND);
    expect(card(w)).not.toContain("never went in");
    w.clock.pass(2 * DAY);
    // The next thing that happens to any message looks at the others too.
    await w.ctx.svc.pumpMessages();
    await w.pass(SECOND);
    expect(card(w)).toContain(NEVER);
  });

  it("doesn't call an answer lost that waits for the next start as VibeForge closes", async () => {
    const { w, one } = await answered();
    w.ctx.svc.prepareShutdown();
    await w.quit(one.pty);
    await w.pass(2 * SECOND);
    const next = await w.restart(HOUR);
    expect(card(next)).toContain("|Which colour?|Your reply · Blue.|");
    expect(card(next)).not.toContain("never went in");
    const back = await reopen(next, one, "claude");
    await next.pass(5 * SECOND);
    expect(got(back, "Blue.")).toHaveLength(1);
  });

  it.each([
    ["it was typed in and that is all there is to see", unseen],
    [
      "it was left in the prompt, for the person to send",
      ({ ctx: { host } }: World) => {
        host.look = undefined;
        host.screen = async () => "The tests pass.\nDo you want to run it now?";
      },
    ],
  ])("says that nothing shows it arrived when %s", async (_what, happen) => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const id = await ask(w, one, "Which colour?");
    happen(w, one);
    await crew(w).respond(id, "send", "Blue.");
    await w.pass(MINUTE);
    expect(card(w)).toContain(UNSURE);
  });

  it("says that nothing shows it arrived when it stood in the prompt as the person stopped that CLI's messages", async () => {
    const w = fakeClis();
    const { host, svc } = w.ctx;
    const one = await linked(w, "claude");
    const id = await ask(w, one, "Which colour?");
    // An approval opens over the prompt before Enter is pressed there.
    const send = host.send.bind(host);
    host.send = async (...args) => {
      await send(...args);
      one.cli.show("approval");
    };
    await crew(w).respond(id, "send", "Blue.");
    await w.pass(5 * SECOND);
    svc.stopTalk(one.pty);
    expect(card(w)).toContain(UNSURE);
  });
});
