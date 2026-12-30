// One request with several parts, start to end in the built app: Viby looks at the project, makes the
// agents and their skills, opens them, and says so in its own words. It used to stop after the look and
// show what the commands printed.

import { expect, test } from "vitest";
import { launchApp, type Plan } from "./driver/app.js";

const round = (saw: string, remaining: string, ...steps: unknown[]): Plan => ({ saw, structured: { say: "", steps, remaining } });
const agent = (name: string) => ({ kind: "agent", action: "create", name, engine: "codex", workspace: "Harbour Homes", prompt: `You are the ${name}.` });
const skill = (name: string, who: string) => ({ kind: "skill", action: "create", name, description: name, prompt: "Read CLAUDE.md first.", agents: [who] });
const open = (engine: string) => ({ kind: "start", engine, workspace: "Harbour Homes", inPlace: true, prompt: "Review the site." });
const REPORT = "Your team is ready: Head of Design owns the look and Marketing Lead owns the words. Both are open and working.";

interface View {
  thinking: boolean;
  turns: Array<{ from: string; text: string; plan?: string }>;
}

test("a request with several parts is carried out to the end", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "never" } },
    standins: {
      claude: {
        // The rounds after the first are told apart by what VibeForge sends back: the look, what was left to do, and that all is done.
        plans: [
          round(
            "A real-estate website",
            "open both agents",
            agent("Head of Design"),
            agent("Marketing Lead"),
            skill("harbour-design", "Head of Design"),
            skill("harbour-marketing", "Marketing Lead"),
          ),
          round("You said this was still to do: open both agents", "", open("Head of Design"), open("Marketing Lead")),
          { saw: "Those steps have run", structured: { say: REPORT, steps: [], remaining: "" } },
          {
            match: "Build me a team",
            structured: { say: "", steps: [{ kind: "command", workspace: "Harbour Homes", prompt: "ls -A; echo ----; cat CLAUDE.md | head -150" }], remaining: "make the agents and open them" },
          },
        ],
      },
      codex: { live: { look: "codex" } },
    },
  });
  await app.call("workspaces.add", app.repo("Harbour Homes", { "CLAUDE.md": "# Harbour Homes\nA real-estate website.\n" }));
  await app.go("Viby");
  await app.call("orchestrator.ask", "Build me a team for Harbour Homes with their own skills, open them, and let me know");

  await app.waitFor(async () => (await app.text(".viby-view")).includes(REPORT), { what: "Viby's report on the whole job", timeoutMs: 40_000 });
  const view = await app.call<View>("orchestrator.get");
  expect(view.turns.filter((turn) => turn.from === "you")).toHaveLength(1);
  const agents = await app.call<Array<{ name: string; skills: string[] }>>("agents.list");
  expect(agents.map(({ name, skills }) => [name, skills.length]).sort()).toEqual([
    ["Head of Design", 1],
    ["Marketing Lead", 1],
  ]);
  expect(await app.call<unknown[]>("live.list")).toHaveLength(2);
  const shown = await app.text(".viby-view");
  expect(shown).not.toMatch(/\[cmd-|exit 0|Verified:/);
}, 90_000);
