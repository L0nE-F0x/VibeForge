import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseTalkRequest, type TalkAnswers } from "../../src/core/control.js";
import { messageId } from "../../src/shared/messages.js";

// scripts/vibeforge hands `vibeforge tell|who|inbox|task|apply …` to scripts/talk.mjs. A command it
// doesn't list falls through to starting Electron, which meets the open window's single-instance
// lock and quits with 0, so the command silently does nothing. Every command talk.mjs takes is run
// through the launcher here, against a stand-in control socket, and so are `vibeforge tell`'s flags,
// what it prints for each answer, `vibeforge inbox`, and the line about messages that wait.

const repo = path.resolve(import.meta.dirname, "..", "..");
const talkSource = fs.readFileSync(path.join(repo, "scripts", "talk.mjs"), "utf8");

/** The commands talk.mjs compares its first argument against, plus those its usage names. */
function talkCommands(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/command\s*[!=]==?\s*"([^"]+)"/g)) found.add(match[1]);
  for (const match of source.matchAll(/case\s+"([^"]+)"\s*:/g)) found.add(match[1]);
  for (const match of source.matchAll(/^\s+vibeforge ([a-z][a-z-]*)\b/gm)) found.add(match[1]);
  return [...found].sort();
}

/** Plausible arguments for each command; a new command gets a name and a message. */
const ARGS: Record<string, string[]> = {
  who: [],
  tell: ["codex", "hello"],
  inbox: [],
  task: ["builder", "write the tests"],
  apply: ["task-1"],
  remember: ["Tests use vitest."],
  viby: ["status", "Tests passed."],
  show: ["out/render.png"],
  view: ["out/render.png"],
};
const HELP = new Set(["help", "--help", "-h"]);

const SENT = { ok: true, to: "codex", id: "m4f2a91", delivered: "sent" } as const;
/** What a test has the stand-in window answer instead of the usual, by request. */
let answers: { [Op in keyof TalkAnswers]?: TalkAnswers[Op] } = {};
/** How many messages it says wait for the one who asks. */
let unread: number | undefined;

afterEach(() => {
  answers = {};
  unread = undefined;
});

/** Answers the launcher's talk.mjs would accept, by request. */
function answerFor(op: string): object {
  const set = answers[op as keyof TalkAnswers];
  if (set) return set;
  if (op === "viby") return { ok: true, by: "viby", reply: "Check the filters." };
  if (op === "who") return { clis: [], waits: [], agents: [], you: null };
  if (op === "tell") return SENT;
  if (op === "inbox") return { ok: true, text: "No new messages." };
  if (op === "task") return { ok: true, started: false, title: "t", taskId: "task-1" };
  if (op === "apply") return { ok: true, files: [], note: "Applied.", conflicts: [] };
  if (op === "remember") return { ok: true, agent: "Builder", note: "Tests use vitest.", flagged: false, waiting: 1 };
  if (op === "show") return { ok: true, shown: "/tmp/out/render.png", name: "render.png", kind: "image", count: 1, mode: "docked", workspace: "app", paths: ["/tmp/out/render.png"] };
  return { ok: true };
}

let dir = "";
let socket = "";
let server: net.Server;
const requests: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-launcher-"));
  // A copy of the launcher with no Electron next to it: a command that falls through can only fail.
  fs.mkdirSync(path.join(dir, "app", "scripts"), { recursive: true });
  for (const file of ["vibeforge", "talk.mjs"]) fs.copyFileSync(path.join(repo, "scripts", file), path.join(dir, "app", "scripts", file));
  fs.chmodSync(path.join(dir, "app", "scripts", "vibeforge"), 0o755);
  // The launcher's error path sends a desktop notification; this one goes nowhere.
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "notify-send"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  socket = path.join(dir, "c.sock");
  server = net.createServer((client) => {
    let text = "";
    client.setEncoding("utf8");
    client.on("data", (chunk) => {
      text += chunk;
      if (!text.includes("\n")) return;
      const request = JSON.parse(text.split("\n")[0]) as Record<string, unknown>;
      requests.push(request);
      client.end(`${JSON.stringify({ ...answerFor(String(request.op)), unread })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

function launch(args: string[], app = "app", PATH = `${path.join(dir, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, stdin = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", [path.join(dir, app, "scripts", "vibeforge"), ...args], {
      env: {
        PATH,
        HOME: path.join(dir, "home"),
        VIBEFORGE_SOCKET: socket,
        ...(args[0] === "viby" ? { VIBEFORGE_PTY: "crew", VIBEFORGE_PTY_TOKEN: "fixture" } : {}),
        // Even a fall-through never builds or opens a window.
        VIBEFORGE_SKIP_BUILD: "1",
        VIBEFORGE_LAUNCH: "check",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Most commands end without reading it.
    child.stdin.on("error", () => undefined).end(stdin);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("the vibeforge launcher", () => {
  const commands = talkCommands(talkSource);

  it("finds talk.mjs's commands", () => {
    expect(commands).toEqual(expect.arrayContaining(["apply", "help", "inbox", "remember", "task", "tell", "who"]));
  });

  it.each(commands)("hands `vibeforge %s` to talk.mjs", async (command) => {
    requests.length = 0;
    const result = await launch([command, ...(ARGS[command] ?? (HELP.has(command) ? [] : ["someone", "hello"]))]);
    // The launcher's own errors start "VibeForge:"; talk.mjs's start "vibeforge:".
    expect(result.stderr).not.toMatch(/^VibeForge:/m);
    if (HELP.has(command)) {
      expect(result.stdout).toContain("Talk to the other coding CLIs open in VibeForge.");
      expect(result.code).toBe(0);
    } else {
      const expectedOp = command === "view" ? "show" : command;
      expect(requests.map((request) => request.op)).toContain(expectedOp);
    }
  });

  it("waits for a Viby reply on the authenticated connection and rejects invalid timeouts", async () => {
    requests.length = 0;
    const result = await launch(["viby", "ask", "--timeout", "1.5", "What next?"]);
    expect(result.stdout).toContain("Advice from Viby (no approval granted)\nCheck the filters.");
    expect(requests).toEqual([{ op: "viby", pty: "crew", ptyToken: "fixture", kind: "ask", text: "What next?", timeoutMs: 90000 }]);
    expect((await launch(["viby", "ask", "--timeout", "10", "What next?"])).code).toBe(2);
    expect(requests).toHaveLength(1);
  });

  it("says that a question to Viby stays open once its wait is over, and isn't a failure to ask again", async () => {
    answers = { viby: { ok: true, id: "m4f2a91", timedOut: true, note: "Your question stays open, and the answer comes to you as a message." } };
    const result = await launch(["viby", "ask", "What next?"]);
    expect(result).toMatchObject({ code: 3, stdout: "Viby has your question (m4f2a91). Your question stays open, and the answer comes to you as a message.\n", stderr: "" });
    answers = { viby: { ok: true, id: "m4f2a91", by: "person", reply: "The empty list." } };
    await expect(launch(["viby", "ask", "What next?"])).resolves.toMatchObject({ code: 0, stdout: "Reply from the person in Viby\nThe empty list.\n" });
    answers = { viby: { ok: true } };
    await expect(launch(["viby", "status", "Tests passed."])).resolves.toMatchObject({ code: 0, stdout: "Status posted to Viby.\n" });
  });

  it("takes --wait, --title and --timeout after the message too: flags go anywhere", async () => {
    requests.length = 0;
    await launch(["tell", "codex", "Is this regex safe?", "--wait"]);
    await launch(["task", "Helper", "fix the tests", "--title", "Tests", "--timeout", "2"]);
    expect(requests[0]).toMatchObject({ op: "tell", to: "codex", text: "Is this regex safe?", wait: true });
    expect(requests[1]).toMatchObject({ op: "task", agent: "Helper", text: "fix the tests", title: "Tests", timeoutMs: 120_000 });
  });

  it("still falls through to the window for anything else", async () => {
    const result = await launch(["--hidden"]);
    expect(result.stderr).toContain("VibeForge: Electron is missing");
    expect(result.stderr).toContain("npm install");
    expect(result.code).toBe(1);
  });

  it("talks through Electron's own Node when the system has none", async () => {
    const copy = path.join(dir, "no node");
    fs.mkdirSync(path.join(copy, "scripts"), { recursive: true });
    for (const file of ["vibeforge", "talk.mjs"]) fs.copyFileSync(path.join(dir, "app", "scripts", file), path.join(copy, "scripts", file));
    // A stand-in Electron that is only Node when started as Node.
    const electron = path.join(copy, "node_modules", "electron", "dist", "electron");
    fs.mkdirSync(path.dirname(electron), { recursive: true });
    fs.writeFileSync(electron, `#!/bin/sh\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 9\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    // A PATH with what the launcher uses, and no node.
    const tools = path.join(dir, "no-node-bin");
    fs.mkdirSync(tools, { recursive: true });
    for (const tool of ["env", "basename", "dirname", "readlink", "sha1sum", "cut", "id", "stat", "mkdir", "chmod", "notify-send"]) {
      const found = [path.join(dir, "bin"), "/usr/bin", "/bin"].map((folder) => path.join(folder, tool)).find((file) => fs.existsSync(file));
      if (found && !fs.existsSync(path.join(tools, tool))) fs.symlinkSync(found, path.join(tools, tool));
    }
    requests.length = 0;
    const result = await launch(["who"], "no node", tools);
    expect(result.stderr).toBe("");
    expect(requests.map((request) => request.op)).toEqual(["who"]);
    expect(result.code).toBe(0);
  });

  it("tells an installer copy, which has no source to build, to install again", async () => {
    const copy = path.join(dir, "installed copy");
    fs.mkdirSync(path.join(copy, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(dir, "app", "scripts", "vibeforge"), path.join(copy, "scripts", "vibeforge"));
    fs.writeFileSync(path.join(copy, ".vibeforge-installer"), "");
    const result = await launch(["--hidden"], "installed copy");
    expect(result.stderr).toContain("VibeForge: Electron is missing. Install VibeForge again: curl -fsSL https://vibe-forge.net/install | VIBEFORGE_HOME=");
    expect(result.stderr).toContain("installed\\ copy bash");
    expect(result.stderr).not.toContain("npm install");
    expect(result.code).toBe(1);
  });

  /** An installer copy in `<root>/versions/1.0.0`, with `electron` as given; runs it as the app launcher would (no terminal). */
  function versionedCopy(name: string, electron: string) {
    const root = path.join(dir, name);
    const copy = path.join(root, "versions", "1.0.0");
    for (const sub of ["scripts", "dist", "dist-electron", "node_modules/electron/dist"]) fs.mkdirSync(path.join(copy, sub), { recursive: true });
    fs.copyFileSync(path.join(dir, "app", "scripts", "vibeforge"), path.join(copy, "scripts", "vibeforge"));
    fs.writeFileSync(path.join(copy, "scripts", "install.sh"), 'echo "installer $* HOME=$VIBEFORGE_HOME"\n');
    fs.writeFileSync(path.join(copy, "dist", "index.html"), "");
    fs.writeFileSync(path.join(copy, "dist-electron", "main.js"), "");
    fs.writeFileSync(path.join(copy, "node_modules", "electron", "dist", "electron"), electron, { mode: 0o755 });
    for (const marked of [root, copy]) fs.writeFileSync(path.join(marked, ".vibeforge-installer"), "");
    fs.symlinkSync("versions/1.0.0", path.join(root, "current"));
    return root;
  }

  function start(launcher: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn("bash", [launcher, ...args], {
        env: { PATH: `${path.join(dir, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(dir, "home"), XDG_CACHE_HOME: path.join(dir, "cache"), XDG_RUNTIME_DIR: dir, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  it("hands --rollback, --uninstall and --purge-app to the copy's installer, for the install folder, once told --yes", async () => {
    const root = versionedCopy("versioned", "#!/bin/sh\nexit 0\n");
    for (const flag of ["--rollback", "--uninstall", "--purge-app"]) {
      const result = await start(path.join(root, "current", "scripts", "vibeforge"), [flag, "--yes"]);
      expect(result.code, result.stderr).toBe(0);
      // The installer gets the option alone, as before.
      expect(result.stdout.trim()).toBe(`installer ${flag} HOME=${root}`);
    }
  });

  it("won't uninstall, purge or go back with nobody to ask, or on the word of something in a VibeForge terminal", async () => {
    const root = versionedCopy("guarded", "#!/bin/sh\nexit 0\n");
    const launcher = path.join(root, "current", "scripts", "vibeforge");
    for (const flag of ["--rollback", "--uninstall", "--purge-app"]) {
      // No terminal on stdin (a script, a launcher entry, a coding CLI's tool call).
      const unattended = await start(launcher, [flag]);
      expect(unattended.code).toBe(2);
      expect(unattended.stdout).toBe("");
      expect(unattended.stderr).toContain(`vibeforge: ${flag} was not run.`);
      expect(unattended.stderr).toContain(`vibeforge ${flag} --yes`);
      // Inside one of VibeForge's own terminals, where a CLI types as easily as a person.
      const inPane = await onTerminal(launcher, [flag], "y\n", { VIBEFORGE_PTY_TOKEN: "t0ken" });
      expect(inPane.output).toContain(`vibeforge: ${flag} was not run.`);
      expect(inPane.output).not.toContain("installer ");
    }
  });

  it("asks once at a terminal, and runs the installer only on a yes", async () => {
    const root = versionedCopy("asked", "#!/bin/sh\nexit 0\n");
    const launcher = path.join(root, "current", "scripts", "vibeforge");
    const yes = await onTerminal(launcher, ["--uninstall"], "y\n");
    expect(yes.output).toContain("Go ahead? [y/N]");
    expect(yes.output).toContain(`installer --uninstall HOME=${root}`);
    for (const answer of ["n\n", "\n", "maybe\n"]) {
      const no = await onTerminal(launcher, ["--purge-app"], answer);
      expect(no.output).toContain("Go ahead? [y/N]");
      expect(no.output).toContain("vibeforge: nothing was changed.");
      expect(no.output).not.toContain("installer ");
    }
  });

  /** Runs the launcher with a terminal on stdin (util-linux's `script`), typing `input` into it. */
  function onTerminal(launcher: string, args: string[], input: string, env: Record<string, string> = {}): Promise<{ output: string }> {
    return new Promise((resolve) => {
      const command = ["bash", launcher, ...args].map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
      const child = spawn("script", ["-qec", command, "/dev/null"], {
        env: { PATH: `${path.join(dir, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(dir, "home"), XDG_CACHE_HOME: path.join(dir, "cache"), XDG_RUNTIME_DIR: dir, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", () => resolve({ output }));
      // A launcher that refused and left is no longer reading: typing into it then is not this test's failure.
      child.stdin.on("error", () => undefined);
      // Typed once the question is there (or at once, when there is none to wait for).
      const type = setInterval(() => {
        if (!output.includes("[y/N]") && !output.includes("was not run")) return;
        clearInterval(type);
        child.stdin.end(input);
      }, 20);
      child.on("close", () => clearInterval(type));
    });
  }

  it("starts the copy's own folder with its real path, and says why when Electron stops as it starts", async () => {
    const said = path.join(dir, "notified");
    fs.writeFileSync(path.join(dir, "bin", "notify-send"), `#!/bin/sh\nprintf '%s\\n' "$*" >>"${said}"\nexit 0\n`, { mode: 0o755 });
    const notified = async () => {
      for (let tries = 0; tries < 100 && !fs.existsSync(said); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
      return fs.existsSync(said) ? fs.readFileSync(said, "utf8") : "";
    };
    try {
      const broken = versionedCopy("broken", '#!/bin/sh\necho "started with $1"\necho "error while loading shared libraries: libgtk-3.so.0" >&2\nexit 127\n');
      // Electron replaces the launcher, so its exit code is the launcher's.
      const result = await start(path.join(broken, "current", "scripts", "vibeforge"), [], { VIBEFORGE_LAUNCH_WAIT: "20" });
      expect(result.code).toBe(127);
      const message = await notified();
      expect(message).toContain("VibeForge can't start");
      expect(message).toContain("It stopped as it started");
      expect(message).toContain("libgtk-3.so.0");
      const log = fs.readFileSync(path.join(dir, "cache", "vibeforge", "launch.log"), "utf8");
      // The version's real folder, not the link that leads to it.
      expect(log).toContain(`started with ${path.join(broken, "versions", "1.0.0")}`);
      expect(log).toContain("VibeForge: It stopped as it started");
      // One that keeps running is left to it.
      fs.rmSync(said, { force: true });
      const fine = versionedCopy("fine", "#!/bin/sh\nsleep 2\n");
      const ok = await start(path.join(fine, "current", "scripts", "vibeforge"), [], { VIBEFORGE_LAUNCH_WAIT: "5" });
      expect(ok.code).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fs.existsSync(said)).toBe(false);
    } finally {
      fs.writeFileSync(path.join(dir, "bin", "notify-send"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
  });
});

describe("vibeforge tell", () => {
  /** Runs it against a window that answers `answer`. `request` is what reached the window, undefined when nothing did. */
  async function tell(args: string[], answer: TalkAnswers["tell"] = SENT) {
    requests.length = 0;
    answers = { tell: answer };
    const result = await launch(["tell", ...args]);
    return { ...result, request: requests[0] };
  }

  /** Every order of these parts of a command line. */
  const orders = (parts: string[][]): string[][] =>
    parts.length < 2 ? [parts.flat()] : parts.flatMap((part, i) => orders(parts.toSpliced(i, 1)).map((rest) => [...part, ...rest]));

  it("passes on what a message is for and which one it answers, wherever the flags are", async () => {
    const re = "m4f2a91";
    const cases: Array<[string[], object]> = [
      [["codex", "Which port?"], {}],
      [["codex", "--ask", "Which port?"], { kind: "question" }],
      [["codex", "Which port?", "--re", re], { re }],
      [["codex", `--re=${re}`, "Which port?"], { re }],
      [["--wait", "--re", re, "codex", "--ask", "Which port?", "--timeout", "2"], { kind: "question", re, wait: true, timeoutMs: 120_000 }],
      [["codex", "--timeout=2", "Which port?", "--update", `--re=${re}`, "--wait"], { kind: "update", re, wait: true, timeoutMs: 120_000 }],
    ];
    for (const [flag, kind] of [["--ask", "question"], ["--blocker", "blocker"], ["--update", "update"]]) {
      for (const args of orders([["codex"], ["Which port?"], [flag], ["--re", re]])) {
        // The name always comes before the message.
        if (args.indexOf("codex") < args.indexOf("Which port?")) cases.push([args, { kind, re }]);
      }
    }
    expect(cases).toHaveLength(6 + 3 * 12);
    for (const [args, asked] of cases) {
      const { code, request } = await tell(args);
      expect(code, args.join(" ")).toBe(0);
      expect(request, args.join(" ")).toEqual({ op: "tell", pty: null, to: "codex", text: "Which port?", wait: false, ...asked });
      // And the window reads the same.
      expect(parseTalkRequest(JSON.stringify(request)), args.join(" ")).toEqual(request);
    }
  });

  it("goes instead of an earlier message: the one whose id comes with --replace, or else the last one that waits", async () => {
    const cases: Array<[string[], object]> = [
      [["codex", "--replace", "m4f2a91", "Which port?"], { replace: "m4f2a91" }],
      [["codex", "--replace=m4f2a91", "Which port?"], { replace: "m4f2a91" }],
      [["codex", "Which port?", "--replace", "#M4F2A91"], { replace: "#M4F2A91" }],
      [["codex", "--replace", "Which port?"], { replace: "" }],
      [["codex", "--replace", "Which", "port?"], { replace: "" }],
      [["codex", "Which port?", "--replace"], { replace: "" }],
      [["--replace", "codex", "--ask", "Which port?"], { replace: "", kind: "question" }],
      [["codex", "--replace", "--re", "m0c11d2", "Which port?"], { replace: "", re: "m0c11d2" }],
    ];
    for (const [args, asked] of cases) {
      const { code, request } = await tell(args);
      expect(code, args.join(" ")).toBe(0);
      expect(request, args.join(" ")).toEqual({ op: "tell", pty: null, to: "codex", text: "Which port?", wait: false, ...asked });
      expect(parseTalkRequest(JSON.stringify(request)), args.join(" ")).toMatchObject({ text: "Which port?", replace: messageId(String(request.replace)) ?? "" });
    }
  });

  it("says what a report to Viby went in place of, though a report has no id itself", async () => {
    const report = { ok: true, to: "viby", id: "", delivered: "sent", instead: "m4f2a91" } as const;
    expect(await tell(["viby", "--replace", "The page uses 3000 now."], report)).toMatchObject({ code: 0, stdout: "Sent to viby, in place of m4f2a91.\n", stderr: "" });
  });

  it("refuses two kinds, a --re without the id of a message and a --replace with something else, and sends nothing", async () => {
    const cases: Array<[string[], string]> = [
      [["codex", "--ask", "--blocker", "Which port?"], "only one of --ask, --blocker and --update"],
      [["--update", "codex", "Which port?", "--ask"], "only one of --ask, --blocker and --update"],
      [["codex", "Yes", "--re"], "--re takes the id of a message"],
      [["codex", "--re", "Yes"], "--re takes the id of a message"],
      [["codex", "--re=", "Yes"], "--re takes the id of a message"],
      [["codex", "--re", "--wait", "Yes"], "--re takes the id of a message"],
      [["codex", "--re", "m4f2a91,Yes", "Yes to both"], "--re takes the id of a message"],
      [["codex", "--replace=yes", "Yes"], "--replace takes the id of one message"],
      [["codex", "--replace=", "Yes"], "--replace takes the id of one message"],
      [["codex", "--replace", "m4f2a91", "--replace", "Yes"], "--replace takes the id of one message"],
      [["codex", "--replace=m4f2a91,m0c11d2", "Yes"], "--replace takes the id of one message"],
      // Meant as an id, so it isn't sent as the message.
      ...["m4f2a9", "(m4f2a91)", "m4f2a91,", "m4f2a91, m0c11d2", "m4f2a91 m0c11d2", '"m4f2a91"', "", "  "].map((typed): [string[], string] => [["codex", "--replace", typed, "Yes"], "--replace takes the id of one message"]),
    ];
    for (const [args, why] of cases) {
      const { code, stdout, stderr, request } = await tell(args);
      expect(code, args.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr, args.join(" ")).toMatch(/^vibeforge: /);
      expect(stderr, args.join(" ")).toContain(why);
      expect(stderr).toContain("vibeforge tell <name> [--ask | --blocker | --update] [--re <id>]");
      expect(request, args.join(" ")).toBeUndefined();
    }
    // At once, too: with "Yes" taken for the id there is no message left, and one would be waited for on standard input.
    const child = spawn(process.execPath, [path.join(repo, "scripts", "talk.mjs"), "tell", "codex", "--re", "Yes"], { env: { VIBEFORGE_SOCKET: socket }, stdio: ["pipe", "ignore", "ignore"] });
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(2);
  });

  it("takes the same ids as the window does, and passes them on as typed", async () => {
    for (const typed of ["m4f2a91", "M4F2A91", "#m4f2a91", " m4f2a91 ", "4f2a91", "m4f2a9", "m4f2a911", "m4f2ag1", "##m4f2a91", "m4f2a91 m0c11d2"]) {
      const { code, request } = await tell(["codex", "--re", typed, "Yes"]);
      const id = messageId(typed);
      expect(code, typed).toBe(id ? 0 : 2);
      expect(request?.re, typed).toBe(id ? typed : undefined);
      if (id) expect(parseTalkRequest(JSON.stringify(request)), typed).toMatchObject({ re: id });
    }
  });

  it("takes several ids for one answer, written together or one by one", async () => {
    for (const args of [["--re", "m4f2a91,M0C11D2"], ["--re=m4f2a91, #m0c11d2"], ["--re", "m4f2a91", "--re", "m0c11d2"], ["--re", "m4f2a91,m0c11d2,m4f2a91"]]) {
      const { code, request } = await tell(["codex", ...args, "Yes to both"]);
      expect(code, args.join(" ")).toBe(0);
      expect(parseTalkRequest(JSON.stringify(request)), args.join(" ")).toMatchObject({ re: "m4f2a91,m0c11d2", text: "Yes to both" });
    }
  });

  it("says nothing of an id to a window that gives none, as one that still runs an older version", async () => {
    const old = { ok: true, to: "codex", delivered: "sent" } as TalkAnswers["tell"];
    expect((await tell(["codex", "Hello"], old)).stdout).toBe("Sent to codex.\n");
    const over = await tell(["codex", "--wait", "Hello"], { ...old, timedOut: true, reply: null } as TalkAnswers["tell"]);
    expect(over.stdout + over.stderr).not.toContain("undefined");
    // Nor does that one know --replace, so the earlier message isn't gone.
    expect(await tell(["codex", "--replace", "Hello"], old)).toMatchObject({ code: 0, stdout: "Sent to codex.\n", stderr: expect.stringMatching(/^vibeforge: the VibeForge that runs is older than this command .* your earlier message goes in too\./) });
  });

  it("refuses its flags with every other command", async () => {
    requests.length = 0;
    for (const command of ["who", "inbox", "task", "apply", "remember", "viby"]) {
      for (const args of [["--ask", ...ARGS[command]], [...ARGS[command], "--blocker"], [...ARGS[command], "--update"], [...ARGS[command], "--re", "m4f2a91"], [...ARGS[command], "--replace"]]) {
        const { code, stderr } = await launch([command, ...args]);
        expect(code, [command, ...args].join(" ")).toBe(2);
        expect(stderr, [command, ...args].join(" ")).toMatch(/^vibeforge: --(ask|blocker|update|re|replace) goes with tell only\./);
      }
    }
    expect(requests).toEqual([]);
  });

  it("leaves them as text after --, and inside a quoted message", async () => {
    expect((await tell(["codex", "--", "--ask", "or", "--re", "m4f2a91", "--wait"])).request).toEqual({ op: "tell", pty: null, to: "codex", text: "--ask or --re m4f2a91 --wait", wait: false });
    expect((await tell(["codex", "--ask", "--", "--update"])).request).toMatchObject({ kind: "question", text: "--update" });
    expect((await tell(["codex", "--", "--replace", "m4f2a91"])).request).toEqual({ op: "tell", pty: null, to: "codex", text: "--replace m4f2a91", wait: false });
    const quoted = (await tell(["codex", "--ask is for questions, --update for news"])).request;
    expect(quoted).toMatchObject({ text: "--ask is for questions, --update for news" });
    expect(quoted).not.toHaveProperty("kind");
    await launch(["remember", "--", "--update", "rewrites", "the", "snapshots"]);
    await launch(["task", "builder", "Add --ask to the help"]);
    expect(requests.slice(1)).toMatchObject([
      { op: "remember", text: "--update rewrites the snapshots" },
      { op: "task", text: "Add --ask to the help" },
    ]);
  });

  it("says where the message is, with its id, and exits 0 unless it was refused or its answer is still to come", async () => {
    const cases: Array<[Partial<Extract<TalkAnswers["tell"], { ok: true }>>, string, number]> = [
      [{}, "Sent to codex (m4f2a91).", 0],
      [{ delivered: "queued" }, "Waiting for codex (m4f2a91).", 0],
      [{ delivered: "queued", instead: "m0c11d2", note: "Codex is compacting." }, "Waiting for codex (m4f2a91), in place of m0c11d2. Codex is compacting.", 0],
      [{ delivered: "queued", note: "Codex is compacting." }, "Waiting for codex (m4f2a91). Codex is compacting.", 0],
      [{ delivered: "draft", note: "An approval prompt is open." }, "Left in codex's prompt for a person to send (m4f2a91). An approval prompt is open.", 0],
      [{ delivered: "unconfirmed" }, "Typed into codex (m4f2a91), but nothing shows that it arrived. Don't send it again.", 0],
      [{ reply: null, timedOut: true, note: "Its answer comes as a message." }, "Sent to codex (m4f2a91). Its answer comes as a message.", 3],
      [{ delivered: "queued", reply: null, timedOut: true }, "Waiting for codex (m4f2a91).", 3],
      [{ reply: "Port 8080." }, "Port 8080.", 0],
      [{ reply: "Yes, push it.", by: "person" }, "Reply from the person in Viby\nYes, push it.", 0],
      [{ reply: "Port 8080.", by: "viby" }, "Advice from Viby (no approval granted)\nPort 8080.", 0],
      [{ reply: "Port 8080.", fromScreen: true }, "Port 8080.\n\n(Read from codex's screen.)", 0],
      [{ reply: "All tests pass.", endOfTurn: true }, "All tests pass.\n\n(The last message of the turn that read your question.)", 0],
      [{ reply: "Done.", fromScreen: true, endOfTurn: true }, "Done.\n\n(Read from codex's screen.)\n\n(The last message of the turn that read your question.)", 0],
    ];
    for (const [answer, said, wanted] of cases) {
      const { code, stdout, stderr } = await tell(["codex", "Which port?", "--wait"], { ...SENT, ...answer });
      expect(stdout).toBe(`${said}\n`);
      expect(stderr).toBe("");
      expect(code, said).toBe(wanted);
    }
    expect(await tell(["claude", "Which port?"], { ok: false, error: "That's you." })).toMatchObject({ code: 1, stdout: "", stderr: "vibeforge: That's you.\n" });
  });
});

describe("vibeforge inbox", () => {
  const id = "m4f2a91";

  /** Runs it. `request` is what reached the window, undefined when nothing did. */
  async function inbox(args: string[], stdin?: string) {
    requests.length = 0;
    const result = await launch(["inbox", ...args], undefined, undefined, stdin);
    return { ...result, request: requests[0] };
  }

  it("reads what waits, lists what was sent, changes one and takes one back, and prints what the window says", async () => {
    answers = { inbox: { ok: true, text: `${id} is taken back.\nCodex hasn't seen it.` } };
    const cases: Array<[string[], object, string?]> = [
      [[], { action: "read" }],
      [["sent"], { action: "sent" }],
      [["withdraw", id], { action: "withdraw", id }],
      [["edit", id, "The tests pass."], { action: "edit", id, text: "The tests pass." }],
      [["edit", id, "The", "tests", "pass."], { action: "edit", id, text: "The tests pass." }],
      [["edit", id, "-"], { action: "edit", id, text: "The tests\npass." }, "The tests\npass."],
      [["edit", id], { action: "edit", id, text: "The tests\npass." }, "The tests\npass."],
      // It has no options of its own, so a new text may start with one.
      [["edit", id, "--no-start", "is", "gone."], { action: "edit", id, text: "--no-start is gone." }],
      [["edit", id, "--", "--replace", "is", "new."], { action: "edit", id, text: "--replace is new." }],
    ];
    for (const [args, asked, stdin] of cases) {
      const { request, ...printed } = await inbox(args, stdin);
      expect(printed, args.join(" ")).toEqual({ code: 0, stdout: `${id} is taken back.\nCodex hasn't seen it.\n`, stderr: "" });
      expect(request, args.join(" ")).toEqual({ op: "inbox", pty: null, ...asked });
      // And the window reads the same.
      expect(parseTalkRequest(JSON.stringify(request)), args.join(" ")).toEqual(request);
    }
    answers = { inbox: { ok: false, error: "You haven't sent a message m0c11d2." } };
    expect(await inbox(["withdraw", "m0c11d2"])).toMatchObject({ code: 1, stdout: "", stderr: "vibeforge: You haven't sent a message m0c11d2.\n" });
  });

  it("refuses anything else after it, a wrong id and an empty text, and sends nothing", async () => {
    const cases: Array<[string[], string]> = [
      [["read"], "inbox takes sent, edit"],
      [["codex", "hello"], "inbox takes sent, edit"],
      [["sent", id], "inbox takes sent, edit"],
      [["withdraw", id, "please"], "inbox takes sent, edit"],
      [["--wait"], "inbox takes sent, edit"],
      [["sent", "--wait"], "inbox takes sent, edit"],
      [["withdraw"], "inbox withdraw takes the id of one message you sent"],
      [["withdraw", "4f2a91"], "inbox withdraw takes the id of one message you sent"],
      [["edit"], "inbox edit takes the id of one message you sent"],
      [["edit", "The tests pass."], "inbox edit takes the id of one message you sent"],
      [["edit", id], "inbox edit needs the new text"],
      [["edit", id, " "], "inbox edit needs the new text"],
    ];
    for (const [args, why] of cases) {
      const { code, stdout, stderr, request } = await inbox(args);
      expect(code, args.join(" ")).toBe(2);
      expect(stdout).toBe("");
      expect(stderr, args.join(" ")).toMatch(/^vibeforge: /);
      expect(stderr, args.join(" ")).toContain(why);
      expect(stderr).toContain("vibeforge inbox withdraw <id>");
      expect(request, args.join(" ")).toBeUndefined();
    }
    // At once, too: with the id left out, the new text isn't waited for on standard input.
    const child = spawn(process.execPath, [path.join(repo, "scripts", "talk.mjs"), "inbox", "edit", "The tests pass."], { env: { VIBEFORGE_SOCKET: socket }, stdio: ["pipe", "ignore", "ignore"] });
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(2);
  });
});

describe("what a command prints", () => {
  const commands = talkCommands(talkSource).filter((command) => !HELP.has(command));

  it.each(commands)("ends with the messages that wait, on standard error, done or refused: `vibeforge %s`", async (command) => {
    const args = [command, ...ARGS[command]];
    const alone = await launch(args);
    expect(alone).toMatchObject({ code: 0, stderr: "" });
    unread = 3;
    expect(await launch(args)).toEqual({ ...alone, stderr: "3 messages wait for you. Read them now with: vibeforge inbox\n" });
    unread = 1;
    const op = command === "view" ? "show" : command;
    answers = { [op]: { ok: false, error: "Not now." } };
    expect(await launch(args)).toEqual({ code: 1, stdout: "", stderr: "vibeforge: Not now.\n1 message waits for you. Read it now with: vibeforge inbox\n" });
  });

  it("is only the answer on standard output when messages wait after tell --wait, and the exit code says how it went", async () => {
    unread = 2;
    const stderr = "2 messages wait for you. Read them now with: vibeforge inbox\n";
    answers = { tell: { ...SENT, reply: "Port 8080." } };
    expect(await launch(["tell", "codex", "Which port?", "--wait"])).toEqual({ code: 0, stdout: "Port 8080.\n", stderr });
    answers = { tell: { ...SENT, reply: null, timedOut: true } };
    expect(await launch(["tell", "codex", "Which port?", "--wait"])).toEqual({ code: 3, stdout: "Sent to codex (m4f2a91).\n", stderr });
  });

  it("comes whole, however long it is, and a reader that has had enough is no error", async () => {
    const long = "x".repeat(1_000_000);
    answers = {
      inbox: { ok: true, text: long },
      tell: { ...SENT, reply: long },
      task: { ok: true, started: true, title: "t", taskId: "task-1", reply: long },
    };
    for (const args of [["inbox"], ["tell", "codex", "Which port?", "--wait"], ["task", "builder", "Write the tests", "--wait"]]) {
      const { code, stdout, stderr } = await launch(args);
      expect([code, stderr], args[0]).toEqual([0, ""]);
      expect(stdout.endsWith(`${long}\n`), args[0]).toBe(true);
    }
    const child = spawn(process.execPath, [path.join(repo, "scripts", "talk.mjs"), "inbox"], { env: { VIBEFORGE_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.once("data", () => child.stdout.destroy());
    let said = "";
    child.stderr.on("data", (chunk) => (said += chunk));
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(0);
    expect(said).toBe("");
  });
});
