import { expect } from "vitest";
import type { TellResult } from "../../../src/core/service/messages.js";
import { fakeClis, type Cli, type CliKind, type StartOptions, type World, type WorldOptions } from "./fake-clis.js";

// Two CLIs of a kind, for tests of the messages between them. The CLIs are models of Claude Code,
// Codex and Antigravity CLI as they behaved when they were tried (e2e/standins/cli-model.cjs), the
// readers of their screens and logs are the app's own, and the clock is moved by hand.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const KINDS: readonly CliKind[] = ["claude", "codex", "agy"];

export type Terminal = { pty: string; cli: Cli; handle: string };
type Tell = Parameters<World["ctx"]["svc"]["tell"]>[0];

/** A CLI of each kind that is asked for, the first one an asker that has nothing to do. */
export async function world(kind: CliKind, options: StartOptions = {}, of: WorldOptions = {}) {
  const w = fakeClis(of);
  const { svc } = w.ctx;
  const named = async (one: { pty: string; cli: Cli }): Promise<Terminal> => {
    await w.pass(6 * SECOND);
    return { ...one, handle: svc.whoIsHere(one.pty).you! };
  };
  /** One more CLI in the workspace, or in another one (`open: { workspaceId }`). */
  const add = async (more: CliKind, of: StartOptions = {}) => named(await w.start(more, of));
  const asker = await add("claude");
  const cli = await add(kind, options);
  /** A person gives it something to do, and it is at it. */
  const busy = async (text = "Build the whole shop.") => {
    w.type(cli.pty, `${text}\r`);
    await w.pass(3 * SECOND);
    expect(cli.cli.state.working).toBe(true);
  };
  /** Ends steps until the turn is over. */
  const finish = async (one: Terminal = cli) => {
    for (let n = 0; n < 60 && one.cli.state.working; n += 1) {
      one.cli.step();
      await w.pass(SECOND);
    }
    await w.pass(8 * SECOND);
  };
  const tell = (text: string, more: Partial<Tell> = {}) => svc.tell({ fromPty: asker.pty, to: cli.handle, text, ...more });
  /** The same between any two. */
  const between = (from: Terminal, to: Terminal, text: string, more: Partial<Tell> = {}) => svc.tell({ fromPty: from.pty, to: to.handle, text, ...more });
  /** Has `then` happen right after the first paste into `cli`. How often something was pasted there. */
  const afterPaste = (then: () => void): (() => number) => {
    const send = w.ctx.host.send.bind(w.ctx.host);
    let pastes = 0;
    w.ctx.host.send = async (pty, text, enter) => {
      await send(pty, text, enter);
      if (pty !== cli.pty) return;
      pastes += 1;
      if (pastes === 1) then();
    };
    return () => pastes;
  };
  return { ...w, svc, asker, cli, add, busy, finish, tell, between, afterPaste };
}

export type MessageWorld = Awaited<ReturnType<typeof world>>;

/** It reads nothing any more, and with `draws` false doesn't draw either: a computer that is out of breath. The result lets it go on, with all that came in meanwhile. */
export function hang({ cli }: Terminal, { draws = false } = {}): () => void {
  const { key, screen } = cli;
  const last = screen();
  const unread: string[] = [];
  Object.assign(cli, { key: (bytes: string) => void unread.push(bytes), ...(draws ? {} : { screen: () => last }) });
  return () => {
    Object.assign(cli, { key, screen });
    for (const bytes of unread) cli.key(bytes);
  };
}

/** A promise's result, or undefined while it isn't settled. */
export function settled<T>(promise: Promise<T>): () => T | undefined {
  let result: T | undefined;
  void promise.then((value) => (result = value));
  return () => result;
}

export const idOf = (result: TellResult | undefined): string => (result?.ok ? result.id : "");
/** The id in a message a CLI was given. */
export const idIn = (text: string): string => /\bm[0-9a-f]{6}\b/.exec(text)?.[0] ?? "";
/** What this CLI was given that has `text` in it, and how. */
export const got = (one: Terminal, text: string) => one.cli.received.filter((item) => item.text.includes(text)).map((item) => item.how);
