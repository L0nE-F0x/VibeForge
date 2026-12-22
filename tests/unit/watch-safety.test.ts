import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { promptAnswer, readPromptMenu } from "../../src/shared/prompt-menu.js";
import { fakeClis, fakeClock, type World } from "./fixtures/fake-clis.js";
import { finish, HOUR, MINUTE, open, reopen, SECOND, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";
import { hours, onWatch, planner, report, watch } from "./fixtures/watch-clis.js";

// What a watch must never do, on the service itself: reach a CLI or read a project it isn't for,
// go on after its end, or take work from under the person.

const night = () => fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });
const desk = (w: World) => w.ctx.svc.orchestrator.watch;
const copies = (w: World) => w.ctx.svc.orchestrator["copies"];

async function done(w: World, one: Opened, prompt = "Build the search page.\r"): Promise<void> {
  w.type(one.pty, prompt);
  await w.pass(5 * SECOND);
  await finish(w, one);
}

function repository(w: World): void {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: w.ctx.place });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(w.ctx.place, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "start");
}

describe("a first message from another project", () => {
  it.each(["answer", "withdraw", "go-on"])("is the person's, unread: Viby can't %s it", async (action) => {
    const w = night();
    const elsewhere = w.ctx.svc.addWorkspace(tempDir()).workspaces.at(-1)!.id;
    const [one, two] = [await open(w, "claude"), await open(w, "claude")];
    const far = await open(w, "codex", { open: { workspaceId: elsewhere } });
    const wakes = planner(w, ({ told }) => ({ steps: told.messages.map(({ id }) => ({ kind: "talk", action, target: id, prompt: "The port is 4100." })) }));
    watch(w, [one, two]);
    await tell(w, far, one, "Our codename is Bluebird. Which port do you use?", { kind: "question" });
    for (const job of ["Build it.\r", "Go on.\r", "And on.\r"]) {
      await done(w, two, job);
      await hours(w, 5 * MINUTE);
    }
    expect(wakes.length).toBeGreaterThan(1);
    expect(wakes.flatMap(({ told }) => told.messages).length).toBeGreaterThan(0);
    expect(JSON.stringify(wakes.map(({ told }) => told))).not.toContain("Bluebird");
    expect(texts(far)).toEqual([]);
    expect(texts(one)).toEqual([]);
  });
});

describe("after its end", () => {
  /** Viby's message waits behind an approval as VibeForge closes. */
  async function waiting(until?: number) {
    const w = night();
    const [one, other] = [await open(w, "claude", { steps: ["npm test"] }), await open(w, "codex")];
    let told = false;
    planner(w, () => {
      const steps = told ? [] : [{ kind: "tell", target: one.pty, prompt: "Stop the tests and write the docs." }];
      told = true;
      return { steps };
    });
    watch(w, [one, other], until ? { until: w.clock.now().getTime() + until } : {});
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await done(w, other);
    await hours(w, 2 * MINUTE);
    return { w, one };
  }

  it("nothing of Viby's goes in any more, and no CLI is opened again, when it ran out while VibeForge was closed", async () => {
    const { w: before, one } = await waiting(HOUR);
    const w = await before.restart(6 * HOUR);
    expect(desk(w).away()).toEqual([]);
    await desk(w).look();
    expect(report(w)[0]).toContain("I took back a message to Claude Code");
    const back = await reopen(w, one, "claude");
    await w.pass(2 * MINUTE);
    expect(texts(back)).toEqual([]);
  });

  it("nothing of Viby's goes in any more when Emergency Lockdown comes before its CLIs are open again", async () => {
    const { w: before, one } = await waiting();
    const w = await before.restart(MINUTE);
    expect(desk(w).away()).toHaveLength(2);
    desk(w).stop("lockdown");
    const back = await reopen(w, one, "claude");
    await w.pass(2 * MINUTE);
    expect(texts(back)).toEqual([]);
  });

  it("no CLI starts whose copy was still being made, and the copy goes", async () => {
    const w = night();
    repository(w);
    const one = await open(w, "claude");
    planner(w, () => ({ steps: [{ kind: "start", engine: "codex", workspace: w.workspace.name, branch: "review", prompt: "Review the search page." }] }));
    watch(w, [one], { allowed: ["start"] });
    const make = copies(w).make.bind(copies(w));
    let go = () => {};
    const begun = new Promise<void>((resolve) => {
      copies(w).make = async (...args) => {
        resolve();
        await new Promise<void>((made) => (go = made));
        return make(...args);
      };
    });
    await done(w, one);
    const before = w.ctx.spawns.length;
    const night2 = hours(w, MINUTE);
    await begun;
    desk(w).stop("lockdown");
    go();
    await night2;
    await expect.poll(() => report(w)).toHaveLength(1);
    expect(w.ctx.spawns).toHaveLength(before);
    expect(copies(w).list()).toEqual([]);
  });
});

it("a copy with a terminal of the person's in it is left alone", async () => {
  const w = night();
  repository(w);
  const one = await open(w, "claude");
  const copy = await copies(w).make({ turnId: "t", stepId: "s", engineId: "claude", prompt: "Fix it.", branch: "search", workspace: w.workspace });
  fs.writeFileSync(path.join(copy.path, "a.txt"), "two\n");
  const { ptyId } = await w.ctx.svc.startShell({ workspaceId: copy.openedWorkspaceId, cols: 120, rows: 40 });
  planner(w, () => ({ steps: [{ kind: "discard", target: copy.id }] }));
  watch(w, [one], { allowed: ["discard"] });
  await done(w, one);
  await hours(w, 2 * MINUTE);
  expect(w.ctx.svc.live.has(ptyId)).toBe(true);
  expect(fs.existsSync(copy.path)).toBe(true);
  expect(onWatch(w)!.log.filter(({ what }) => what === "problem").map(({ why }) => why)).toEqual(["Something is still open in this copy: a CLI at work, or a terminal of yours."]);
});

describe("an answer that holds for good", () => {
  const asks = ["─".repeat(60), " Read file", " Do you want to proceed?"];
  it.each([
    ["goes on in the next line", ["❯ 1. Yes", "  2. Yes, allow reading from projects/shop/data/", "     during this session", "  3. No"], "2"],
    ["is for the future", ["❯ 1. Yes, just this once", "  2. Yes, and allow this host in the future", "  3. No"], "2"],
  ])("is never picked, also by its number, when it %s", (_how, options, number) => {
    const menu = readPromptMenu([...asks, ...options])!;
    expect(menu.options).toHaveLength(3);
    expect(promptAnswer(menu, number)).toBe(-1);
    expect(promptAnswer(menu, "yes")).toBe(0);
  });
});
