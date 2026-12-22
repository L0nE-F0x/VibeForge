import fs from "node:fs";
import { expect, vi } from "vitest";
import { inboxFile } from "../../../src/core/service/messages-inbox.js";
import type { InboxCommand, TellInput, TellResult } from "../../../src/core/service/messages.js";
import type { InboxMessage } from "../../../src/shared/inbox.js";
import type { Cli, CliKind, StartOptions, World } from "./fake-clis.js";

// CLIs opened one by one in a world of fake-clis.ts, for tests of the messages between them over a
// restart: what each was sent, what is saved, and what `vibeforge tell` and `vibeforge inbox` print.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const KINDS: readonly CliKind[] = ["claude", "codex", "agy"];

export interface Opened {
  pty: string;
  cli: Cli;
  handle: string;
  /** The run it is recorded under, to continue it after a restart. */
  runId: string;
}

export async function open(w: World, kind: CliKind, options: StartOptions = {}): Promise<Opened> {
  const { pty, cli } = await w.start(kind, options);
  await w.pass(6 * SECOND);
  // One typed into a shell is recorded a moment later, and that takes real time.
  await expect.poll(() => w.ctx.svc.live.get(pty)?.runId).toBeTruthy();
  return { pty, cli, handle: w.ctx.svc.whoIsHere(pty).you!, runId: w.ctx.svc.live.get(pty)!.runId! };
}

/** The same CLI after a restart, its session continued. */
export const reopen = (w: World, one: Opened, kind: CliKind, { open: how, ...options }: StartOptions = {}) => open(w, kind, { ...options, open: { ...how, continueRun: one.runId } });

/** A person gives it something to do, and it is at it. */
export async function busy(w: World, one: Opened): Promise<void> {
  w.type(one.pty, "Build the whole shop.\r");
  await w.pass(3 * SECOND);
  expect(one.cli.state.working).toBe(true);
}

/** Something opens there that a person has to answer first. */
export async function blocked(w: World, one: Opened): Promise<void> {
  one.cli.show("approval");
  await w.pass(2 * SECOND);
}

/** Its turn ends, and what waited for that goes in. */
export async function finish(w: World, one: Opened): Promise<void> {
  for (let n = 0; n < 60 && one.cli.state.working; n += 1) {
    one.cli.step();
    await w.pass(SECOND);
  }
  await w.pass(5 * SECOND);
}

/** Nothing shows that the next message arrived there: its log can't be read, and once Enter was pressed its screen doesn't say either. */
export function unseen(w: World, one: Pick<Opened, "pty">): void {
  const { host } = w.ctx;
  const [look, press] = [host.look!.bind(host), host.press!.bind(host)];
  let pressed = false;
  host.arrived = async () => null;
  host.press = async (...args) => {
    pressed ||= args[0] === one.pty;
    return press(...args);
  };
  host.look = async (pty) => {
    const seen = await look(pty);
    return seen && pressed && pty === one.pty ? { ...seen, rows: seen.rows.map((row) => row.replace(/\bm[0-9a-f]{6}\b/g, "")) } : seen;
  };
}

export type Told = TellResult & { id: string };

/** `vibeforge tell`, with what it printed: it answers at once unless the message goes in right away. `from` null is a terminal outside VibeForge. */
export async function tell(w: World, from: Opened | null, to: Opened, text: string, more: Partial<TellInput> = {}): Promise<Told> {
  const sent = w.ctx.svc.tell({ fromPty: from?.pty ?? null, to: to.handle, text, ...more });
  await w.pass(3 * SECOND);
  return { id: "", ...(await sent) } as Told;
}

/** The person has Viby answer a question that one CLI asked another. */
export async function personAnswers({ ctx: { svc } }: Pick<World, "ctx">, id: string, text: string): Promise<void> {
  svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });
  const plan = { say: "I'll tell it.", steps: [{ kind: "talk", action: "answer", target: id, prompt: text }] };
  svc.orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false });
  await svc.orchestratorAsk(`Tell it: ${text}`);
  await vi.waitFor(() => expect(svc.orchestratorView().turns.findLast((turn) => turn.steps?.length)?.plan).toBe("done"));
}

/** What `vibeforge inbox` prints for this CLI. */
export function inbox(w: World, one: Opened, action: InboxCommand["action"] = "read", id?: string, text?: string): string {
  const result = w.ctx.svc.inboxCommand({ fromPty: one.pty, action, id, text });
  return result.ok ? result.text : `refused: ${result.error}`;
}

/** What a CLI was given that has `text` in it, whole. */
export const got = (one: Opened, text: string) => one.cli.received.filter((item) => item.text.includes(text));
/** All it was given, whole. */
export const texts = (one: Opened) => one.cli.received.map((item) => item.text);
/** What the terminal's pane shows of its messages. */
export const talkOf = (w: World, one: Opened) => w.ctx.svc.liveForView().find((session) => session.ptyId === one.pty)?.talk;
export const saved = (w: World): InboxMessage[] => JSON.parse(fs.readFileSync(inboxFile(w.ctx.dataRoot), "utf8"));
/** The saved message with this id. */
export const savedOf = (w: World, id: string) => saved(w).find((message) => message.id === id);
