import fs from "node:fs";
import { vi } from "vitest";
import type { CliFacts } from "../../../src/core/side-rules.js";
import { watchFile } from "../../../src/core/service/watch.js";
import type { PlanMessage } from "../../../src/shared/orchestrator.js";
import type { WatchRequest } from "../../../src/shared/watch.js";
import type { World } from "./fake-clis.js";
import { SECOND, type Opened } from "./message-clis.js";

// Viby on watch over CLIs of fake-clis.ts, with a planner the test writes: what it is told, what
// it answers, and time that goes by while the watch looks.

/** What Viby is told when it is woken, as its planner reads it. */
export interface Told {
  goal: string;
  watchEndsIn: string;
  whatWokeYou: Array<{ when: string; cli?: string; what: string; detail?: string; why?: string }>;
  clis: Array<Omit<CliFacts, "for"> & { for?: string }>;
  messages: Array<Omit<PlanMessage, "age"> & { sent: string }>;
  waitingInACircle?: string[];
  planLimits?: string[];
  copies?: Array<{ id: string; name: string; branch: string; workspace: string }>;
  canStart?: { clis: string[]; agents: string[]; workspaces: string[] };
  log: Array<{ when: string; cli?: string; what: string; detail?: string; why?: string }>;
}

export interface Wake {
  /** When it was woken (ms). */
  at: number;
  told: Told;
  rules: string;
  /** What it was shown of what it asked to look at. */
  findings: string;
  signal: AbortSignal;
}

type Step = { kind: string } & Record<string, unknown>;
type Answer = { say?: string; steps?: Step[] };

/** Viby's planner: every call it gets, and `answer` for what it says. It may take its time, or throw. */
export function planner(w: World, answer: (wake: Wake) => Answer | Promise<Answer> = () => ({})) {
  w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "never", projectsFolder: "" } });
  const wakes: Wake[] = [];
  w.ctx.svc.orchestrator.runner = vi.fn(async (argv: string[], _cwd: string, signal: AbortSignal) => {
    const [facts, findings = ""] = argv.at(-1)!.split("\n\n[What you asked to see.");
    const wake: Wake = { at: w.clock.now().getTime(), told: JSON.parse(facts), rules: argv[argv.indexOf("--append-system-prompt") + 1], findings, signal };
    wakes.push(wake);
    const { say = "", steps = [] } = await answer(wake);
    return { code: 0, stdout: JSON.stringify({ structured_output: { say, steps } }), stderr: "", timedOut: false };
  });
  return wakes;
}

/** The person puts Viby on watch over these. */
export function watch(w: World, over: readonly Opened[], request: Partial<WatchRequest> = {}): void {
  w.ctx.svc.orchestrator.startWatch({ goal: "The search page is done and its tests pass.", ptyIds: over.map((one) => one.pty), ...request });
}

/** Time goes by, with the watch looking as it does: every 15 seconds. */
export async function hours(w: World, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 15 * SECOND) {
    await w.pass(Math.min(left, 15 * SECOND));
    await w.ctx.svc.orchestrator.watch.look();
  }
}

export const onWatch = (w: World) => w.ctx.svc.orchestratorView().watch;
/** The report it gave, as it stands in the conversation. */
export const report = (w: World) => w.ctx.svc.orchestratorView().turns.filter((turn) => turn.watchId).map((turn) => turn.text);
export const savedWatch = (w: World) => (fs.existsSync(watchFile(w.ctx.dataRoot)) ? JSON.parse(fs.readFileSync(watchFile(w.ctx.dataRoot), "utf8")) : null);
