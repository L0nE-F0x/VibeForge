import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { setup, until } from "./fixtures/service-harness.js";

type Reply = { say: string; steps: Array<Record<string, unknown>>; remaining?: string; hangup?: boolean };
type Answer = Reply | "timeout" | ((asked: string) => Reply | Promise<Reply>);

/** A client's project folder, and a planner that answers from a script and keeps what it was asked. */
function desk(answers: Answer[], mode: "go" | "never" = "never") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  rows.engines.push({ id: "claude", label: "Claude Code", bin: "pasty", args: [] }, { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] });
  fs.writeFileSync(file, JSON.stringify(rows));
  ctx.svc.saveSettings({ defaultEngine: "codex", orchestrator: { engine: "claude", model: "", mode, terse: true, commands: true, projectsFolder: ctx.place } });
  const folder = path.join(ctx.place, "Harbour Homes");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "CLAUDE.md"), "# Harbour Homes\nA real-estate website.\n");
  ctx.svc.addWorkspace(folder);
  const asked: string[] = [];
  let last: Answer | undefined;
  ctx.svc.orchestrator.runner = async (argv: string[]): Promise<BrainRun> => {
    const text = argv.join("\n");
    asked.push(text);
    last = answers.shift() ?? last;
    if (last === "timeout" || !last) return { code: null, stdout: "", stderr: "", timedOut: true };
    const reply = typeof last === "function" ? await last(text) : last;
    return { code: 0, stdout: JSON.stringify({ structured_output: reply }), stderr: "", timedOut: false };
  };
  const { svc } = ctx;
  const turns = () => svc.orchestratorView().turns;
  const settled = () => until(() => !svc.orchestratorView().thinking && !turns().some((turn) => turn.plan === "running"));
  return { ...ctx, folder, asked, turns, settled, last: () => turns().at(-1)! };
}

const agent = (name: string) => ({ kind: "agent", action: "create", name, engine: "codex", workspace: "Harbour Homes", prompt: `You are the ${name}.` });
const skill = (name: string, who: string) => ({ kind: "skill", action: "create", name, description: name, prompt: "1. Read CLAUDE.md.", agents: [who] });
const RECEIPT = /\[cmd-|exit 0|\bVerified:|\bDone:/;

describe("Viby finishes the job", () => {
  it("looks at the project, builds the team, opens it and reports, from one request", async () => {
    const d = desk([
      // The 30 December plan: two looks chained with `;`, after which it used to stop.
      {
        say: "",
        steps: [
          { kind: "command", workspace: "Harbour Homes", prompt: "ls -A; echo ----; cat CLAUDE.md | head -150" },
          { kind: "command", workspace: "Harbour Homes", prompt: "ls *.md docs 2>/dev/null; cat CLAUDE.md" },
        ],
        remaining: "create the agents and their skills, then open them",
      },
      {
        say: "Building the team.",
        steps: [agent("Head of Design"), agent("Marketing Lead"), skill("harbour-design", "Head of Design"), skill("harbour-marketing", "Marketing Lead")],
        remaining: "open both agents in Code with a first prompt",
      },
      {
        say: "Opening them.",
        steps: ["Head of Design", "Marketing Lead"].map((engine) => ({ kind: "start", engine, workspace: "Harbour Homes", inPlace: true, prompt: "Review the site." })),
        remaining: "",
      },
      { say: "Your Harbour Homes team is ready: Head of Design owns the look, Marketing Lead owns the words. Both are open and working.", steps: [], remaining: "" },
    ]);
    await d.svc.orchestratorAsk("Look at the Harbour Homes code, create a head of design and a marketing agent with their own skills, open them, and let me know");
    await d.settled();

    expect(d.asked).toHaveLength(4);
    expect(d.asked[1]).toContain("A real-estate website.");
    expect(d.asked[2]).toContain("open both agents in Code with a first prompt");
    expect(d.svc.listAgents().map((a) => a.name).sort()).toEqual(["Head of Design", "Marketing Lead"]);
    expect(d.svc.listAgents().every((a) => a.skills.length === 1)).toBe(true);
    expect(d.svc.liveForView()).toHaveLength(2);
    expect(d.last().text).toMatch(/^Your Harbour Homes team is ready/);
    for (const turn of d.turns()) expect(turn.text).not.toMatch(RECEIPT);
  });

  it("reads what any command printed, also one it can't tell is harmless, and one that failed", async () => {
    const d = desk([
      { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "node -e \"console.log('port 4100 is busy')\"" }] },
      { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "node -e \"console.error('no such server'); process.exit(3)\"" }] },
      { say: "Another program is using the port, so the site couldn't start.", steps: [] },
    ]);
    await d.svc.orchestratorAsk("Can you check why the site won't start?");
    // A question's steps that may change something wait for Go, under any setting.
    for (let i = 0; i < 2; i += 1) {
      await d.settled();
      if (d.last().plan === "waiting") await d.svc.orchestratorRun(d.last().id);
    }
    await d.settled();
    expect(d.asked[1]).toContain("port 4100 is busy");
    expect(d.asked[2]).toContain("no such server");
    expect(d.last().text).toBe("Another program is using the port, so the site couldn't start.");
  });

  it("asks again when the planner says there is more to do and gives no steps", async () => {
    const d = desk([
      { say: "I've looked at the request.", steps: [], remaining: "create the Head of Design agent" },
      { say: "", steps: [agent("Head of Design")], remaining: "" },
    ]);
    await d.svc.orchestratorAsk("Create a Head of Design agent for Harbour Homes");
    await d.settled();
    expect(d.svc.listAgents().map((a) => a.name)).toEqual(["Head of Design"]);
  });

  it("leaves a question to the person alone, whatever is still to do", async () => {
    const d = desk([{ say: "Which project is it for?", steps: [], remaining: "create the agent" }]);
    await d.svc.orchestratorAsk("Create a design agent");
    await d.settled();
    expect(d.asked).toHaveLength(1);
    expect(d.last().text).toBe("Which project is it for?");
  });

  it("never carries out the same steps twice when the planner repeats itself", async () => {
    const d = desk([{ say: "On it.", steps: [agent("Head of Design"), agent("Marketing Lead")], remaining: "everything" }]);
    await d.svc.orchestratorAsk("Create a design agent and a marketing agent for Harbour Homes");
    await d.settled();
    expect(d.asked).toHaveLength(2);
    expect(d.svc.listAgents()).toHaveLength(2);
    expect(d.turns().filter((turn) => turn.steps?.length)).toHaveLength(1);
    expect(d.last().text).toContain("Head of Design");
  });

  it("says what was done and what wasn't when the planner drops out halfway", async () => {
    const d = desk([{ say: "On it.", steps: [agent("Head of Design")], remaining: "write its skill" }, "timeout"]);
    await d.svc.orchestratorAsk("Create a design agent with its own skill for Harbour Homes");
    await d.settled();
    expect(d.last().problem).toBeUndefined();
    expect(d.last().text).toMatch(/Head of Design/);
    expect(d.last().text).toMatch(/planner timed out\. Still to do: write its skill\. Say “keep going”/);
  });

  it("stops after a set number of rounds, and says what is left", async () => {
    let round = 0;
    const d = desk([() => ({ say: "", steps: [{ kind: "memory", action: "append", prompt: `Note ${++round}` }], remaining: "more notes" })]);
    await d.svc.orchestratorAsk("Keep writing notes to memory and never finish");
    await d.settled();
    expect(round).toBeGreaterThan(10);
    expect(round).toBeLessThan(25);
    expect(d.last().text).toContain("Still to do: more notes. Say “keep going”");
  });

  it("goes back to the job after answering something said while its steps ran", async () => {
    const d = desk([
      { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "node -e \"setTimeout(()=>console.log('looked'),900)\"" }], remaining: "create the agent" },
      { say: "It's going well.", steps: [], remaining: "" },
      (text) => {
        expect(text).toContain("is this going well");
        expect(text).toContain("looked");
        return { say: "", steps: [agent("Head of Design")], remaining: "" };
      },
      { say: "Head of Design is ready.", steps: [], remaining: "" },
    ]);
    const job = d.svc.orchestratorAsk("Look at Harbour Homes and create a Head of Design agent");
    await until(() => d.turns().at(-1)?.plan === "running" && !d.svc.orchestratorView().thinking);
    await d.svc.orchestratorAsk("Nice, is this going well so far?");
    await job;
    await d.settled();
    expect(d.svc.listAgents().map((a) => a.name)).toEqual(["Head of Design"]);
    expect(d.last().text).toBe("Head of Design is ready.");
  });

  it("answers a new request without anything from the one before it", async () => {
    const d = desk([
      { say: "On it.", steps: [agent("Head of Design"), agent("Marketing Lead")], remaining: "" },
      { say: "Both are ready.", steps: [], remaining: "" },
      { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "node -e \"console.log('41 MB')\"" }], remaining: "" },
      (text) => {
        expect(text).toContain('"Measure the size of the site build"');
        return { say: "It is 41 MB.", steps: [], remaining: "" };
      },
    ]);
    await d.svc.orchestratorAsk("Create a design agent and a marketing agent for Harbour Homes");
    await d.settled();
    await d.svc.orchestratorAsk("Measure the size of the site build");
    await d.settled();
    expect(d.last().text).toBe("It is 41 MB.");
  });

  it("keeps Viby's own answer after the work, though it says what it will do later", async () => {
    const d = desk([
      { say: "", steps: [agent("Copywriter"), { kind: "inspect", workspace: "Harbour Homes", prompt: "CLAUDE.md" }], remaining: "" },
      { say: "Copywriter is ready, and I'll remind you tomorrow. The notes say it's a real-estate website.", steps: [], remaining: "" },
    ]);
    await d.svc.orchestratorAsk("Create a Copywriter agent and tell me what the notes say about the project");
    await d.settled();
    expect(d.last().text).toBe("Copywriter is ready, and I'll remind you tomorrow. The notes say it's a real-estate website.");
  });

  it("reports on a call and then hangs up, when they said goodbye with the request", async () => {
    const d = desk([
      { say: "", steps: [agent("Head of Design"), agent("Marketing Lead")], remaining: "", hangup: true },
      { say: "Both agents are ready. Bye!", steps: [], remaining: "" },
    ]);
    const heard: string[] = [];
    d.svc.orchestrator.onCall = (word) => void heard.push(word.kind === "report" ? word.text : word.kind);
    await d.svc.orchestratorAsk("Create a design agent and a marketing agent for Harbour Homes, that's all, bye");
    await d.settled();
    await until(() => heard.includes("hangup"));
    expect(heard).toEqual(["Both agents are ready. Bye!", "hangup"]);
  });

  it("still waits for Go in the middle of a job, and goes on after it", async () => {
    const d = desk(
      [
        { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "ls; cat CLAUDE.md" }], remaining: "delete the old agent" },
        { say: "I'll delete the old agent.", steps: [{ kind: "agent", action: "delete", target: "Old Agent" }], remaining: "create the new one" },
        { say: "", steps: [{ kind: "memory", action: "append", prompt: "Harbour Homes has a new team." }], remaining: "" },
        { say: "The old agent is gone and I made a note of it.", steps: [], remaining: "" },
      ],
      "go",
    );
    d.svc.saveAgent({ name: "Old Agent", engine: "codex", brief: "Old.", places: [d.folder] });
    await d.svc.orchestratorAsk("Look at Harbour Homes, delete the Old Agent, and then note it");
    await d.settled();
    expect(d.last().plan).toBe("waiting");
    expect(d.svc.listAgents()).toHaveLength(1);
    await d.svc.orchestratorRun(d.last().id);
    await d.settled();
    expect(d.svc.listAgents()).toHaveLength(0);
    expect(d.asked[2]).toContain("create the new one");
  });
});
