import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDesk, bearerToken, defaultCompanion, deviceFor, deviceKeyHash, deviceName, isCodingSession, newCompanionToken, newDeviceKey, normalizeCompanion, normalizeNudges, shellForegroundEngine, tailText, tokenMatches, type DeskInput } from "../../src/core/companion.js";
import { WATCH_EXTRAS } from "../../src/shared/watch.js";
import { GLYPHS, MARK, PLAN_MARKS } from "../../src/shared/pixel.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import { phoneCoreText, phoneLanguage, phoneWords } from "../../src/core/companion-text.js";
import { TeamService, type DeskHost, type SpawnRequest } from "../../src/core/team-service.js";
import type { LiveSession } from "../../src/core/types.js";
import type { DoingView, WaitView } from "../../src/shared/waits.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-phone-"));
}

function live(patch: Partial<LiveSession> & Pick<LiveSession, "ptyId" | "title" | "cwd">): LiveSession {
  return {
    runId: null,
    kind: "run",
    pid: 1,
    startedAt: "2026-10-03T00:00:00.000Z",
    origin: "agent-chat",
    agentId: null,
    chatId: null,
    taskId: null,
    workspaceId: null,
    ...patch,
  };
}

function deskInput(patch: Partial<DeskInput> = {}): DeskInput {
  return {
    workspaces: [
      { id: "notes", name: "Notes", path: "/work/notes" },
      { id: "web", name: "Web", path: "/work/web" },
    ],
    agents: [
      { id: "atlas", name: "Atlas", engine: "claude", places: ["/work/notes"] },
      { id: "mina", name: "Mina", engine: "grok", places: ["/work/web", "/work/notes"] },
    ],
    engines: [
      { id: "claude", label: "Claude" },
      { id: "grok", label: "Grok" },
    ],
    live: [],
    recent: [],
    nudges: ["Keep going."],
    now: Date.parse("2026-10-03T12:00:00.000Z"),
    ...patch,
  };
}

describe("phone page settings", () => {
  it("fills in a missing block and keeps a real pairing code", () => {
    expect(normalizeCompanion(undefined)).toEqual(defaultCompanion());
    const token = newCompanionToken();
    const next = normalizeCompanion({ enabled: true, port: 80, token, nudges: ["  Keep going. ", "", "Keep going."] });
    expect(next.port).toBe(defaultCompanion().port);
    expect(next.token).toBe(token);
    expect(next.nudges).toEqual(["Keep going."]);
    expect(normalizeNudges([], [])).toEqual([]);
  });

  it("leaves Remote Screen off unless a settings file says on in so many words", () => {
    expect(defaultCompanion().screen).toBe(false);
    // A file from before the switch existed, with the phone page on: the screen still starts off.
    expect(normalizeCompanion({ enabled: true }).screen).toBe(false);
    expect(normalizeCompanion({ enabled: true, screen: "true" }).screen).toBe(false);
    expect(normalizeCompanion({ enabled: true, screen: 1 }).screen).toBe(false);
    expect(normalizeCompanion({ enabled: true, screen: true }).screen).toBe(true);
  });

  it("accepts only the pairing code", () => {
    const token = newCompanionToken();
    expect(tokenMatches(token, token)).toBe(true);
    expect(tokenMatches(token, `${token} `)).toBe(false);
    expect(tokenMatches("", token)).toBe(false);
    expect(tokenMatches(token, "vf_short")).toBe(false);
    expect(bearerToken("Bearer vf_abc")).toBe("vf_abc");
    expect(bearerToken("Basic vf_abc")).toBe("");
  });

  it("keeps the tail of a long screen", () => {
    expect(tailText("one\ntwo\nthree", 2, 100)).toBe("two\nthree");
    expect(tailText("abcdef", 5, 3)).toBe("def");
  });
});

describe("phone desk", () => {
  it("groups a live agent and a finished run under the workspace, and says who may start there", () => {
    const desk = buildDesk(
      deskInput({
        live: [
          live({ ptyId: "p1", title: "Claude · Notes", cwd: "/work/notes", agentId: "atlas", workspaceId: "notes", working: true, programEngineId: "claude" }),
          live({ ptyId: "sh", title: "bash", cwd: "/work/notes", kind: "shell", origin: null, workspaceId: "notes" }),
        ],
        recent: [
          {
            id: "r1",
            title: "Grok · Web",
            agentId: "mina",
            engine: "grok",
            cwd: "/work/web",
            workspaceId: "web",
            startedAt: "2026-10-03T10:00:00.000Z",
            endedAt: "2026-10-03T11:00:00.000Z",
            changes: "1 file changed",
            status: "exited",
          },
        ],
      }),
    );
    expect(desk.workspaces.map((workspace) => workspace.name)).toEqual(["Notes", "Web"]);
    expect(desk.workspaces[0].sessions.map((session) => [session.title, session.state, session.detail])).toEqual([["Atlas", "working", "Claude"]]);
    expect(desk.workspaces[1].sessions.map((session) => [session.title, session.state, session.changes])).toEqual([["Mina", "done", "1 file changed"]]);
    expect(desk.agents.find((agent) => agent.id === "atlas")?.workspaceIds).toEqual(["notes"]);
    expect(desk.agents.find((agent) => agent.id === "mina")?.workspaceIds).toEqual(["notes", "web"]);
  });

  it("offers each installed CLI, and never counts a bare shell as a session", () => {
    const desk = buildDesk(deskInput({ engines: [{ id: "claude", label: "Claude", available: true }, { id: "kimi", label: "Kimi", available: false }] }));
    expect(desk.engines).toEqual([{ id: "claude", label: "Claude" }]);
    expect(isCodingSession({ kind: "shell", programEngineId: null })).toBe(false);
    expect(isCodingSession({ kind: "shell", programEngineId: "claude" })).toBe(true);
    expect(isCodingSession({ kind: "run", programEngineId: null })).toBe(true);
  });

  it("counts a CLI that waits for another one as working, and never sends what it asked", () => {
    const wait: WaitView = { id: "m1", name: "Codex", at: "p2", since: 5000, began: "Which port does the server use?" };
    const session = (ptyId: string, doing: Partial<DoingView>) => live({ ptyId, title: ptyId, cwd: "/work/notes", workspaceId: "notes", working: false, startedAt: `2026-10-03T0${9 - Number(ptyId[1])}:00:00.000Z`, doing: { doing: "waiting", since: 0, background: 0, waitsFor: [], waitedOnBy: [], ring: [], ...doing } });
    const desk = buildDesk(
      deskInput({
        live: [
          session("p1", { waitsFor: [wait] }),
          session("p2", { waitsFor: [wait], ring: ["Codex", "Beta"] }),
          session("p3", { doing: "background", background: 2, waitedOnBy: [wait] }),
          session("p4", { doing: "stuck", since: 7000 }),
          session("p5", { doing: "finished" }),
        ],
      }),
    );
    // Those that get on by themselves come first, as ever.
    expect(desk.workspaces[0].sessions.map(({ title, state, doing }) => [title, state, doing])).toEqual([
      ["p1", "working", { kind: "waitsFor", name: "Codex", since: 5000 }],
      ["p4", "working", { kind: "stuck", since: 7000 }],
      ["p2", "waiting", { kind: "ring", name: "Codex", last: "Beta", since: 5000 }],
      ["p3", "waiting", { kind: "background", count: 2 }],
      ["p5", "waiting", undefined],
    ]);
    expect(JSON.stringify(desk)).not.toContain("Which port");
  });

  it("puts a session outside every workspace at the end", () => {
    const desk = buildDesk(deskInput({ live: [live({ ptyId: "p", title: "Claude", cwd: "/other", working: false })] }));
    expect(desk.workspaces.at(-1)?.name).toBe("Elsewhere");
    expect(desk.workspaces.at(-1)?.sessions[0].state).toBe("waiting");
  });
});

function actions(patch: Partial<CompanionActions> = {}): CompanionActions {
  return {
    desk: () => ({ nudges: ["Keep going."], agents: [], engines: [], workspaces: [] }),
    session: async () => ({ ptyId: "p", runId: "r", title: "Atlas", detail: "Claude", state: "waiting", changes: null, screen: "hello", canSend: true, stop: "end" }),
    send: async () => ({ working: false, ptyId: "p", runId: "r" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "p2", runId: "r2" }),
    plans: async () => null,
    orchestrator: {
      view: () => ({ engineId: "grok", engineReady: true, mode: "plan", thinking: false, earlier: 0, turns: [], planners: [], engines: [], workspaces: [], running: [], hear: false }),
      ask: () => undefined,
      stopThinking: () => undefined,
      clear: () => undefined,
      run: async () => undefined,
      cancel: () => undefined,
      editStep: () => undefined,
      removeStep: () => undefined,
      settings: () => undefined,
    },
    hear: async () => ({ text: "", empty: "short" }),
    ...patch,
  };
}

describe("phone page server", () => {
  it("serves the page and refuses the desk until the code matches", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.join(import.meta.dirname, "../../companion"),
      icon: null,
      actions: actions(),
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const page = await fetch(`${base}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("VibeForge");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect((await fetch(`${base}/app.js`)).status).toBe(200);
      expect((await fetch(`${base}/api/desk`)).status).toBe(401);
      expect((await fetch(`${base}/api/desk`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
      const bad = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "nope" }) });
      expect(bad.status).toBe(401);
      const good = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      expect(good.status).toBe(200);
      const working = await fetch(`${base}/api/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: "p", text: "keep going" }),
      });
      expect(working.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("says when a session is still working", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      actions: actions({ send: async ({ force }) => (force ? { working: false, ptyId: "p", runId: "r" } : { working: true }) }),
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const refused = await fetch(`${base}/api/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: "p", text: "go" }),
      });
      expect(refused.status).toBe(409);
      const forced = await fetch(`${base}/api/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: "p", text: "go", force: true }),
      });
      expect(forced.status).toBe(200);
      expect(await forced.json()).toEqual({ ptyId: "p", runId: "r" });
      const nobody = await fetch(`${base}/api/launch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: "w" }),
      });
      expect(nobody.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});

function service() {
  const configRoot = tempDir();
  const dataRoot = tempDir();
  const place = tempDir();
  fs.mkdirSync(configRoot, { recursive: true });
  fs.writeFileSync(
    path.join(configRoot, "engines.json"),
    JSON.stringify({
      engines: [
        { id: "argy", label: "Argy", bin: "argy", args: [], promptArgs: ["{prompt}"] },
        { id: "cony", label: "Cony", bin: "cony", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
      ],
    }),
  );
  const spawns: SpawnRequest[] = [];
  let n = 0;
  let svc: TeamService;
  const host: DeskHost = {
    async spawn(request) {
      n += 1;
      spawns.push(request);
      return { ptyId: `pty-${n}`, pid: 1000 + n };
    },
    async send() {
      return undefined;
    },
    async kill() {
      return undefined;
    },
    async record() {
      return undefined;
    },
    resolveBin: (bin) => (bin === "argy" || bin === "cony" ? `/usr/bin/${bin}` : null),
    notify: () => undefined,
    snapshotGit: async () => "not a git repo\n",
    gitHead: async () => null,
  };
  svc = new TeamService({ configRoot, dataRoot, appStartedAt: new Date(), now: () => new Date(), host });
  return { svc, spawns, place };
}

describe("launching an agent from the phone", () => {
  it("starts the agent in that workspace with its brief, and refuses a folder it is not allowed in", async () => {
    const ctx = service();
    const agent = ctx.svc.saveAgent({ name: "Notes", brief: "Keep notes.", engine: "argy", places: [ctx.place] });
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const started = await ctx.svc.launchAgent(workspace.id, agent.id, "Fix the door.");
    expect(started.ptyId).toBe("pty-1");
    const argv = ctx.spawns[0].argv.join(" ");
    expect(argv).toContain("Keep notes.");
    expect(argv).toContain("Fix the door.");
    expect(argv).toContain("Agent: Notes");
    const elsewhere = tempDir();
    const other = ctx.svc.addWorkspace(elsewhere).workspaces[1];
    await expect(ctx.svc.launchAgent(other.id, agent.id, "no")).rejects.toThrow(/not allowed/);
    await expect(ctx.svc.launchAgent(workspace.id, agent.id, "again")).rejects.toThrow(/already running/);
  });

  it("makes a pairing code when the page is turned on and keeps it when turned off", () => {
    const ctx = service();
    const on = ctx.svc.saveSettings({ companion: { ...ctx.svc.getSettings().companion, enabled: true, token: "" } });
    expect(on.companion.token).toMatch(/^vf_[0-9a-f]{32}$/);
    const off = ctx.svc.saveSettings({ companion: { enabled: false } });
    expect(off.companion.enabled).toBe(false);
    expect(off.companion.token).toBe(on.companion.token);
    expect(off.companion.nudges).toEqual(defaultCompanion().nudges);
    // The code is in settings.json, so only its owner may read it, even when ~/.config is a dotfiles repo.
    expect(fs.statSync(path.join(ctx.svc.store.configRoot, "settings.json")).mode & 0o777).toBe(0o600);
  });
});

describe("picking a finished run back up from the phone", () => {
  it("continues a task in the task's place, as its agent, with the next instruction", async () => {
    const ctx = service();
    const agent = ctx.svc.saveAgent({ name: "Notes", brief: "Keep notes.", engine: "argy", places: [ctx.place] });
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Door", body: "Fix the door.", agentId: agent.id, workspaceId: workspace.id });
    const first = await ctx.svc.executeTask(task.id, {}, true);
    if (!("runId" in first)) throw new Error("the task was queued");
    await ctx.svc.onPtyExit(first.ptyId, 0, null);
    await ctx.svc.continueRun(first.runId, {}, "Now oil the hinges.");
    const next = ctx.spawns.at(-1)!;
    expect(next.cwd).toBe(ctx.place);
    expect(next.argv.join(" ")).toContain("Keep notes.");
    expect(next.argv.join(" ")).toContain("Now oil the hinges.");
    expect(ctx.svc.store.getTask(task.id)?.runIds).toHaveLength(2);
  });

  it("does not drop a follow-up while a shell run is still closing", async () => {
    const ctx = service();
    let snap = "git status --short\n\n\ngit diff --stat\n";
    ctx.svc.options.host.snapshotGit = async () => snap;
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const { ptyId } = await ctx.svc.startShell({ workspaceId: workspace.id });
    ctx.svc.onPtyProgram(ptyId, ["/usr/bin/argy"], ctx.place);
    const runId = await waitFor(() => ctx.svc.listLive()[0]?.runId);
    await expect(ctx.svc.continueRun(runId, {}, "Too soon.")).rejects.toThrow("That session is still closing.");
    expect(ctx.spawns).toHaveLength(1);

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.svc.options.host.record = () => gate;
    snap = "git status --short\n M door.txt\n\ngit diff --stat\n door.txt | 1 +\n";
    ctx.svc.onPtyProgram(ptyId, null);
    const pending = ctx.svc.continueRun(runId, {}, "Oil the hinges.");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(ctx.spawns).toHaveLength(1);
    release();
    const resumed = await pending;
    expect(resumed.runId).not.toBe(runId);
    expect(ctx.spawns.at(-1)?.argv.join(" ")).toContain("Oil the hinges.");
  });

  it("types the next instruction once a CLI that continues on its own is ready", async () => {
    const ctx = service();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const first = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "cony", prompt: "Look around." });
    await ctx.svc.onPtyExit(first.ptyId, 0, null);
    await ctx.svc.continueRun(first.runId, {}, "Now tidy up.");
    const next = ctx.spawns.at(-1)!;
    expect(next.argv).toContain("--continue");
    expect(next.argv.join(" ")).not.toContain("Now tidy up.");
    expect(next.pasteInput).toBe("Now tidy up.");
  });
});

function waitFor<T>(read: () => T | null | undefined | false, attempts = 50): Promise<T> {
  return new Promise((resolve, reject) => {
    const tick = (left: number) => {
      const value = read();
      if (value) resolve(value);
      else if (left <= 0) reject(new Error("timed out"));
      else setTimeout(() => tick(left - 1), 10);
    };
    tick(attempts);
  });
}

describe("a shell's foreground, read at the moment of sending", () => {
  const rows = [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }];

  it("tells a CLI from the shell, and a failed read from either", () => {
    expect(shellForegroundEngine({ known: true, argv: ["/usr/bin/claude"] }, rows)).toBe("cli");
    expect(shellForegroundEngine({ known: true, argv: null }, rows)).toBe("shell");
    expect(shellForegroundEngine({ known: true, argv: ["vim", "notes.md"] }, rows)).toBe("shell");
    expect(shellForegroundEngine({ known: false, argv: ["/usr/bin/claude"] }, rows)).toBe("unknown");
  });
});

describe("the phone page's pixel art", () => {
  // The page is app.js and its modules in companion/js.
  const root = path.join(import.meta.dirname, "../../companion");
  const page = ["app.js", ...fs.readdirSync(path.join(root, "js")).map((name) => `js/${name}`)].map((name) => fs.readFileSync(path.join(root, name), "utf8")).join("\n");

  it("draws the same plan marks as the desktop", () => {
    for (const rows of Object.values(PLAN_MARKS)) {
      for (const row of rows) expect(page).toContain(JSON.stringify(row));
    }
  });

  it("draws the same mark and wordmark letters as the desktop", () => {
    expect(page).toContain(`const MARK = [${MARK.map((row) => JSON.stringify(row)).join(", ")}];`);
    for (const char of "VIBEFORGE") expect(page).toContain(`${char}: [${GLYPHS[char].map((row) => JSON.stringify(row)).join(", ")}]`);
    expect(page).toContain("https://ame-apexforge.org/");
    expect(page).toContain("vibeforge-runs-open");
    expect(page).toContain("vibeforge-buzz");
    expect(page).toContain("vibeforge-tuck-finished");
    expect(page).toContain("vibeforge-large-text");
    expect(page).toContain('setView("home")');
  });
});

describe("the phone page's words", () => {
  it("follows the language setting, else the phone's own languages, else English", () => {
    expect(phoneLanguage("fr", "de-DE,de;q=0.9")).toBe("fr");
    expect(phoneLanguage("system", "nl-NL, de;q=0.8, en;q=0.5")).toBe("de");
    expect(phoneLanguage("system", undefined)).toBe("en");
    expect(phoneLanguage("xx", "de")).toBe("en");
  });

  it("serves the page's words, the plan words and the Orchestrator's from the app's catalogs", async () => {
    const de = await phoneWords("de");
    expect(de["phone.send"]).toBe("Senden");
    expect(de["plans.title"]).toBeTruthy();
    // The Orchestrator says what the desktop's does, in the same words.
    expect(de["orch.go"]).toBe("Los");
    expect(de["rail.orchestrator"]).toBe("Viby");
    expect(de["voice.listening"]).toBe("Hört zu");
    expect(de["doing.waitsFor"]).toBe("Wartet auf {name}");
    const shared = [
      "rail.orchestrator",
      "notify.turnOver",
      "reaction.confused",
      "reaction.down",
      "reaction.heart",
      "reaction.label",
      "reaction.laugh",
      "reaction.up",
      "reminder.done",
      "reminder.snoozeTen",
      "common.cancel",
      "common.close",
      "common.delete",
      "common.notOnPath",
      "common.save",
      "voice.listening",
      "voice.transcribing",
      "watch.ui.keep",
      "watch.ui.changeTitle",
      "watch.ui.goal",
      "watch.ui.may",
      "watch.ui.nothing",
      "watch.ui.until",
      "watch.ui.may.prompts",
      "watch.ui.may.merge",
      "watch.ui.may.push",
      "watch.ui.may.discard",
      "watch.ui.may.start",
      "voice.empty.silent",
      "voice.empty.nothing",
      "core.orchConfirmedRan",
      "core.orchConfirmedRisky",
      "core.orchConfirmedRead",
      "core.orchConfirmedFix",
    ];
    expect(Object.keys(de).filter((key) => !/^(phone|plans|orch|doing)\./.test(key)).sort()).toEqual([...shared].sort());
    expect((await phoneWords("en"))["phone.credit"]).toBe("Created by {name}");
    for (const language of ["de", "es", "fr", "pt", "ja", "zh"] as const) {
      expect((await phoneWords(language))["phone.credit"]).toContain("{name}");
    }
  });

  it("serves every word the page asks for by name, so none shows as its key", async () => {
    // t("…") and tCount("…") with the key written out, in every module of the page.
    const folder = path.join(import.meta.dirname, "../../companion");
    const files = ["app.js", ...fs.readdirSync(path.join(folder, "js")).map((name) => `js/${name}`)];
    const asked = new Set<string>();
    for (const file of files) {
      for (const match of fs.readFileSync(path.join(folder, file), "utf8").matchAll(/\b(t|tCount)\(\s*"([^"]+)"/g)) asked.add(match[1] === "tCount" ? `${match[2]}.other` : match[2]);
    }
    // And those it picks: the names of a watch step, and what a watch may do.
    for (const key of ["watch.ui.keep", "watch.ui.changeTitle", "watch.ui.goal", ...WATCH_EXTRAS.map((extra) => `watch.ui.may.${extra}`)]) asked.add(key);
    expect(asked.size).toBeGreaterThan(100);
    for (const language of ["en", "de", "ja"] as const) {
      const words = await phoneWords(language);
      expect([...asked].filter((key) => !words[key]), language).toEqual([]);
    }
  });

  it("keeps the English words the page falls back on the same as the app's", async () => {
    const page = fs.readFileSync(path.join(import.meta.dirname, "../../companion/js/words.js"), "utf8");
    const block = page.match(/^const FALLBACK = (\{[\s\S]*?^\});$/m)?.[1];
    expect(block).toBeTruthy();
    const fallback = JSON.parse((block ?? "").replace(/,\s*}$/, "}")) as Record<string, string>;
    const en = await phoneWords("en");
    for (const [key, text] of Object.entries(fallback)) expect(en[key], key).toBe(text);
  });

  it("explains the page before the desk, in every language", async () => {
    const keys = [
      "phone.homeKind",
      "phone.homeBlurb",
      "phone.homeLead",
      "phone.homeHowTitle",
      "phone.homeHow",
      "phone.homeReach",
      "phone.homeSettings",
      "phone.homeBuzz",
      "phone.homeBuzzHint",
      "phone.homeBuzzBlocked",
      "phone.homePlans",
      "phone.homePlansHint",
      "phone.homeTuck",
      "phone.homeTuckHint",
      "phone.homeText",
      "phone.homeEnter",
      "phone.homeReturn",
      "phone.homeMark",
      "phone.homeClose",
      "phone.back",
      "phone.homeHowMaestro",
      "phone.orchNotReady",
      "phone.orchPlaceholder",
      "phone.orchOpen",
      "phone.orchEarlier.one",
      "phone.orchEarlier.other",
      "phone.mic",
      "phone.micTap",
      "phone.micHold",
      "phone.micShort",
      "phone.micBlocked",
      "phone.micFailed",
    ];
    expect((await phoneWords("en"))["phone.homeKind"]).toBe("Mobile companion");
    expect((await phoneWords("en"))["phone.homeSettings"]).toBe("Settings");
    expect((await phoneWords("en"))["phone.homeEnter"]).toBe("Enter");
    expect((await phoneWords("en"))["phone.back"]).toBe("Back");
    for (const language of ["en", "de", "es", "fr", "pt", "ja", "zh"] as const) {
      const words = await phoneWords(language);
      for (const key of keys) expect(words[key], `${language} ${key}`).toBeTruthy();
    }
  });

  it("translates what the service says, values and all", async () => {
    expect(await phoneCoreText("de", "That session has ended.")).not.toBe("That session has ended.");
    expect(await phoneCoreText("de", "Atlas is not allowed in Notes.")).toContain("Atlas");
    expect(await phoneCoreText("de", "Something nobody wrote down")).toBe("Something nobody wrote down");
  });

  it("sends refusals in the phone's language and keeps plan limits behind the code", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      language: () => "system",
      actions: actions({
        send: async () => {
          throw new Error("That session has ended.");
        },
        plans: async () => ({ providers: [], checkedAt: "2026-10-03T00:00:00.000Z" }),
      }),
    });
    const base = `http://127.0.0.1:${server.port}`;
    const german = { "Accept-Language": "de-DE,de;q=0.9" };
    try {
      const text = await (await fetch(`${base}/api/text`, { headers: german })).json();
      expect(text.language).toBe("de");
      expect(text.words["phone.continue"]).toBe("Weiter");
      const wrong = await (await fetch(`${base}/api/pair`, { method: "POST", headers: { ...german, "Content-Type": "application/json" }, body: JSON.stringify({ token: "nope" }) })).json();
      expect(wrong.error).toBe(text.words["phone.error.wrongCode"]);
      const ended = await fetch(`${base}/api/send`, {
        method: "POST",
        headers: { ...german, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: "p", text: "go" }),
      });
      expect(ended.status).toBe(400);
      expect((await ended.json()).error).not.toBe("That session has ended.");
      expect((await fetch(`${base}/api/plans`)).status).toBe(401);
      expect(await (await fetch(`${base}/api/plans`, { headers: { Authorization: `Bearer ${token}` } })).json()).toEqual({ plans: { providers: [], checkedAt: "2026-10-03T00:00:00.000Z" } });
    } finally {
      await server.close();
    }
  });
});

describe("phones paired with keys of their own (decision D18)", () => {
  it("keeps only well-formed devices from settings", () => {
    const hash = deviceKeyHash(newDeviceKey());
    const kept = normalizeCompanion({
      devices: [
        { id: "abcdef01", hash, name: "  iPhone  ", addedAt: "2026-11-25T00:00:00.000Z" },
        { id: "abcdef01", hash, name: "again" },
        { id: "NOT-HEX", hash, name: "x" },
        { id: "abcdef02", hash: "short", name: "x" },
        { id: "abcdef03", hash, name: 7 },
        null,
        "nope",
      ],
    }).devices;
    expect(kept).toEqual([
      { id: "abcdef01", hash, name: "iPhone", addedAt: "2026-11-25T00:00:00.000Z" },
      { id: "abcdef03", hash, name: "", addedAt: "" },
    ]);
    expect(normalizeCompanion({ devices: "nope" }).devices).toEqual([]);
    expect(defaultCompanion().devices).toEqual([]);
  });

  it("finds a phone by its key, and nothing by anything else", () => {
    const key = newDeviceKey();
    const devices = [{ id: "abcdef01", hash: deviceKeyHash(key), name: "iPhone", addedAt: "" }];
    expect(deviceFor(devices, key)?.name).toBe("iPhone");
    expect(deviceFor(devices, newDeviceKey())).toBeNull();
    expect(deviceFor(devices, newCompanionToken())).toBeNull();
    expect(deviceFor(devices, "")).toBeNull();
  });

  it("names a phone or browser from its User-Agent", () => {
    expect(deviceName("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)")).toBe("iPad");
    expect(deviceName("Mozilla/5.0 (Linux; Android 15) Mobile")).toBe("Android");
    expect(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36 Edg/131")).toBe("Edge on Windows");
    expect(deviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15")).toBe("Safari on macOS");
    expect(deviceName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36")).toBe("Chrome on Linux");
    expect(deviceName("curl/8.0")).toBe("A browser");
  });

  it("names the Android widget apart from the same phone's browser", () => {
    expect(deviceName("VibeForgeWidget/2.1.0 (Android 15; Pixel 9)")).toBe("VibeForge widget (Pixel 9)");
    expect(deviceName("VibeForgeWidget/2.1.0 (Android 15)")).toBe("VibeForge widget (Android)");
    expect(deviceName("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36")).toBe("Android (Pixel 9)");
    // Only at the start: a browser can't be named a widget by a word inside its User-Agent.
    expect(deviceName("Mozilla/5.0 (Linux; Android 15) VibeForgeWidget/2.1.0 (Android 15; Pixel 9)")).not.toMatch(/^VibeForge widget/);
  });

  it("keeps the companion PWA CLIENT_VERSION in step with package.json", () => {
    const repo = path.resolve(import.meta.dirname, "..", "..");
    const { version } = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")) as { version: string };
    const api = fs.readFileSync(path.join(repo, "companion", "js", "api.js"), "utf8");
    const match = /^const CLIENT_VERSION = "([^"]+)";$/m.exec(api);
    expect(match?.[1]).toBe(version);
  });
});
