import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stopCompanion, syncCompanion, type CompanionWire } from "../../electron/companion.js";
import { newCompanionToken } from "../../src/core/companion.js";
import type { DoingView } from "../../src/shared/waits.js";

// The phone's keys, through the computer's own wiring: what reaches the terminal, and when.

const MENU = (selected: number) =>
  ["Do you want to proceed?", ...["Yes", "Yes, and don't ask again", "No"].map((label, index) => `${index + 1 === selected ? "❯" : " "} ${index + 1}. ${label}`)].join("\n");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

interface Setup {
  kind?: "run" | "shell";
  doing?: DoingView;
  /** What the shell runs now: a CLI, or bash once the CLI has quit. */
  foreground?: string[];
  /** The screen as each read finds it, in turn; the last one stays. */
  screens: string[];
}

async function computer(setup: Setup) {
  const port = await freePort();
  const token = newCompanionToken();
  const written: string[] = [];
  const human: string[] = [];
  const screens = [...setup.screens];
  const live = {
    ptyId: "p1",
    runId: "r1",
    kind: setup.kind ?? "run",
    programEngineId: "claude",
    program: "claude",
    title: "Claude",
    working: false,
    doing: setup.doing,
    chatId: null,
    agentId: null,
  };
  const wire = {
    service: {
      getSettings: () => ({ companion: { enabled: true, port, token, nudges: [] }, language: "en" }),
      saveSettings: () => undefined,
      liveForView: () => [live],
      ptyByRun: new Map([["r1", "p1"]]),
      findRun: () => null,
      getAgent: () => null,
      listEngines: () => [{ id: "claude", label: "Claude Code" }],
      onHumanInput: (_ptyId: string, data: string) => void human.push(data),
      onPtyProgram: () => undefined,
      store: { readEngineRows: () => [{ id: "claude", bin: "claude" }] },
    },
    supervisor: {
      screen: async () => (screens.length > 1 ? screens.shift() : screens[0]) ?? "",
      write: async (_ptyId: string, data: string) => void written.push(data),
      foreground: async () => ({ known: true, argv: setup.foreground ?? ["claude"], cwd: "/tmp" }),
    },
    root: fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-phone-keys-")),
    icon: null,
    log: () => undefined,
    plans: async () => null,
    hear: async () => ({ text: "", empty: "short", seconds: 0 }),
    canHear: () => false,
  } as unknown as CompanionWire;
  await syncCompanion(wire);
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  return {
    written,
    human,
    press: (key: string) => fetch(`${base}/api/key`, { method: "POST", headers, body: JSON.stringify({ ptyId: "p1", key }) }),
    session: async () => (await fetch(`${base}/api/session?ptyId=p1`, { headers })).json() as Promise<{ choices: Array<{ key: string; label: string }>; keys: boolean }>,
  };
}

afterEach(async () => {
  await stopCompanion();
});

describe("keys from the phone, on the computer", () => {
  it("shows the answers of a CLI's menu with the session, and says its keys work", async () => {
    const pc = await computer({ screens: [MENU(1)] });
    const session = await pc.session();
    expect(session.keys).toBe(true);
    expect(session.choices.map((choice) => choice.label)).toEqual(["Yes", "Yes, and don't ask again", "No"]);
  });

  it("says what the CLI is doing, without what it asked", async () => {
    const doing: DoingView = { doing: "waiting", since: 0, background: 0, waitsFor: [{ id: "m1", name: "Codex", at: "p2", since: 5000, began: "Which port?" }], waitedOnBy: [], ring: [] };
    const pc = await computer({ screens: [""], doing });
    const session = await pc.session();
    expect(session).toMatchObject({ state: "working", doing: { kind: "waitsFor", name: "Codex", since: 5000 } });
    expect(JSON.stringify(session)).not.toContain("Which port?");
  });

  it("presses the number, and nothing more when the CLI takes it at once", async () => {
    const pc = await computer({ screens: [MENU(1), "⏺ Running npm test…"] });
    expect((await pc.press("2")).status).toBe(200);
    expect(pc.written).toEqual(["2"]);
    expect(pc.human).toEqual(["2"]);
  });

  it("confirms with Enter when the number only moved the CLI's highlight", async () => {
    const pc = await computer({ screens: [MENU(1), MENU(3)] });
    expect((await pc.press("3")).status).toBe(200);
    expect(pc.written).toEqual(["3", "\r"]);
  });

  it("doesn't press Enter when the number did nothing (the highlight stayed elsewhere)", async () => {
    const pc = await computer({ screens: [MENU(1), MENU(1)] });
    expect((await pc.press("2")).status).toBe(200);
    expect(pc.written).toEqual(["2"]);
  });

  it("presses Enter, Esc and the arrows as they are", async () => {
    const pc = await computer({ screens: [MENU(1)] });
    for (const key of ["enter", "esc", "up", "down"]) expect((await pc.press(key)).status).toBe(200);
    expect(pc.written).toEqual(["\r", "\x1b", "\x1b[A", "\x1b[B"]);
  });

  it("never types into a shell the CLI has quit back to", async () => {
    const pc = await computer({ kind: "shell", foreground: ["bash"], screens: ["$ "] });
    expect((await pc.press("enter")).status).not.toBe(200);
    expect(pc.written).toEqual([]);
  });

  it("types into a shell while its CLI holds it", async () => {
    const pc = await computer({ kind: "shell", screens: [MENU(1), ""] });
    expect((await pc.press("1")).status).toBe(200);
    expect(pc.written).toEqual(["1"]);
  });
});
