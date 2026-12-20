import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listLlamaServerPrograms } from "../../src/core/llama-programs.js";
import { LocalServerRunner } from "../../src/core/local-server.js";
import { probeLocalServer } from "../../src/core/local.js";
import { defaultLocalServer, localServerPlan, localServerWanted, normalizeLocalServer, splitArgs, type LocalServerPlan } from "../../src/shared/local.js";
import type { LocalServerSettings } from "../../src/core/types.js";

const HOME = "/home/fox";
const bins: Record<string, string> = {
  "llama-server": "/usr/bin/llama-server",
  ollama: "/usr/bin/ollama",
  lms: "/usr/bin/lms",
  "/home/fox/AI/llama-server": "/home/fox/AI/llama-server",
};
const resolve = (bin: string) => bins[bin] ?? null;
const server = (over: Partial<LocalServerSettings>): LocalServerSettings => ({ ...defaultLocalServer(), ...over });

describe("splitArgs", () => {
  it("splits like a shell without expanding anything", () => {
    expect(splitArgs(`-ngl 99  -c 65536 --alias "my model" --x 'a b' c\\ d $HOME`)).toEqual(["-ngl", "99", "-c", "65536", "--alias", "my model", "--x", "a b", "c d", "$HOME"]);
    expect(splitArgs("")).toEqual([]);
    expect(splitArgs(`--a ""`)).toEqual(["--a", ""]);
    expect(splitArgs(`--a "open`)).toBeNull();
  });
});

describe("normalizeLocalServer", () => {
  it("keeps known kinds and one-line text, and drops the rest", () => {
    expect(normalizeLocalServer(undefined)).toEqual(defaultLocalServer());
    expect(normalizeLocalServer({ kind: "vllm" as never, models: "a\nb", command: "  ~/run.sh  ", withLocalMode: "yes" as never })).toEqual({
      ...defaultLocalServer(),
      command: "~/run.sh",
    });
    expect(normalizeLocalServer({ kind: "llamacpp", withLocalMode: true }).kind).toBe("llamacpp");
  });

  it("carries 3.15.0's settings over: a server picked to run means VibeForge starts it", () => {
    expect(normalizeLocalServer({ kind: "llamacpp", models: "~/AI/models" }).managed).toBe(true);
    expect(normalizeLocalServer({}).managed).toBe(false);
    expect(normalizeLocalServer({ kind: "ollama", managed: false }).managed).toBe(false);
  });
});

describe("localServerPlan", () => {
  it("runs llama-server in router mode over a models folder, on this computer only", () => {
    const worked = localServerPlan(server({ kind: "llamacpp", models: "~/AI/models", presets: "~/AI/models/models.ini", extraArgs: "-ngl 99 --jinja" }), "", resolve, HOME);
    expect(worked.problem).toBeNull();
    expect(worked.plan).toMatchObject({
      bin: "/usr/bin/llama-server",
      args: ["--models-dir", "/home/fox/AI/models", "--models-preset", "/home/fox/AI/models/models.ini", "--models-max", "1", "--host", "127.0.0.1", "--port", "8080", "-ngl", "99", "--jinja"],
      url: "http://127.0.0.1:8080",
      oneShot: false,
      stop: null,
    });
    expect(worked.plan?.shown).toBe("/usr/bin/llama-server --models-dir /home/fox/AI/models --models-preset /home/fox/AI/models/models.ini --models-max 1 --host 127.0.0.1 --port 8080 -ngl 99 --jinja");
  });

  it("loads a single .gguf with -m, and takes the port from a server address on this computer", () => {
    const worked = localServerPlan(server({ kind: "llamacpp", program: "~/AI/llama-server", models: "/m/one.gguf" }), "http://localhost:9090/v1", resolve, HOME);
    expect(worked.plan?.bin).toBe("/home/fox/AI/llama-server");
    expect(worked.plan?.args).toEqual(["-m", "/m/one.gguf", "--host", "127.0.0.1", "--port", "9090"]);
    expect(worked.plan?.url).toBe("http://127.0.0.1:9090");
  });

  it("ignores the port of a server on another machine", () => {
    expect(localServerPlan(server({ kind: "llamacpp", models: "/m" }), "http://mac-mini:9090", resolve, HOME).plan?.url).toBe("http://127.0.0.1:8080");
  });

  it("says what is missing", () => {
    expect(localServerPlan(server({}), "", resolve, HOME).problem).toBe("noKind");
    expect(localServerPlan(server({ kind: "llamacpp" }), "", resolve, HOME).problem).toBe("noModels");
    expect(localServerPlan(server({ kind: "llamacpp", models: "/m", program: "/nope/llama-server" }), "", resolve, HOME).problem).toBe("noProgram");
    expect(localServerPlan(server({ kind: "llamacpp", models: "/m", extraArgs: `--alias "x` }), "", resolve, HOME).problem).toBe("badArgs");
    expect(localServerPlan(server({ kind: "command" }), "", resolve, HOME).problem).toBe("noCommand");
    expect(localServerPlan(server({ kind: "ollama" }), "", () => null, HOME).problem).toBe("noProgram");
  });

  it("starts Ollama on its port, and LM Studio with lms (which stops it too)", () => {
    expect(localServerPlan(server({ kind: "ollama" }), "", resolve, HOME).plan).toMatchObject({
      bin: "/usr/bin/ollama",
      args: ["serve"],
      env: { OLLAMA_HOST: "127.0.0.1:11434" },
      url: "http://127.0.0.1:11434",
    });
    expect(localServerPlan(server({ kind: "lmstudio" }), "", resolve, HOME).plan).toMatchObject({
      bin: "/usr/bin/lms",
      args: ["server", "start", "--port", "1234"],
      oneShot: true,
      stop: { bin: "/usr/bin/lms", args: ["server", "stop"] },
      url: "http://127.0.0.1:1234",
    });
  });

  it("runs your own command in a shell, at the server address you gave", () => {
    expect(localServerPlan(server({ kind: "command", command: "~/AI/run-bonsai.sh -c 65536" }), "http://127.0.0.1:8081", resolve, HOME).plan).toMatchObject({
      bin: "/bin/sh",
      args: ["-c", "~/AI/run-bonsai.sh -c 65536"],
      url: "http://127.0.0.1:8081",
      shown: "~/AI/run-bonsai.sh -c 65536",
    });
  });
});

describe("listLlamaServerPrograms", () => {
  const homes: string[] = [];
  const makeHome = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vf-llama-programs-"));
    homes.push(home);
    fs.mkdirSync(path.join(home, "AI"));
    return home;
  };
  const put = (home: string, name: string, text: string | Buffer, mode = 0o755) => fs.writeFileSync(path.join(home, "AI", name), text, { mode });
  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  });

  it("lists executable llama-server scripts in ~/AI and uses the first comment as the label", () => {
    const home = makeHome();
    put(home, "llama-server", "#!/bin/sh\n# Bonsai — PrismML llama.cpp b12232\nexec true\n");
    put(home, "llama-server-qwen4", "#!/bin/sh\n# Qwen 4 — llama.cpp b12969\nexec true\n");
    put(home, "notes.txt", "not a server\n", 0o644);
    put(home, "llama-server.md", "# Notes on my builds\n", 0o644);
    fs.mkdirSync(path.join(home, "AI", "llama-server-dir"));
    expect(listLlamaServerPrograms(home)).toEqual([
      { path: "~/AI/llama-server", full: path.join(home, "AI", "llama-server"), label: "Bonsai — PrismML llama.cpp b12232" },
      { path: "~/AI/llama-server-qwen4", full: path.join(home, "AI", "llama-server-qwen4"), label: "Qwen 4 — llama.cpp b12969" },
    ]);
  });

  it("names a build by its file when it has no comment, reading only its start", () => {
    const home = makeHome();
    // A compiled build: megabytes with no line of text in them.
    put(home, "llama-server", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), Buffer.alloc(3 * 1024 * 1024, 0x23)]));
    put(home, "llama-server-plain", "#!/bin/sh\nexec true\n# too late to be its name\n");
    put(home, "llama-server-wordy", `#!/bin/sh\n#\n## ${"long ".repeat(40)}\n`);
    const listed = listLlamaServerPrograms(home);
    expect(listed.map((item) => item.label.slice(0, 18))).toEqual(["llama-server", "llama-server-plain", "long long long lon"]);
    expect(listed[2].label).toHaveLength(80);
    expect(listed[2].label.endsWith("…")).toBe(true);
  });

  it("tells apart two scripts that open with the same comment", () => {
    const home = makeHome();
    put(home, "llama-server", "#!/bin/sh\n# My build\n");
    put(home, "llama-server-copy", "#!/bin/sh\n# My build\n");
    put(home, "llama-server-other", "#!/bin/sh\n# Another\n");
    expect(listLlamaServerPrograms(home).map((item) => item.label)).toEqual(["My build (llama-server)", "My build (llama-server-copy)", "Another"]);
  });

  it("is empty without an ~/AI folder", () => {
    expect(listLlamaServerPrograms(path.join(os.tmpdir(), "vf-no-such-home"))).toEqual([]);
  });
});

describe("localServerWanted", () => {
  it("is wanted in Local mode, or while Viby plans on Local, and never with Local AI off", () => {
    expect(localServerWanted({ enabled: true, active: true }, false)).toBe(true);
    expect(localServerWanted({ enabled: true, active: false }, true)).toBe(true);
    expect(localServerWanted({ enabled: true, active: false }, false)).toBe(false);
    expect(localServerWanted({ enabled: false, active: true }, true)).toBe(false);
  });
});

// ------------------------------------------------------------------ the runner, with a real process

const dirs: string[] = [];
const runners: LocalServerRunner[] = [];
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-local-server-"));
  dirs.push(dir);
  return dir;
}

/** A free port on this computer. */
async function freePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/** A pretend Local AI server: says something, then answers /v1/models after `delayMs`. */
function fakeServer(dir: string, port: number, delayMs: number): LocalServerPlan {
  const script = path.join(dir, "server.cjs");
  fs.writeFileSync(
    script,
    `console.log("loading model");
setTimeout(() => {
  require("node:http").createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: "tiny", object: "model" }] }));
  }).listen(${port}, "127.0.0.1", () => console.log("listening"));
}, ${delayMs});
process.on("SIGTERM", () => { console.log("bye"); process.exit(0); });`,
  );
  return { kind: "command", bin: process.execPath, args: [script], env: { ELECTRON_RUN_AS_NODE: "1" }, url: `http://127.0.0.1:${port}`, oneShot: false, stop: null, shown: "fake" };
}

function runner(dir: string, readyWithinMs = 10_000): { run: LocalServerRunner; ready: string[] } {
  const ready: string[] = [];
  const run = new LocalServerRunner({
    logFile: path.join(dir, "logs", "local-server.log"),
    probe: async (url) => (await probeLocalServer(url, { timeoutMs: 300 })).reachable,
    onChange: () => undefined,
    onReady: (url) => ready.push(url),
    pollMs: 50,
    readyWithinMs,
    stopGraceMs: 2000,
  });
  runners.push(run);
  return { run, ready };
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("LocalServerRunner", () => {
  it("starts, says when it answers, keeps what it printed, and stops", async () => {
    const dir = tempDir();
    const port = await freePort();
    const { run, ready } = runner(dir);
    const started = await run.start(fakeServer(dir, port, 200));
    expect(started.status).toBe("starting");
    expect(started.pid).toBeGreaterThan(0);
    await until(() => run.view().status === "running");
    expect(ready).toEqual([`http://127.0.0.1:${port}`]);
    await until(() => run.view().log.includes("listening"));
    expect(run.view().log).toContain("loading model");
    const stopped = await run.stop();
    expect(stopped.status).toBe("stopped");
    expect(stopped.pid).toBeNull();
    expect((await probeLocalServer(`http://127.0.0.1:${port}`, { timeoutMs: 300 })).reachable).toBe(false);
    expect(fs.readFileSync(path.join(dir, "logs", "local-server.log"), "utf8")).toContain("$ fake\nloading model");
  });

  it("won't start a second server where one already answers", async () => {
    const dir = tempDir();
    const port = await freePort();
    const first = runner(dir).run;
    await first.start(fakeServer(dir, port, 0));
    await until(() => first.view().status === "running");
    const second = runner(tempDir()).run;
    const state = await second.start(fakeServer(dir, port, 0));
    expect(state).toMatchObject({ status: "failed", problem: "busy", detail: `http://127.0.0.1:${port}` });
  });

  it("says a server that ends by itself failed, with its exit code", async () => {
    const dir = tempDir();
    const { run } = runner(dir);
    const plan: LocalServerPlan = { ...fakeServer(dir, await freePort(), 0), args: ["-e", "console.error('no CUDA device'); process.exit(3)"] };
    await run.start(plan);
    await until(() => run.view().status === "failed");
    expect(run.view()).toMatchObject({ problem: "exited", detail: "3" });
    expect(run.view().log).toContain("no CUDA device");
  });

  it("stops one that never answers", async () => {
    const dir = tempDir();
    const { run } = runner(dir, 300);
    await run.start({ ...fakeServer(dir, await freePort(), 60_000) });
    await until(() => run.view().status === "failed");
    expect(run.view()).toMatchObject({ problem: "timeout", pid: null });
  });

  it("says why it can't start from the settings", () => {
    const { run } = runner(tempDir());
    expect(run.refuse("noModels")).toMatchObject({ status: "failed", problem: "noModels" });
  });

  /** A process is gone when /proc has no line for it, or only that of one waiting to be collected. */
  const gone = (pid: number): boolean => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
    } catch {
      return true;
    }
  };

  it("starts its log again once it is long, keeping the part before beside it", async () => {
    const dir = tempDir();
    const log = path.join(dir, "logs", "local-server.log");
    let told = 0;
    const run = new LocalServerRunner({
      logFile: log,
      logMaxBytes: 40_000,
      probe: async () => false,
      onChange: () => {
        told += 1;
      },
      pollMs: 50,
      stopGraceMs: 2000,
    });
    runners.push(run);
    // 3,000 lines of 100 characters, a hundred at a time: several times the limit, however the pipe hands them over.
    const chatty = `let n = 0; const t = setInterval(() => { for (let i = 0; i < 100; i += 1) console.log(String(n++).padStart(4, "0") + " " + "x".repeat(95)); if (n >= 3000) { clearInterval(t); setInterval(() => {}, 1000); } }, 10);`;
    await run.start({ ...fakeServer(dir, await freePort(), 0), args: ["-e", chatty] });
    await until(() => run.view().log.some((line) => line.startsWith("2999")));
    await until(() => fs.existsSync(`${log}.1`));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Never much past the limit, in either file: the limit and one read of the pipe (64 KB at most), of the
    // 300 KB the server printed. And the newest lines are in the one the card names.
    const most = 40_000 + 64 * 1024 + 1024;
    expect(fs.statSync(log).size).toBeLessThan(most);
    expect(fs.statSync(`${log}.1`).size).toBeLessThan(most);
    const now = fs.readFileSync(log, "utf8");
    expect(now.startsWith("$ fake\n(the log before this is in local-server.log.1)\n")).toBe(true);
    expect(now).toContain("2999 ");
    // The card still has its last 200 lines, and was told a handful of times, not once per chunk.
    expect(run.view().log).toHaveLength(200);
    expect(told).toBeLessThan(20);
  });

  it("ends a server an earlier VibeForge left running, instead of calling its address busy", async () => {
    const dir = tempDir();
    const port = await freePort();
    const pidFile = path.join(dir, "local-server.pid.json");
    const make = () => {
      const run = new LocalServerRunner({
        logFile: path.join(dir, "logs", "local-server.log"),
        pidFile,
        probe: async (url) => (await probeLocalServer(url, { timeoutMs: 300 })).reachable,
        onChange: () => undefined,
        pollMs: 50,
        stopGraceMs: 2000,
      });
      runners.push(run);
      return run;
    };
    // The VibeForge that started it is gone without a word (a crash): its runner is simply never asked to stop it.
    const crashed = make();
    const left = (await crashed.start(fakeServer(dir, port, 0))).pid as number;
    await until(() => crashed.view().status === "running");
    expect(JSON.parse(fs.readFileSync(pidFile, "utf8")).pid).toBe(left);

    const next = make();
    const state = await next.start(fakeServer(dir, port, 0));
    expect(state.status).toBe("starting");
    expect(state.pid).not.toBe(left);
    expect(gone(left)).toBe(true);
    await until(() => next.view().status === "running");
    expect(JSON.parse(fs.readFileSync(pidFile, "utf8")).pid).toBe(state.pid);
    // Stopped by the window: nothing is left noted.
    await next.stop();
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it("never ends a process that only has the number a server once had", async () => {
    const dir = tempDir();
    const pidFile = path.join(dir, "local-server.pid.json");
    const run = new LocalServerRunner({ logFile: path.join(dir, "logs", "local-server.log"), pidFile, probe: async () => false, onChange: () => undefined, stopGraceMs: 500 });
    runners.push(run);
    // This very test's process, with another start time and then another boot: not the server.
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    for (const note of [{ pid: process.pid, started: String(Number(started) + 1), boot }, { pid: process.pid, started, boot: "another-boot" }, { pid: 1, started, boot }, "not json"]) {
      fs.writeFileSync(pidFile, typeof note === "string" ? note : JSON.stringify(note));
      expect(await run.reap()).toBe(false);
    }
    // A note that names nothing running is tidied away.
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 4_000_000, started: "1", boot }));
    expect(await run.reap()).toBe(false);
    expect(fs.existsSync(pidFile)).toBe(false);
  });

  it("ends one that ignores being asked, even when VibeForge can't wait for it", async () => {
    const dir = tempDir();
    const run = new LocalServerRunner({ logFile: path.join(dir, "logs", "local-server.log"), probe: async () => false, onChange: () => undefined, stopGraceMs: 1000 });
    const stubborn = `process.on("SIGTERM", () => console.log("not now")); console.log("up"); setInterval(() => {}, 1000);`;
    const pid = (await run.start({ ...fakeServer(dir, await freePort(), 0), args: ["-e", stubborn] })).pid as number;
    await until(() => run.view().log.includes("up"));
    // VibeForge is quitting and can't wait: asked now, ended for good a moment later by a process that outlives it.
    run.dispose();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(gone(pid)).toBe(false);
    await until(() => gone(pid), 6000);
  }, 15_000);
});

// ------------------------------------------------------------------ llama-server's router mode

describe("probeLocalServer on a llama-server router", () => {
  it("lists every model, marks the loaded one, and reads the context size in use", async () => {
    const srv = http.createServer((req, res) => {
      res.setHeader("server", "llama.cpp");
      res.setHeader("content-type", "application/json");
      if (req.url === "/props") {
        res.end(JSON.stringify({ role: "router", model_alias: "llama-server", model_path: "none", default_generation_settings: { params: null, n_ctx: 0 } }));
        return;
      }
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "Qwen3.5-9B", object: "model", owned_by: "llamacpp", context_length: 262144, status: { value: "unloaded", args: ["llama-server", "--ctx-size", "131072"] } },
            { id: "Bonsai", object: "model", owned_by: "llamacpp", context_length: 262144, status: { value: "loaded", args: ["llama-server", "--alias", "Bonsai"] } },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address() as AddressInfo;
    try {
      const probe = await probeLocalServer(`http://127.0.0.1:${port}`);
      expect(probe.kind).toBe("llamacpp");
      expect(probe.models).toEqual([
        { id: "Bonsai", loaded: true, contextLength: 262144 },
        { id: "Qwen3.5-9B", contextLength: 131072 },
      ]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

// ------------------------------------------------------------------ through the service

describe("the service's Local AI server", () => {
  it("looks for llama-server programs in the service's home folder, not the person's (audit 2026-12-20, L-33)", async () => {
    const { setup } = await import("./fixtures/service-harness.js");
    const ctx = setup();
    try {
      fs.mkdirSync(path.join(ctx.home, "AI"));
      fs.writeFileSync(path.join(ctx.home, "AI", "llama-server-test"), "#!/bin/sh\n# Test build\nexit 0\n", { mode: 0o755 });
      const programs = ctx.svc.localServerView().programs;
      expect(programs.map((item) => item.full)).toEqual([path.join(ctx.home, "AI", "llama-server-test")]);
    } finally {
      ctx.svc.close();
    }
  });

  it("keeps the rest of the server settings on a partial save, and follows Local mode when asked", async () => {
    const { setup } = await import("./fixtures/service-harness.js");
    const ctx = setup();
    try {
      const dir = tempDir();
      const port = await freePort();
      const plan = fakeServer(dir, port, 0);
      const command = `ELECTRON_RUN_AS_NODE=1 exec '${process.execPath}' '${plan.args[0]}'`;
      ctx.svc.saveSettings({ local: { enabled: true, url: `http://127.0.0.1:${port}`, server: { managed: true, kind: "command", command } } });
      ctx.svc.saveSettings({ local: { server: { withLocalMode: true } } });
      expect(ctx.svc.getSettings().local.server).toMatchObject({ managed: true, kind: "command", command, withLocalMode: true });
      expect(ctx.svc.localServerView()).toMatchObject({ problem: null, plan: { url: `http://127.0.0.1:${port}`, shown: command } });

      ctx.svc.saveSettings({ local: { active: true } });
      await until(() => ctx.svc.localServerView().state.status === "running");
      // It answered: its model is picked, so Local mode can start right away.
      await until(() => ctx.svc.getSettings().local.model === "tiny");

      ctx.svc.saveSettings({ local: { active: false } });
      await until(() => ctx.svc.localServerView().state.status === "stopped");
      expect((await probeLocalServer(`http://127.0.0.1:${port}`, { timeoutMs: 300 })).reachable).toBe(false);

      // Switched to a server that's already running: the one VibeForge started goes, and Local mode no longer starts one.
      ctx.svc.saveSettings({ local: { active: true } });
      await until(() => ctx.svc.localServerView().state.status === "running");
      ctx.svc.saveSettings({ local: { server: { managed: false } } });
      await until(() => ctx.svc.localServerView().state.status === "stopped");
      ctx.svc.saveSettings({ local: { active: false } });
      ctx.svc.saveSettings({ local: { active: true } });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ctx.svc.localServerView().state.status).toBe("stopped");
    } finally {
      await ctx.svc.close();
    }
  });
});
