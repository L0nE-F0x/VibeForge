import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { answers, listenControl } from "../../electron/control.js";
import { controlSocketPath, fallbackSocketDir, parseTalkRequest, prepareSocketDir, TALK_REQUEST_MAX, TalkRateLimiter, type TalkRequest } from "../../src/core/control.js";
import { SENDER_KINDS } from "../../src/shared/messages.js";
import { SECURITY_ERRORS, type ControlSocketPolicy } from "../../src/shared/security.js";
import { fakeClis, type CliKind } from "./fixtures/fake-clis.js";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0" },
  clipboard: {},
  dialog: {},
  ipcMain: { handle: () => undefined },
  shell: {},
}));

const uid = process.getuid?.() ?? 0;
const data = "/home/me/.local/share/vibeforge";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-sock-"));
}

const mode = (dir: string) => fs.statSync(dir).mode & 0o777;

/**
 * scripts/vibeforge's control_sock(), run in bash. With `tmp`, its /tmp is swapped for that folder
 * so the test never makes anything in the real /tmp.
 */
function controlSock(env: { runtime?: string; tmp?: string }): { out: string; err: string; status: number | null } {
  const script = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "scripts", "vibeforge"), "utf8");
  let fn = /^control_sock\(\) \{\n[\s\S]*?^\}\n/m.exec(script)?.[0] ?? "";
  expect(fn).toContain('dir="/tmp/vibeforge-$(id -u)"');
  if (env.tmp) fn = fn.replace('dir="/tmp/vibeforge-', `dir="${env.tmp}/vibeforge-`);
  const result = spawnSync("bash", ["-c", `set -euo pipefail\n${fn}\ncontrol_sock`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: "/home/me", VIBEFORGE_DATA: data, ...(env.runtime ? { XDG_RUNTIME_DIR: env.runtime } : {}) },
  });
  return { out: result.stdout.trim(), err: result.stderr.trim(), status: result.status };
}

describe("the control socket's path", () => {
  it("sits in the runtime folder, or else in a private folder in /tmp, the same in TypeScript and bash", () => {
    expect(controlSocketPath(data, "/run/user/1000", 1000)).toMatch(/^\/run\/user\/1000\/vibeforge-[0-9a-f]{8}\.sock$/);
    expect(controlSocketPath(data, undefined, 42)).toMatch(/^\/tmp\/vibeforge-42\/vibeforge-[0-9a-f]{8}\.sock$/);
    expect(path.dirname(controlSocketPath(data, "", 42))).toBe(fallbackSocketDir(42));

    const runtime = tempDir();
    expect(controlSock({ runtime })).toEqual({ out: controlSocketPath(data, runtime, uid), err: "", status: 0 });
    const tmp = tempDir();
    expect(controlSock({ tmp }).out).toBe(controlSocketPath(data, undefined, uid, tmp));
    expect(mode(fallbackSocketDir(uid, tmp))).toBe(0o700);
  });

  it("makes the /tmp folder private, and closes up one of its own that was left open", () => {
    const tmp = tempDir();
    const socket = controlSocketPath(data, undefined, uid, tmp);
    expect(prepareSocketDir(socket, uid, tmp)).toBe(true);
    expect(mode(path.dirname(socket))).toBe(0o700);
    fs.chmodSync(path.dirname(socket), 0o755);
    expect(prepareSocketDir(socket, uid, tmp)).toBe(true);
    expect(mode(path.dirname(socket))).toBe(0o700);

    const shared = tempDir();
    fs.mkdirSync(fallbackSocketDir(uid, shared), { mode: 0o777 });
    fs.chmodSync(fallbackSocketDir(uid, shared), 0o777);
    expect(controlSock({ tmp: shared }).out).toBe(controlSocketPath(data, undefined, uid, shared));
    expect(mode(fallbackSocketDir(uid, shared))).toBe(0o700);
  });

  it("won't use a /tmp folder that someone else made, or a link or file in its place", () => {
    // Someone else's folder: the same check, seen as a user it doesn't belong to.
    const tmp = tempDir();
    expect(prepareSocketDir(controlSocketPath(data, undefined, uid + 1, tmp), uid + 1, tmp)).toBe(false);

    const linked = tempDir();
    fs.symlinkSync(tempDir(), fallbackSocketDir(uid, linked));
    expect(prepareSocketDir(controlSocketPath(data, undefined, uid, linked), uid, linked)).toBe(false);
    expect(controlSock({ tmp: linked })).toMatchObject({ out: "", status: 0 });
    expect(controlSock({ tmp: linked }).err).toContain("isn't yours");

    const file = tempDir();
    fs.writeFileSync(fallbackSocketDir(uid, file), "");
    expect(prepareSocketDir(controlSocketPath(data, undefined, uid, file), uid, file)).toBe(false);
    expect(controlSock({ tmp: file }).out).toBe("");
  });

  it("leaves a runtime folder alone", () => {
    const runtime = tempDir();
    fs.chmodSync(runtime, 0o755);
    expect(prepareSocketDir(controlSocketPath(data, runtime, uid), uid)).toBe(true);
    expect(mode(runtime)).toBe(0o755);
  });
});

describe("a tell on the control socket", () => {
  const tell = (more: object) => parseTalkRequest(JSON.stringify({ op: "tell", pty: "p1", to: "codex", text: "Which port?", wait: false, ...more }));

  it("says what the message is for and which one it answers, when its sender did", () => {
    expect(tell({})).toEqual({ op: "tell", pty: "p1", to: "codex", text: "Which port?", wait: false });
    for (const kind of SENDER_KINDS) expect(tell({ kind })).toMatchObject({ kind, text: "Which port?" });
    expect(tell({ re: "m4f2a91" })).toMatchObject({ re: "m4f2a91", text: "Which port?" });
    expect(tell({ kind: "question", re: " #M4F2A91" })).toMatchObject({ kind: "question", re: "m4f2a91" });
  });

  it("says which message it goes instead of: one by its id, or with an empty one the last that waits", () => {
    expect(tell({ replace: "#M4F2A91" })).toMatchObject({ replace: "m4f2a91", text: "Which port?" });
    expect(tell({ replace: "" })).toMatchObject({ replace: "", text: "Which port?" });
    for (const replace of [" ", "4f2a91", "m4f2a91 m0c11d2", `${" ".repeat(100)}m4f2a91`, null, true, ["m4f2a91"]]) expect(tell({ replace }), JSON.stringify(replace)).toBeNull();
  });

  it("is refused with a kind that isn't a sender's to give, or an id that isn't one", () => {
    for (const kind of ["answer", "report", "review", "ask", "Question", "", null, 1, ["question"]]) expect(tell({ kind }), JSON.stringify(kind)).toBeNull();
    for (const re of ["", "4f2a91", "m4f2a9", "m4f2a91 m0c11d2", `${" ".repeat(500)}m4f2a91`, null, 4, ["m4f2a91"]]) expect(tell({ re }), JSON.stringify(re)).toBeNull();
  });
});

describe("an inbox request on the control socket", () => {
  const inbox = (more: object) => parseTalkRequest(JSON.stringify({ op: "inbox", pty: "p1", ptyToken: "token", ...more }));
  const base = { op: "inbox", pty: "p1", ptyToken: "token" };

  it("reads what waits or lists what was sent, and changes or takes back one message by its id", () => {
    expect(inbox({ action: "read" })).toEqual({ ...base, action: "read" });
    expect(inbox({ action: "sent" })).toEqual({ ...base, action: "sent" });
    expect(inbox({ action: "withdraw", id: " #M4F2A91" })).toEqual({ ...base, action: "withdraw", id: "m4f2a91" });
    expect(inbox({ action: "edit", id: "m4f2a91", text: "The tests pass." })).toEqual({ ...base, action: "edit", id: "m4f2a91", text: "The tests pass." });
  });

  it("is refused with any other action, without the id of one message, or an edit without words", () => {
    const wrong = [
      {},
      { action: "" },
      { action: "delete", id: "m4f2a91" },
      { action: ["read"] },
      { action: "withdraw" },
      { action: "withdraw", id: "4f2a91" },
      { action: "withdraw", id: ["m4f2a91"] },
      { action: "edit", text: "The tests pass." },
      { action: "edit", id: "m4f2a91" },
      { action: "edit", id: "m4f2a91", text: "" },
      { action: "edit", id: "m4f2a91", text: ["The tests pass."] },
      { action: "edit", id: "m4f2a91", text: "x".repeat(TALK_REQUEST_MAX + 1) },
    ];
    for (const more of wrong) expect(inbox(more), JSON.stringify(more).slice(0, 80)).toBeNull();
  });
});

describe("the window's answer to a request", () => {
  const auth = { pty: "p1", ptyToken: "token" };
  const gone = new AbortController().signal;
  /** One of each, as its command sends it. */
  const REQUESTS: { [Op in TalkRequest["op"]]: Extract<TalkRequest, { op: Op }> } = {
    who: { op: "who", ...auth },
    viby: { op: "viby", ...auth, kind: "status", text: "Tests passed." },
    tell: { op: "tell", ...auth, to: "codex", text: "Which port?", wait: false },
    inbox: { op: "inbox", ...auth, action: "sent" },
    task: { op: "task", ...auth, agent: "builder", text: "Write the tests.", start: true, wait: false },
    apply: { op: "apply", ...auth, task: "task-1" },
    remember: { op: "remember", ...auth, text: "Tests use vitest." },
    show: { op: "show", ...auth, paths: ["out/render.png"], cwd: "/tmp" },
  };

  /** A window whose service answers `answer` to everything, and has `waiting` messages for the CLI in p1. */
  async function open({ answer = { ok: true } as object, waiting = 0 } = {}) {
    const { answerTalk } = await import("../../electron/ipc.js");
    const answered = () => vi.fn((_input: object) => answer);
    const service = {
      ptyTokens: new Map([[auth.pty, auth.ptyToken]]),
      whoIsHere: vi.fn(() => ({ you: "claude", clis: [], agents: [], ...answer })),
      orchestrator: { crew: { receive: answered() } },
      tell: answered(),
      inboxCommand: answered(),
      handTask: answered(),
      applyHandedTask: answered(),
      rememberFromPty: answered(),
      presentInViewer: answered(),
      unreadMessages: vi.fn((pty: string) => (pty === auth.pty ? waiting : 0)),
    };
    const locks = { policy: "full" as ControlSocketPolicy, paused: false };
    const audit = vi.fn();
    const security = { controlSocketPolicy: () => locks.policy, isRemotePaused: () => locks.paused, audit };
    const limiter = new TalkRateLimiter({ now: () => 0 });
    return { service, locks, audit, limiter, ask: (request: TalkRequest) => answerTalk({ service } as never, request, gone, limiter, security) };
  }

  it("comes from the CLI's own inbox for vibeforge inbox, and hands no task out", async () => {
    const { ask, service, audit } = await open({ answer: { ok: true, text: "No new messages." } });
    expect(await ask({ op: "inbox", ...auth, action: "read" })).toEqual({ ok: true, text: "No new messages." });
    await ask({ op: "inbox", ...auth, action: "sent" });
    await ask({ op: "inbox", ...auth, action: "edit", id: "m4f2a91", text: "The tests pass." });
    await ask({ op: "inbox", ...auth, action: "withdraw", id: "m4f2a91" });
    expect(service.inboxCommand.mock.calls.map(([input]) => input)).toEqual([
      { fromPty: "p1", action: "read" },
      { fromPty: "p1", action: "sent" },
      { fromPty: "p1", action: "edit", id: "m4f2a91", text: "The tests pass." },
      { fromPty: "p1", action: "withdraw", id: "m4f2a91" },
    ]);
    expect(service.handTask).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([event]) => event)).toEqual(Array.from({ length: 4 }, () => expect.objectContaining({ category: "control-socket", action: "inbox", outcome: "ok" })));
  });

  it("passes on which message a tell goes instead of", async () => {
    const { ask, service } = await open();
    for (const replace of [undefined, "", "m4f2a91"]) await ask({ ...REQUESTS.tell, replace });
    expect(service.tell.mock.calls.map(([input]) => input)).toMatchObject([{ replace: undefined }, { replace: "" }, { replace: "m4f2a91" }]);
  });

  it.each(Object.values(REQUESTS))("says how many messages wait for the CLI that asked, done or refused: $op", async (request) => {
    expect(await (await open({ waiting: 2 })).ask(request)).toMatchObject({ ok: true, unread: 2 });
    expect(await (await open({ waiting: 1, answer: { ok: false, error: "No." } })).ask(request)).toMatchObject({ ok: false, error: "No.", unread: 1 });
    expect(await (await open()).ask(request)).not.toHaveProperty("unread");
  });

  it("doesn't count them for the command that has just read them, or for a terminal outside VibeForge", async () => {
    const { ask, service } = await open({ waiting: 2 });
    expect(await ask({ op: "inbox", ...auth, action: "read" })).toEqual({ ok: true });
    expect(await ask({ op: "who", pty: null })).not.toHaveProperty("unread");
    expect(service.unreadMessages).not.toHaveBeenCalled();
  });

  it("refuses vibeforge inbox like the rest: control off or voice only, locked, a wrong token, or too often", async () => {
    const { ask, service, locks, audit, limiter } = await open({ waiting: 2 });
    const refused = async (request: TalkRequest) => {
      const answer = await ask(request);
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ category: "control-socket", action: "inbox", outcome: "denied" }));
      return answer;
    };
    for (const action of ["read", "sent"] as const) {
      const request: TalkRequest = { op: "inbox", ...auth, action };
      locks.policy = "off";
      expect(await refused(request)).toEqual({ ok: false, error: SECURITY_ERRORS.controlOff });
      locks.policy = "voice-only";
      expect(await refused(request)).toEqual({ ok: false, error: SECURITY_ERRORS.controlVoiceOnly });
      locks.policy = "full";
      locks.paused = true;
      expect(await refused(request)).toEqual({ ok: false, error: SECURITY_ERRORS.remotePaused });
      locks.paused = false;
      expect(await refused({ ...request, ptyToken: "nekot" })).toEqual({ ok: false, error: expect.stringContaining("token isn't valid") });
      expect(await refused({ ...request, ptyToken: undefined })).toEqual({ ok: false, error: expect.stringContaining("token isn't valid") });
    }
    while (limiter.take(auth.pty));
    expect(await refused({ op: "inbox", ...auth, action: "read" })).toEqual({ ok: false, error: expect.stringContaining("Too many control requests") });
    expect(service.inboxCommand).not.toHaveBeenCalled();
  });
});

describe("vibeforge inbox in a CLI's terminal", () => {
  it("is offered under its other commands while messages wait, reads them in the middle of the turn, and they aren't typed in after that", async () => {
    const { answerTalk } = await import("../../electron/ipc.js");
    const w = fakeClis();
    const { svc } = w.ctx;
    const start = async (kind: CliKind, steps: number) => {
      const { pty, cli } = await w.start(kind, { steps });
      svc.ptyTokens.set(pty, `token-${kind}`);
      await w.pass(6000);
      return { pty, cli };
    };
    const [claude, codex] = [await start("claude", 3), await start("codex", 12)];
    w.type(codex.pty, "Build the whole shop.\r");
    await w.pass(3000);
    expect(codex.cli.state.working).toBe(true);

    const socket = path.join(tempDir(), "c.sock");
    const ctx = { service: svc } as never;
    let policy: ControlSocketPolicy = "full";
    const stop = listenControl(socket, { warn: () => undefined } as never, () => undefined, (request, gone) => answerTalk(ctx, request, gone), { policy: () => policy });
    await vi.waitFor(async () => expect(await answers(socket)).toBe(true), { timeout: 10_000 });
    /** `vibeforge …`, typed by the CLI in `pty`. */
    const run = ({ pty }: { pty: string }, ...args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn("/bin/bash", [path.join(import.meta.dirname, "..", "..", "scripts", "vibeforge"), ...args], {
          env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.dirname(socket), VIBEFORGE_SOCKET: socket, VIBEFORGE_PTY: pty, VIBEFORGE_PTY_TOKEN: svc.ptyTokens.get(pty) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    try {
      // News for a CLI that works waits for the end of its turn.
      const first = await run(claude, "tell", "codex", "The orders table has a new column, paid_at.");
      expect(first).toMatchObject({ code: 0, stderr: "", stdout: expect.stringMatching(/^Waiting for codex \(m[0-9a-f]{6}\)\. /) });
      expect(await run(codex, "who")).toMatchObject({ code: 0, stdout: expect.stringContaining("You are codex."), stderr: "1 message waits for you. Read it now with: vibeforge inbox\n" });
      // Its sender has second thoughts, twice.
      const second = await run(claude, "tell", "codex", "--replace", "The orders table has two new columns.");
      const id = /m[0-9a-f]{6}/.exec(second.stdout)![0];
      expect(await run(claude, "inbox", "edit", id, "The orders table has three new columns.")).toEqual({ code: 0, stdout: `${id} now says that. It still waits for Codex.\n`, stderr: "" });
      expect((await run(claude, "inbox", "sent")).stdout).toMatch(new RegExp(`${id}  message to Codex, just now: waiting.*"The orders table has three new columns\\."\n.*replaced by ${id}\\.`));
      await run(claude, "tell", "codex", "The build takes 4 minutes.");
      expect(await run(codex, "tell", "nobody", "Hello.")).toMatchObject({ code: 1, stderr: expect.stringMatching(/^vibeforge: No CLI called "nobody".*\n2 messages wait for you\. Read them now with: vibeforge inbox\n$/) });

      // The answer it waits for is what it prints, not one more that waits.
      const asked = run(codex, "tell", "claude", "--wait", "Which port?");
      await vi.waitFor(
        async () => {
          await w.pass(1000);
          expect(claude.cli.received).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await run(claude, "tell", "codex", "--re", /m[0-9a-f]{6}/.exec(claude.cli.received[0].text)![0], "4737.");
      expect(await asked).toEqual({ code: 0, stdout: "4737.\n", stderr: "2 messages wait for you. Read them now with: vibeforge inbox\n" });

      // Voice only: nothing is read, and nothing is lost.
      policy = "voice-only";
      expect(await run(codex, "inbox")).toEqual({ code: 1, stdout: "", stderr: `vibeforge: ${SECURITY_ERRORS.controlVoiceOnly}\n` });
      policy = "full";
      const read = await run(codex, "inbox");
      expect(read).toMatchObject({ code: 0, stderr: "" });
      expect(read.stdout).toMatch(/^2 new messages, oldest first:\n.*three new columns.*4 minutes/s);
      expect(await run(codex, "who")).toMatchObject({ code: 0, stderr: "" });
      expect((await run(codex, "inbox")).stdout).toBe("No new messages.\n");
    } finally {
      stop();
    }
    while (codex.cli.state.working) codex.cli.step();
    await w.pass(10_000);
    expect(codex.cli.received.map(({ text }) => text)).toEqual(["Build the whole shop."]);
  });
});

describe("listening on the control socket", () => {
  const ask = (socket: string, line: string) =>
    new Promise<string>((resolve, reject) => {
      const client = net.connect(socket, () => client.end(`${line}\n`));
      let out = "";
      client.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      client.on("end", () => resolve(out));
      client.on("error", reject);
    });
  const log = () => {
    const warned: string[] = [];
    return { warned, log: { warn: (line: string) => warned.push(line), info: () => undefined, error: () => undefined } as never };
  };
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let tries = 0; tries < 100 && !(await check()); tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it("takes over a socket file a crashed run left, and leaves one another VibeForge is using", async () => {
    const dir = tempDir();
    const socket = path.join(dir, "vf.sock");
    // Left by a crash: a socket file nothing listens on.
    const crashed = net.createServer().listen(socket);
    await new Promise((resolve) => crashed.once("listening", resolve));
    await new Promise((resolve) => {
      crashed.close(resolve);
      fs.writeFileSync(socket, "");
    });
    const first = log();
    const stopFirst = listenControl(socket, first.log, () => undefined, async () => ({ ok: true, from: "first" }));
    await until(async () => (await answers(socket)) === true);
    expect(await ask(socket, JSON.stringify({ op: "who", pty: null }))).toContain('"from":"first"');

    // A second VibeForge on the same data folder: it neither steals nor deletes the socket.
    const second = log();
    const stopSecond = listenControl(socket, second.log, () => undefined, async () => ({ ok: true, from: "second" }));
    await until(() => second.warned.length > 0);
    expect(second.warned[0]).toContain("another VibeForge is listening");
    stopSecond();
    expect(await ask(socket, JSON.stringify({ op: "who", pty: null }))).toContain('"from":"first"');
    stopFirst();
    expect(fs.existsSync(socket)).toBe(false);
  });

  it("rejects symlinked runtime dirs and socket paths, and parses ptyToken", () => {
    const base = tempDir();
    const targetDir = tempDir();
    const symRuntime = path.join(base, "rt-link");
    fs.symlinkSync(targetDir, symRuntime);
    expect(prepareSocketDir(controlSocketPath(data, symRuntime, uid), uid)).toBe(false);

    const realRuntime = tempDir();
    const sock = controlSocketPath(data, realRuntime, uid);
    fs.symlinkSync("/tmp/elsewhere.sock", sock);
    expect(prepareSocketDir(sock, uid)).toBe(false);

    expect(parseTalkRequest(JSON.stringify({ op: "who", pty: "p1", ptyToken: "secret-hex" }))).toEqual({ op: "who", pty: "p1", ptyToken: "secret-hex" });
  });

  it("caps simultaneous control socket connections and rate-limits callers per pty and outside", async () => {
    const dir = tempDir();
    const socket = path.join(dir, "cap.sock");
    let holdOpen: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      holdOpen = resolve;
    });
    let inTalk = 0;
    const stop = listenControl(
      socket,
      log().log,
      () => undefined,
      async () => {
        inTalk += 1;
        await held;
        return { ok: true };
      },
      { maxConnections: 1 },
    );
    await until(async () => (await answers(socket)) === true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // One live connection takes the single slot; a second concurrent connection is dropped by maxConnections=1.
    const first = net.connect(socket, () => first.write(`${JSON.stringify({ op: "who", pty: null })}\n`));
    first.on("error", () => undefined);
    await until(() => inTalk === 1);
    const secondOutcome = await new Promise<string>((resolve) => {
      const second = net.connect(socket, () => {
        second.write(`${JSON.stringify({ op: "who", pty: null })}\n`);
      });
      const timer = setTimeout(() => {
        second.destroy();
        resolve("timedout");
      }, 400);
      second.on("close", () => {
        clearTimeout(timer);
        resolve("closed");
      });
      second.on("error", () => {
        clearTimeout(timer);
        resolve("closed");
      });
      second.on("data", () => {
        clearTimeout(timer);
        resolve("data");
      });
    });
    expect(secondOutcome).toBe("closed");
    holdOpen();
    first.destroy();
    stop();

    // Token bucket rate limiter isolates outside callers from per-PTY buckets and refills over time.
    const control = await import("../../src/core/control.js");
    let now = 1000;
    const limiter = new control.TalkRateLimiter({ outsideCapacity: 2, outsideRefillPerSec: 1, ptyCapacity: 3, ptyRefillPerSec: 1, now: () => now });
    expect(limiter.take(null)).toBe(true);
    expect(limiter.take(null)).toBe(true);
    expect(limiter.take(null)).toBe(false);
    // Authenticated PTYs keep their own budget.
    expect(limiter.take("pty-1")).toBe(true);
    expect(limiter.take("pty-1")).toBe(true);
    expect(limiter.take("pty-1")).toBe(true);
    expect(limiter.take("pty-1")).toBe(false);
    now += 1000;
    expect(limiter.take(null)).toBe(true);

    // LRU bucket eviction skips "outside" so heavy PTY churn never resets unauthenticated throttling.
    const capped = new control.TalkRateLimiter({ outsideCapacity: 2, ptyCapacity: 1, maxBuckets: 8, now: () => 0 });
    expect(capped.take(null)).toBe(true);
    expect(capped.take("pty-0")).toBe(true);
    expect(capped.take("pty-0")).toBe(false);
    for (let i = 1; i <= 8; i += 1) expect(capped.take(`pty-${i}`)).toBe(true);
    expect(capped.take("pty-0")).toBe(true);
    expect(capped.take(null)).toBe(true);
    expect(capped.take(null)).toBe(false);

    // answerTalk fails closed on a live PTY that has no registered token and enforces the limiter.
    const { answerTalk } = await import("../../electron/ipc.js");
    const receive = vi.fn(async () => ({ ok: true, id: "m4f2a91", timedOut: true }));
    const live = new Map([["pty-live", { ptyId: "pty-live" }]]);
    const ptyTokens = new Map([["pty-authed", "good-token"]]);
    const ctx = {
      service: {
        live,
        ptyTokens,
        whoIsHere: () => ({ you: null, clis: [], agents: [] }),
        unreadMessages: () => 0,
        tell: vi.fn(async () => ({ ok: true })),
        handTask: vi.fn(async () => ({ ok: true })),
        applyHandedTask: vi.fn(async () => ({ ok: true })),
        orchestrator: { crew: { receive } },
      },
    } as never;

    const req = { op: "viby", pty: "pty-authed", ptyToken: "good-token", kind: "ask", text: "Which test?" } as const;
    const gone = new AbortController().signal;
    const unregistered = await answerTalk(ctx, { op: "who", pty: "pty-live" }, new AbortController().signal);
    expect(unregistered).toMatchObject({ ok: false, error: expect.stringMatching(/session|token|active/i) });

    // Unregistered probe spent 1 of 10 outside tokens, so 9 more succeed and the 10th is throttled.
    const results: unknown[] = [];
    for (let i = 0; i < 12; i += 1) {
      results.push(await answerTalk(ctx, { op: "who", pty: null }, new AbortController().signal));
    }
    expect(results.slice(0, 9).every((r) => (r as { ok: boolean }).ok)).toBe(true);
    expect(results[9]).toMatchObject({ ok: false, error: expect.stringMatching(/Too many/i) });
    expect(await answerTalk(ctx, { ...req, ptyToken: "é".repeat(req.ptyToken.length) }, gone)).toMatchObject({ ok: false });
    expect(await answerTalk(ctx, { op: "who", pty: "pty-authed", ptyToken: "good-token" }, new AbortController().signal)).toMatchObject({ ok: true });

    // A CLI can ask Viby while VibeForge is locked: the question waits for the person. Only the setting that pauses such things then keeps it out.
    expect(receive).not.toHaveBeenCalled();
    let paused = false;
    const security = { controlSocketPolicy: () => "full" as const, isRemotePaused: () => paused, audit: vi.fn() };
    expect(await answerTalk(ctx, req, gone, undefined, security)).toMatchObject({ ok: true, id: "m4f2a91" });
    paused = true;
    expect(await answerTalk(ctx, req, gone, undefined, security)).toEqual({ ok: false, error: SECURITY_ERRORS.remotePaused });
    expect(receive).toHaveBeenCalledOnce();
  });
});
