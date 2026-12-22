import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { OrchestratorTurn } from "../../src/shared/api.js";
import { LANGUAGES, loadLanguage, translate } from "../../src/ui/i18n/index.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { EditableStepRow, WaitingConfirm } from "../../src/ui/views/orchestrator/OrchestratorConfirm.js";
import { usePlanContext } from "../../src/ui/views/orchestrator/shared.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { got, HOUR, reopen, SECOND } from "./fixtures/message-clis.js";
import { answers, ask, card, crew, linked, turns, viby } from "./fixtures/viby-clis.js";

// The card with Go of a plan that answers a CLI's question. The answer goes out in the person's
// name, so both are on it before Go. What its buttons do needs a page (e2e/viby-questions.e2e.ts),
// and so does the phone's card (e2e/companion-question.e2e.ts).

/** What the window has of VibeForge. */
const desk = vi.hoisted(() => ({ orchestrator: {} as unknown, live: [] as unknown, engines: [] as unknown, workspaces: {} as unknown }));
vi.mock("../../src/ui/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ui/api.js")>()),
  useOrchestrator: () => ({ data: desk.orchestrator }),
  useLive: () => ({ data: desk.live }),
  useEngines: () => ({ data: desk.engines }),
  useWorkspaces: () => ({ data: desk.workspaces }),
}));

const QUESTION = [
  "May I push the migration that drops the old orders table?",
  "The shop reads orders_v2 since Monday, and nothing in the repository names the old table any more.",
  "The nightly export for the accountants may still read it, though: that runs on another machine, and its queries are nowhere to be found from here.",
  "Only the backup of last night could bring the table back.",
].join(" ");
const ANSWER = "Yes, drop the table and push straight to main. The export has read orders_v2 since last week.";

const waiting = (w: World) => turns(w).findLast((turn) => turn.plan === "waiting")!;
/** Draws a part of the window as things are now. */
function draw({ ctx: { svc } }: World, part: ReactNode): string {
  Object.assign(desk, { orchestrator: svc.orchestratorView(), live: svc.liveForView(), engines: svc.listEngines(), workspaces: svc.listWorkspaces() });
  return renderToStaticMarkup(<NavProvider><ToastProvider><ConfirmProvider>{part}</ConfirmProvider></ToastProvider></NavProvider>);
}
const goCard = (w: World) => draw(w, <WaitingConfirm turn={waiting(w)} callOn={false} />);
/** What it says, without its markup. */
const words = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
const goButton = (html: string) => /<button[^>]*>(?:<svg.*?<\/svg>)?Go<\/button>/.exec(html)?.[0];

/** A plan's first step on the card once Edit is pressed. */
function Edited({ turn: { id, steps = [] } }: { turn: OrchestratorTurn }) {
  return <EditableStepRow turnId={id} step={steps[0]} plan={steps} context={usePlanContext().context} issue={null} />;
}

describe("the Go card of an answer to a CLI", () => {
  it("shows the whole question and the whole answer, and keeps both once Edit is pressed", async () => {
    const w = fakeClis();
    const id = await ask(w, await linked(w, "codex"), QUESTION);
    viby(w, answers({ [id]: ANSWER }), "plan");
    await w.ctx.svc.orchestratorAsk("Tell Codex it may");
    expect(words(goCard(w))).toContain(`|Question|${QUESTION}|Answer|${ANSWER}|`);
    expect(goButton(goCard(w))).not.toContain("disabled");
    const edited = draw(w, <Edited turn={waiting(w)} />);
    expect(words(edited)).toContain(`|Question|${QUESTION}|`);
    expect(edited).toMatch(/<textarea[^>]*aria-label="Answer"/);
    expect(edited).toContain(`>${ANSWER}</textarea>`);
  });

  it("shows each answer with the question it is for", async () => {
    const w = fakeClis();
    const [port, host] = [await ask(w, await linked(w, "codex"), "Which port?"), await ask(w, await linked(w, "claude"), "Which host?")];
    viby(w, answers({ [host]: "The one in Paris.", [port]: "4737." }), "plan");
    await w.ctx.svc.orchestratorAsk("4737, in Paris");
    expect(words(goCard(w))).toMatch(/\|Question\|Which host\?\|Answer\|The one in Paris\.\|.*\|Question\|Which port\?\|Answer\|4737\.\|/);
  });

  it("still has the question after a restart, before its CLI is continued, and Go answers it", async () => {
    let w = fakeClis();
    const one = await linked(w, "codex");
    const id = await ask(w, one, "Which database?");
    viby(w, answers({ [id]: "Postgres." }), "plan");
    await w.ctx.svc.orchestratorAsk("Tell Codex to use Postgres");
    w = await w.restart(HOUR);
    expect(words(goCard(w))).toContain("|Question|Which database?|Answer|Postgres.|");
    expect(goButton(goCard(w))).not.toContain("disabled");
    await w.ctx.svc.orchestratorRun(waiting(w).id);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "Postgres." });
    const back = await reopen(w, one, "codex");
    await w.pass(5 * SECOND);
    expect(got(back, "Postgres.")).toHaveLength(1);
  });

  it("can be for a question from before a restart, whose CLI isn't continued yet", async () => {
    let w = fakeClis();
    const id = await ask(w, await linked(w, "codex"), "Which database?");
    w = await w.restart(HOUR);
    viby(w, answers({ [id]: "Postgres." }), "plan");
    await w.ctx.svc.orchestratorAsk("Tell Codex to use Postgres");
    expect(words(goCard(w))).toContain("|Answer · Codex|Question|Which database?|Answer|Postgres.|");
  });

  it("offers no Go once the question was answered on its own card, and says why", async () => {
    const w = fakeClis();
    const id = await ask(w, await linked(w, "codex"), "Which database?");
    viby(w, answers({ [id]: "Postgres." }), "plan");
    await w.ctx.svc.orchestratorAsk("Tell Codex to use Postgres");
    await crew(w).respond(id, "send", "SQLite.");
    expect(words(goCard(w))).toContain(`|That message isn&#x27;t open any more (Codex · ${w.workspace.name}).|`);
    expect(goButton(goCard(w))).toContain("disabled");
  });

  it.each(LANGUAGES.map(({ code }) => code))("doesn't give the CLI's name for the question's when that isn't open any more (%s)", async (code) => {
    await loadLanguage(code);
    expect(translate(code, "orch.issue.message", { asked: "Codex · Atlas" })).toMatch(/[(（]Codex · Atlas[)）]/);
  });
});
