import type { OrchestratorTurn } from "../../../src/shared/orchestrator.js";
import type { CliKind, StartOptions, World } from "./fake-clis.js";
import { open, type Opened } from "./message-clis.js";

// Viby in a world of fake-clis.ts, for tests of the questions CLIs ask it: what it plans, the CLIs
// it gave their jobs, and the cards of their questions.

export interface Plan {
  say: string;
  steps: Array<Record<string, unknown>>;
}

/** Viby plans with Claude Code, and plans this each time. With "plan" its steps wait for Go. */
export function viby(w: World, plan: Plan = { say: "Hello.", steps: [] }, mode: "go" | "plan" = "go"): void {
  w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode, projectsFolder: "" } });
  w.ctx.svc.orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false });
}

/** The person has Viby answer these questions, each by its id. */
export const answers = (words: Record<string, string>): Plan => ({
  say: "I'll tell it.",
  steps: Object.entries(words).map(([target, prompt]) => ({ kind: "talk", action: "answer", target, prompt })),
});

/** A CLI that Viby gave its job. */
export async function linked(w: World, kind: CliKind, options: StartOptions = {}): Promise<Opened> {
  const one = await open(w, kind, options);
  crew(w).connect(one.pty, "Build the search page.");
  return one;
}

/** `vibeforge tell viby "…" --ask`: the question's id. */
export async function ask(w: World, from: Opened, text: string): Promise<string> {
  const asked = await w.ctx.svc.tell({ fromPty: from.pty, to: "viby", text, kind: "question" });
  if (!asked.ok) throw new Error(asked.error);
  return asked.id;
}

export const crew = (w: World) => w.ctx.svc.orchestrator.crew;
export const turns = (w: World): OrchestratorTurn[] => w.ctx.svc.orchestratorView().turns;
/** The card of a question in the conversation on screen. */
export const card = (w: World, id: string) => turns(w).find((turn) => turn.note?.question === id)?.note;
