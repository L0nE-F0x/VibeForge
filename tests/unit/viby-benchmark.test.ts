import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CALL_SILENCE_MS, Segmenter } from "../../src/core/call.js";
import { type DesktopWindowInfo, matchDesktopWindow } from "../../src/core/computer-use.js";
import { ocrLabels, preprocessPpmForOcr, scaleVisibleLabels, uniqueLabel, type VisibleLabel } from "../../src/core/computer-vision.js";
import { orchestratorRules, readBrainOutput } from "../../src/core/orchestrator.js";
import { VAD_FRAME_BYTES, VAD_FRAME_MS, type SpeechDetector } from "../../src/core/vad.js";
import * as vcs from "../../src/core/vcs.js";
import { fuzzyMatchName } from "../../src/shared/orchestrator-fuzzy.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import type { PlanContext } from "../../src/shared/orchestrator.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

// Optional local integration exercise. Both modes read the same generated panel, never a live display.
if (process.env.VIBY_OCR_BENCH === "1") {
  it("compares plain OCR and positioned text on a synthetic notes window", () => {
    const png = path.join(tempDir(), "notes.png");
    execFileSync("magick", [
      "-size", "1920x1080", "xc:white", "-fill", "black", "-font", "DejaVu-Sans", "-pointsize", "26",
      "-annotate", "+50+60", "My notes", "-annotate", "+760+60", "Documents", "-annotate", "+55+250", "Today",
      "-annotate", "+750+430", "Planning for Monday", "-annotate", "+600+730", "Add reminder",
      "-annotate", "+1420+945", "Save draft", "-annotate", "+1720+945", "Publish", png,
    ]);
    const times: number[][] = [[], []];
    let plain = "";
    for (let n = 0; n < 5; n++) {
      for (const mode of [n % 2, 1 - n % 2]) {
        const start = performance.now();
        const output = execFileSync("tesseract", [png, "stdout", "--oem", "1", "-l", "eng", ...(mode ? ["--psm", "11", "tsv"] : [])], { encoding: "utf8" });
        const items = mode ? ocrLabels(output, 1920, 1080) : [];
        times[mode].push(Math.round(performance.now() - start));
        if (!mode) plain = output.trim().split("\n").at(-1)!;
        else {
          expect(uniqueLabel(items, "Save draft").x).toBeLessThan(1600);
          expect(uniqueLabel(items, "Publish").x).toBeGreaterThan(1700);
        }
      }
    }
    console.log({ lastPlainLine: plain, medianMsPlainThenPositioned: times.map(t => t.sort((a, b) => a - b)[2]) });
  }, 30_000);
}

// Opt in to wall-clock comparisons. No real planner, desktop calls or private workspace data.
it("measures the request paths with 16 workspaces", async () => {
  const { svc, configRoot, place, host } = setup();
  const file = path.join(configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  rows.engines.push({ id: "codex", label: "Codex", bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(rows));
  svc.saveSettings({ orchestrator: { engine: "codex", mode: "go", model: "", projectsFolder: "" } });
  for (let i = 0; i < 16; i++) {
    const dir = path.join(place, "project-" + i);
    fs.mkdirSync(dir);
    svc.addWorkspace(dir);
  }
  host.show = () => {};
  const git = vi.spyOn(vcs, "isGitRepo");
  let calls = 0;
  svc.orchestrator.runner = async () => {
    calls++;
    return { code: 0, stdout: JSON.stringify({ say: "OK.", steps: [] }), stderr: "", timedOut: false };
  };
  const profile = Boolean(process.env.VIBY_BENCH);
  const count = profile ? 10 : 2;
  for (const phrase of ["open tasks", "How should we split this work?", "list my workspaces", "what's running?", "start Codex in project-3", "add a task called Update documentation"]) {
    const samples: number[] = [];
    git.mockClear();
    calls = 0;
    for (let i = 0; i < count; i++) {
      const start = performance.now();
      if (!(await svc.orchestratorQuickAct(phrase)).handled) await svc.orchestratorAsk(phrase);
      await until(() => !svc.orchestratorView().turns.some(t => t.plan === "running"));
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    if (profile) console.log(phrase, { medianMs: +samples[5].toFixed(2), git: git.mock.calls.length, calls });
    else {
      const needsPlanner = phrase.startsWith("How");
      expect(calls, phrase).toBe(needsPlanner ? count : 0);
      expect(git.mock.calls.length, phrase).toBe(needsPlanner ? 16 : 0);
    }
  }
  git.mockRestore();
});

it("refreshes a busy conversation list without reparsing every archived transcript", () => {
  const { svc, dataRoot } = setup();
  const dir = path.join(dataRoot, "orchestrator", "threads");
  fs.mkdirSync(dir, { recursive: true });
  const profile = Boolean(process.env.VIBY_BENCH);
  const count = profile ? 49 : 3;
  const turns = Array.from({ length: profile ? 200 : 3 }, (_, i) => ({ id: String(i), from: "you", text: "x".repeat(500) }));
  const file = (id: string) => path.join(dir, id + ".json");
  const save = (id: string, title: string) => fs.writeFileSync(file(id), JSON.stringify({ id, title, turns, updatedAt: "2026-01-01" }));
  for (let i = 0; i < count; ++i) save(String(i), "Thread " + i);
  const read = vi.spyOn(fs, "readFileSync");
  const samples: number[] = [];
  for (let i = 0; i < (profile ? 10 : 2); ++i) {
    const start = performance.now();
    const threads = svc.orchestratorView().threads;
    samples.push(performance.now() - start);
    expect(threads).toHaveLength(count);
  }
  const reads = read.mock.calls.filter(([name]) => String(name).startsWith(dir)).length;
  read.mockRestore();
  if (profile) console.log("list archived threads", { medianMs: +samples.sort((a,b) => a-b)[5].toFixed(2), reads });
  else expect(reads).toBe(count);
  save("0", "New title");
  fs.unlinkSync(file("1"));
  const refreshed = svc.orchestratorView().threads!;
  expect(refreshed.find(t => t.id === "0")?.title).toBe("New title");
  expect(refreshed.some(t => t.id === "1")).toBe(false);
});

const medianOf = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

// (a) Dark-mode & small-font OCR benchmark: raw PNG vs preprocessPpmForOcr (grayscale + dark auto-invert + 2x upscale) + tesseract stdin.
if (process.env.VIBY_OCR_BENCH === "1") {
  it("benchmarks dark-mode small-font OCR: raw PNG vs preprocessPpmForOcr + tesseract stdin", () => {
    const dir = tempDir();
    const png = path.join(dir, "dark-omarchy.png");
    const ppm = path.join(dir, "dark-omarchy.ppm");
    const drawArgs = [
      "-size", "820x520", "xc:#181825",
      "-fill", "#89b4fa", "-font", "DejaVu-Sans", "-pointsize", "10",
      "-annotate", "+24+24", "File  Edit  View  Run  Deploy",
      "-fill", "#cdd6f4", "-pointsize", "13",
      "-annotate", "+24+95", "Workspace Settings",
      "-annotate", "+24+145", "Run tests",
      "-annotate", "+24+195", "Inspect logs",
      "-annotate", "+24+265", "Save draft",
      "-annotate", "+180+265", "Publish",
      "-fill", "#9399b2", "-pointsize", "11",
      "-annotate", "+560+475", "Cancel",
      "-annotate", "+680+475", "Confirm",
    ];
    execFileSync("magick", [...drawArgs, png]);
    execFileSync("magick", [...drawArgs, "-depth", "8", "ppm:" + ppm]);
    const ppmBuf = fs.readFileSync(ppm);
    const targets = ["File", "Edit", "View", "Run", "Deploy", "Workspace Settings", "Run tests", "Save draft", "Publish", "Cancel", "Confirm"];

    const countFound = (items: VisibleLabel[]) => {
      let found = 0;
      for (const label of targets) {
        try {
          uniqueLabel(items, label);
          found += 1;
        } catch {
          /* not found */
        }
      }
      return found;
    };

    const times: [number[], number[]] = [[], []];
    let rawFound = 0;
    let preFound = 0;
    let preMeta = { inverted: false, scaleFactor: 1 };

    for (let n = 0; n < 5; n += 1) {
      for (const mode of [n % 2, 1 - (n % 2)]) {
        const start = performance.now();
        if (mode === 0) {
          const tsv = execFileSync("tesseract", [png, "stdout", "--oem", "1", "-l", "eng", "--psm", "11", "tsv"], { encoding: "utf8" });
          const items = ocrLabels(tsv, 820, 520);
          times[0].push(Math.round(performance.now() - start));
          rawFound = countFound(items);
        } else {
          const pre = preprocessPpmForOcr(ppmBuf);
          expect(pre).not.toBeNull();
          preMeta = { inverted: pre!.inverted, scaleFactor: pre!.scaleFactor };
          const tsv = execFileSync("tesseract", ["stdin", "stdout", "--oem", "1", "-l", "eng", "--psm", "11", "tsv"], {
            input: pre!.pgm,
            encoding: "utf8",
            env: { ...process.env, OMP_THREAD_LIMIT: "1" },
          });
          const items = scaleVisibleLabels(ocrLabels(tsv, pre!.width, pre!.height), 1 / pre!.scaleFactor);
          times[1].push(Math.round(performance.now() - start));
          preFound = countFound(items);
          expect(uniqueLabel(items, "Save draft").x).toBeLessThan(180);
          expect(uniqueLabel(items, "Publish").x).toBeGreaterThan(160);
          expect(uniqueLabel(items, "Confirm").x).toBeGreaterThan(650);
        }
      }
    }

    expect(preMeta.inverted).toBe(true);
    expect(preMeta.scaleFactor).toBe(2);
    expect(preFound).toBeGreaterThanOrEqual(rawFound);
    expect(preFound).toBeGreaterThanOrEqual(targets.length - 1);
    console.log("dark-mode small-font OCR", {
      rawFound,
      preprocessedFound: preFound,
      totalTargets: targets.length,
      inverted: preMeta.inverted,
      scaleFactor: preMeta.scaleFactor,
      medianMsRawThenPreprocessed: [medianOf(times[0]), medianOf(times[1])],
    });
  }, 30_000);
}

// (b) Computer-use targeting & Hyprland window matching benchmark over 100+ labels and 32 clients.
it("benchmarks computer-use label disambiguation (100+ items) and desktop window matching (32 clients)", () => {
  const profile = Boolean(process.env.VIBY_BENCH);
  const items: VisibleLabel[] = [];
  // Tight toolbar with word spans so extractToolbarSubSpans is exercised.
  items.push({
    label: "File Edit View Tools Help",
    x: 200,
    y: 22,
    w: 320,
    h: 18,
    left: 40,
    top: 13,
    confidence: 95,
    spans: [
      { text: "File", x: 56, y: 22, w: 32, h: 18, left: 40, top: 13, confidence: 96 },
      { text: "Edit", x: 108, y: 22, w: 34, h: 18, left: 91, top: 13, confidence: 95 },
      { text: "View", x: 164, y: 22, w: 38, h: 18, left: 145, top: 13, confidence: 94 },
      { text: "Tools", x: 226, y: 22, w: 46, h: 18, left: 203, top: 13, confidence: 96 },
      { text: "Help", x: 292, y: 22, w: 40, h: 18, left: 272, top: 13, confidence: 95 },
    ],
  });
  // Duplicate buttons at distinct rows & anchors for #N, nth, near, and pos disambiguation.
  const savePositions = [
    { x: 300, y: 120 },
    { x: 300, y: 260 },
    { x: 300, y: 400 },
    { x: 300, y: 540 },
  ];
  for (const p of savePositions) {
    items.push({ label: "Save", x: p.x, y: p.y, w: 64, h: 24, confidence: 94 });
  }
  const rows = [
    { anchor: "Row Alpha", y: 180 },
    { anchor: "Row Beta", y: 320 },
    { anchor: "Row Gamma", y: 460 },
  ];
  for (const r of rows) {
    items.push({ label: r.anchor, x: 120, y: r.y, w: 120, h: 20, confidence: 96 });
    items.push({ label: "Delete", x: 520, y: r.y, w: 68, h: 24, confidence: 95 });
  }
  items.push({ label: "✓ Apply changes", x: 820, y: 620, w: 140, h: 24, confidence: 93 });
  items.push({ label: "Pub1ish", x: 980, y: 620, w: 72, h: 24, confidence: 91 });
  // Pad to 120 total visible UI labels.
  for (let i = items.length; i < 120; i += 1) {
    items.push({ label: `Panel Control ${i}`, x: 100 + (i % 8) * 180, y: 80 + Math.floor(i / 8) * 44, w: 120, h: 20, confidence: 92 });
  }

  const labelChecks: Array<() => boolean> = [
    () => uniqueLabel(items, "Save#2").y === 260,
    () => uniqueLabel(items, "Save#last").y === 540,
    () => uniqueLabel(items, "Save", { nth: 3 }).y === 400,
    () => uniqueLabel(items, "Save", { pos: "top" }).y === 120,
    () => uniqueLabel(items, "Save", { pos: "bottom" }).y === 540,
    () => uniqueLabel(items, "Delete", { near: "Row Beta" }).y === 320,
    () => uniqueLabel(items, "Delete", { near: "Row Gamma" }).y === 460,
    () => uniqueLabel(items, "Edit").x === 108,
    () => uniqueLabel(items, "Tools").x === 226,
    () => uniqueLabel(items, "Apply changes").x === 820,
    () => uniqueLabel(items, "Publish").x === 980,
    () => uniqueLabel(items, "Panel Control 99").label === "Panel Control 99",
  ];

  const windows: DesktopWindowInfo[] = [
    { address: "0x1001", class: "com.mitchellh.ghostty", title: "ghostty — zsh", workspace: "1", at: [0, 0], size: [960, 1080], focused: false },
    { address: "0x1002", class: "chrome-github.com__-Default", title: "Pull Requests · GitHub", workspace: "2", at: [0, 0], size: [1920, 1080], focused: false },
    { address: "0x1003", class: "org.mozilla.firefox", title: "VibeForge Docs — Mozilla Firefox", workspace: "2", at: [0, 0], size: [1920, 1080], focused: false },
    { address: "0x1004", class: "vibeforge", title: "VibeForge", workspace: "1", at: [960, 0], size: [960, 1080], focused: true },
    { address: "0x1005", class: "obsidian", title: "Architecture Notes - Obsidian", workspace: "3", at: [0, 0], size: [1920, 1080], focused: false, hidden: true },
    { address: "0x1006", class: "obsidian", title: "Architecture Notes - Obsidian", workspace: "4", at: [0, 0], size: [1920, 1080], focused: false, hidden: false },
  ];
  for (let i = windows.length; i < 32; i += 1) {
    windows.push({
      address: `0x${(0x2000 + i).toString(16)}`,
      class: `app-worker-${i}`,
      title: `Workspace Tool ${i}`,
      workspace: String((i % 8) + 1),
      at: [0, 0],
      size: [1280, 720],
      focused: false,
    });
  }

  const windowChecks: Array<[string, string]> = [
    ["0x1001", "0x1001"],
    ["ghostty", "0x1001"],
    ["github.com", "0x1002"],
    ["firefox", "0x1003"],
    ["VibeForje", "0x1004"],
    ["obsidian", "0x1006"],
    ["Workspace Tool 27", `0x${(0x2000 + 27).toString(16)}`],
  ];

  const rounds = profile ? 50 : 5;
  const labelTimes: number[] = [];
  const windowTimes: number[] = [];
  for (let r = 0; r < rounds; r += 1) {
    const t0 = performance.now();
    for (const check of labelChecks) expect(check()).toBe(true);
    labelTimes.push(performance.now() - t0);

    const t1 = performance.now();
    for (const [query, expectedAddr] of windowChecks) {
      expect(matchDesktopWindow(query, windows)?.address, query).toBe(expectedAddr);
    }
    windowTimes.push(performance.now() - t1);
  }

  if (profile) {
    console.log("computer-use targeting & windows", {
      elements: items.length,
      labelQueries: labelChecks.length,
      labelAccuracy: 1,
      labelMedianMs: +medianOf(labelTimes).toFixed(3),
      clients: windows.length,
      windowQueries: windowChecks.length,
      windowAccuracy: 1,
      windowMedianMs: +medianOf(windowTimes).toFixed(3),
    });
  }
});

// (c) Fuzzy matching & 0ms local reflex benchmark over 32 entities, asserting 0% false positives on negations/hypotheticals.
it("benchmarks fuzzy matching & 0ms local reflexes with 0% false positives on negations and hypotheticals", () => {
  const profile = Boolean(process.env.VIBY_BENCH);
  const workspaces = Array.from({ length: 32 }, (_, i) => ({
    id: i === 0 ? "ws-vibeforge" : `ws-${i}`,
    name: i === 0 ? "VibeForge" : `project-${i}`,
    folder: `/tmp/project-${i}`,
    git: true,
  }));
  const context: PlanContext = {
    workspaces,
    engines: [
      { id: "claude", label: "Claude Code", available: true },
      { id: "codex", label: "Codex", available: true },
      { id: "grok", label: "Grok", available: true },
      { id: "antigravity", label: "Antigravity", available: true },
      { id: "opencode", label: "OpenCode", available: true },
      { id: "kimi", label: "Kimi", available: true },
    ],
    running: [
      { id: "pty-1", engine: "Codex", workspace: "project-3", folder: "/tmp/project-3", working: true, orchestrated: true },
      { id: "pty-2", engine: "Claude Code", workspace: "VibeForge", folder: "/tmp/project-0", working: false, waiting: "Trust this folder?", orchestrated: true },
    ],
    copies: [{ id: "cp-1", name: "fix-auth", workspace: "VibeForge", branch: "viby/fix-auth" }],
    agents: [
      { id: "ag-1", name: "Reviewer", engine: "claude" },
      { id: "ag-2", name: "Builder", engine: "codex" },
    ],
    tasks: [{ id: "t-1", title: "Ship release", status: "todo" }],
    routines: [{ id: "rt-1", name: "nightly-check", schedule: "0 2 * * *", enabled: true }],
    skills: [{ id: "sk-1", name: "code-review" }],
    settings: {
      app: {
        theme: "omarchy",
        availableThemes: ["omarchy", "catppuccin", "tokyo-night", "gruvbox"],
      },
    } as PlanContext["settings"],
  };

  const positiveCorpus: Array<{ phrase: string; expectKind: "answer" | "steps" | "plan-go" | "new-thread" }> = [
    // Natural commands
    { phrase: "open tasks", expectKind: "steps" },
    { phrase: "show settings", expectKind: "steps" },
    { phrase: "list my workspaces", expectKind: "answer" },
    { phrase: "what's running?", expectKind: "answer" },
    { phrase: "who's working?", expectKind: "answer" },
    { phrase: "start Codex in project-3", expectKind: "steps" },
    { phrase: "add a task called Update documentation", expectKind: "steps" },
    { phrase: "pause routine nightly-check", expectKind: "steps" },
    { phrase: "undo", expectKind: "steps" },
    { phrase: "mark all runs reviewed", expectKind: "steps" },
    { phrase: "/diagnostics", expectKind: "steps" },
    { phrase: "switch theme to omarchy", expectKind: "steps" },
    { phrase: "remember always run vitest before merging", expectKind: "steps" },
    // STT-corrupted / phonetic / alias phrases
    { phrase: "start clawd in project-3", expectKind: "steps" },
    { phrase: "start codecs in project-5", expectKind: "steps" },
    { phrase: "open vibeforje", expectKind: "steps" },
    { phrase: "switch to omachi workspace 2", expectKind: "steps" },
    // Polite wrappers
    { phrase: "can you open tasks?", expectKind: "steps" },
    { phrase: "could you show settings?", expectKind: "steps" },
    { phrase: "would you please pause routine nightly-check?", expectKind: "steps" },
    { phrase: "can you start Codex in project-3?", expectKind: "steps" },
    // Direct scoped computer-use reflexes
    { phrase: "focus Firefox window", expectKind: "steps" },
    { phrase: "click Save draft in the Notes window", expectKind: "steps" },
    { phrase: "click the second Delete in the browser dock", expectKind: "steps" },
    { phrase: "scroll down 5 in the browser dock", expectKind: "steps" },
    { phrase: "press ctrl+s in the Notes window", expectKind: "steps" },
    { phrase: 'type "hello" into Search in the browser dock and press enter', expectKind: "steps" },
    { phrase: "move Firefox window to workspace 3", expectKind: "steps" },
    { phrase: "list open windows", expectKind: "steps" },
  ];

  const negativeCorpus: string[] = [
    // Negations
    "don't open tasks",
    "do not stop Codex",
    "never undo my changes",
    "please don't pause routine nightly-check",
    // Hypotheticals & questions
    "what if we open tasks?",
    "should I pause routine nightly-check?",
    "why did Codex fail in project-3?",
    "How should we split this work?",
    // Unscoped / compound & conditional
    "click Save draft",
    "open tasks and then start Codex in project-3",
    "if the tests fail, stop Codex",
    "remember to check why the build failed and fix it",
    "click Save draft in the Notes window and then close Firefox",
  ];

  const fuzzyQueries: Array<[string, string]> = [
    ["vibeforje", "VibeForge"],
    ["Vibe Forje", "VibeForge"],
    ["project 17", "project-17"],
    ["clawd", "Claude Code"],
    ["codecs", "Codex"],
    ["grock", "Grok"],
    ["antigrav", "Antigravity"],
  ];

  const rounds = profile ? 40 : 4;
  const reflexTimes: number[] = [];
  const fuzzyTimes: number[] = [];
  let hits = 0;
  let falsePositives = 0;

  for (let r = 0; r < rounds; r += 1) {
    hits = 0;
    falsePositives = 0;
    const t0 = performance.now();
    for (const item of positiveCorpus) {
      const res = resolveLocalReflex(item.phrase, context);
      expect(res, item.phrase).not.toBeNull();
      expect(res?.kind, item.phrase).toBe(item.expectKind);
      if (res) hits += 1;
    }
    for (const phrase of negativeCorpus) {
      const res = resolveLocalReflex(phrase, context);
      if (res !== null) falsePositives += 1;
      expect(res, `false positive on "${phrase}"`).toBeNull();
    }
    reflexTimes.push(performance.now() - t0);

    const t1 = performance.now();
    for (const [q, expected] of fuzzyQueries) {
      const ws = fuzzyMatchName(q, context.workspaces, (w) => [w.id, w.name], true);
      const eng = fuzzyMatchName(q, context.engines, (e) => [e.id, e.label], true, { engineAliases: true });
      const matched = ws?.name ?? eng?.label ?? null;
      expect(matched, q).toBe(expected);
    }
    fuzzyTimes.push(performance.now() - t1);
  }

  expect(hits).toBe(positiveCorpus.length);
  expect(falsePositives).toBe(0);
  if (profile) {
    console.log("fuzzy & 0ms local reflex", {
      positiveCorpus: positiveCorpus.length,
      negativeCorpus: negativeCorpus.length,
      hitRate: +(hits / positiveCorpus.length).toFixed(3),
      falsePositives,
      reflexCorpusMedianMs: +medianOf(reflexTimes).toFixed(3),
      perPhraseMedianMs: +(medianOf(reflexTimes) / (positiveCorpus.length + negativeCorpus.length)).toFixed(4),
      fuzzyMedianMs: +medianOf(fuzzyTimes).toFixed(3),
    });
  }
});

// (d) JSON repair & normalization benchmark across noisy, fenced, aliased, and truncated LLM outputs.
it("benchmarks JSON repair & plan normalization and safely rejects truncated partial steps", () => {
  const profile = Boolean(process.env.VIBY_BENCH);
  const repairableCases: Array<{ name: string; raw: string; expectSay: string; expectSteps: number }> = [
    {
      name: "clean-json",
      raw: JSON.stringify({ say: "Opening tasks.", steps: [{ kind: "show", target: "tasks" }] }),
      expectSay: "Opening tasks.",
      expectSteps: 1,
    },
    {
      name: "fenced-markdown",
      raw: 'Sure, here is the plan:\n```json\n{"say":"Starting Codex.","steps":[{"kind":"start","engine":"codex","workspace":"project-1"}]}\n```\n',
      expectSay: "Starting Codex.",
      expectSteps: 1,
    },
    {
      name: "nested-backticks",
      raw: '```json\n{"say":"Sending snippet.","steps":[{"kind":"tell","target":"pty-1","prompt":"Fix this:\\n```ts\\nconst x = 1;\\n```"}]}\n```',
      expectSay: "Sending snippet.",
      expectSteps: 1,
    },
    {
      name: "think-tags",
      raw: '<think>Let me check the workspace list first. {"noise": true}</think>\n{"say":"Checking status.","steps":[{"kind":"inspect","action":"diagnostics"}]}',
      expectSay: "Checking status.",
      expectSteps: 1,
    },
    {
      name: "aliased-fields",
      raw: '{"message":"Running tests.","actions":[{"type":"start","cli":"codex","project":"project-2","inPlace":"false"}]}',
      expectSay: "Running tests.",
      expectSteps: 1,
    },
    {
      name: "trailing-commas-and-jsonc",
      raw: `{
        // reply to user
        "say": "All set.",
        /* single step */
        "steps": [
          { "kind": "show", "target": "settings", },
        ],
      }`,
      expectSay: "All set.",
      expectSteps: 1,
    },
    {
      name: "invalid-escape-and-control-char",
      raw: '{"say":"It\\\'s ready.\\nNext line","steps":[]}',
      expectSay: "It's ready.\nNext line",
      expectSteps: 0,
    },
    {
      name: "truncated-empty-steps",
      raw: '{"say":"No actions needed.","steps":[',
      expectSay: "No actions needed.",
      expectSteps: 0,
    },
  ];

  const rejectedTruncatedCases: Array<{ name: string; raw: string }> = [
    {
      name: "truncated-partial-step",
      raw: '{"say":"Starting Codex.","steps":[{"kind":"start","workspace":"project-1"',
    },
    {
      name: "truncated-open-steps-after-one",
      raw: '{"say":"Running two steps.","steps":[{"kind":"show","target":"tasks"},{"kind":"delete","target":"t-1"',
    },
  ];

  const rounds = profile ? 100 : 10;
  const times: number[] = [];
  let recovered = 0;
  let rejected = 0;

  for (let r = 0; r < rounds; r += 1) {
    recovered = 0;
    rejected = 0;
    const start = performance.now();
    for (const tc of repairableCases) {
      const out = readBrainOutput(tc.raw);
      expect(out.plan, tc.name).not.toBeNull();
      expect(out.plan?.say, tc.name).toBe(tc.expectSay);
      expect(out.plan?.steps.length, tc.name).toBe(tc.expectSteps);
      if (out.plan) recovered += 1;
    }
    for (const tc of rejectedTruncatedCases) {
      const out = readBrainOutput(tc.raw);
      expect(out.plan, `must reject ${tc.name}`).toBeNull();
      if (out.plan === null) rejected += 1;
    }
    times.push(performance.now() - start);
  }

  expect(recovered).toBe(repairableCases.length);
  expect(rejected).toBe(rejectedTruncatedCases.length);
  if (profile) {
    console.log("JSON repair & normalization", {
      recoverable: repairableCases.length,
      recovered,
      recoveryRate: +(recovered / repairableCases.length).toFixed(3),
      truncatedRejected: `${rejected}/${rejectedTruncatedCases.length}`,
      corpusMedianMs: +medianOf(times).toFixed(3),
    });
  }
});

// (e) Context caching & prompt size + VAD crisp short-command endpointing benchmark.
it("benchmarks cachedContext hot hit vs rebuild, orchestratorRules size, and Segmenter crisp endpointing", async () => {
  const profile = Boolean(process.env.VIBY_BENCH);
  const { svc, place } = setup();
  for (let i = 0; i < 24; i += 1) {
    const dir = path.join(place, `repo-${i}`);
    fs.mkdirSync(dir);
    svc.addWorkspace(dir);
  }
  // Let startup settlement and queued workspace-change microtasks flush before benchmarking cold vs hot cache.
  await svc.whenSettled();
  await Promise.resolve();

  const git = vi.spyOn(vcs, "isGitRepo");
  const coldStart = performance.now();
  const coldCtx = await svc.orchestrator.context(true);
  const coldMs = performance.now() - coldStart;
  const gitCold = git.mock.calls.length;

  git.mockClear();
  const hotTimes: number[] = [];
  const hotRounds = profile ? 50 : 5;
  for (let i = 0; i < hotRounds; i += 1) {
    const t0 = performance.now();
    const hotCtx = await svc.orchestrator.context(false);
    hotTimes.push(performance.now() - t0);
    expect(hotCtx).toBe(coldCtx);
  }
  const gitHot = git.mock.calls.length;
  git.mockRestore();

  expect(gitCold).toBeGreaterThanOrEqual(24);
  expect(gitHot).toBe(0);

  const rules = orchestratorRules(coldCtx);
  const rulesBytes = Buffer.byteLength(rules, "utf8");
  expect(rulesBytes).toBeGreaterThan(500);
  expect(rulesBytes).toBeLessThan(32_000);

  // Deterministic VAD endpointing benchmark for crisp commands ("go", "stop") vs longer sentences & noise blips.
  const silenceFrame = Buffer.alloc(VAD_FRAME_BYTES);
  const measureEndpointMs = (voicedFrames: number, waiting: boolean): number => {
    let idx = 0;
    const detector = {
      probability: () => {
        idx += 1;
        return idx <= voicedFrames ? 0.92 : 0.01;
      },
      reset: () => {
        idx = 0;
      },
    } as unknown as SpeechDetector;
    const seg = new Segmenter({ detector, waiting });
    let quietFrames = 0;
    for (let f = 0; f < voicedFrames; f += 1) {
      expect(seg.push(silenceFrame).utterances).toHaveLength(0);
    }
    for (let q = 1; q <= 40; q += 1) {
      const res = seg.push(silenceFrame);
      quietFrames = q;
      if (res.utterances.length > 0) break;
    }
    return quietFrames * VAD_FRAME_MS;
  };

  const vadGoMs = measureEndpointMs(8, true); // ~256 ms voiced "go" while waiting on plan
  const vadStopMs = measureEndpointMs(8, false); // ~256 ms voiced crisp 1-word "stop"
  const vadLongMs = measureEndpointMs(72, false); // ~2.3 s multi-clause utterance

  // Blip rejection (2 voiced frames = 64 ms < SPEECH_CONFIRM_MS)
  let blipIdx = 0;
  const blipDetector = {
    probability: () => (++blipIdx <= 2 ? 0.9 : 0.01),
    reset: () => {
      blipIdx = 0;
    },
  } as unknown as SpeechDetector;
  const blipSeg = new Segmenter({ detector: blipDetector });
  let blipUtterances = 0;
  for (let i = 0; i < 20; i += 1) {
    blipUtterances += blipSeg.push(silenceFrame).utterances.length;
  }

  expect(vadGoMs).toBeLessThan(CALL_SILENCE_MS);
  expect(vadStopMs).toBeLessThan(CALL_SILENCE_MS);
  expect(vadGoMs).toBeLessThanOrEqual(480);
  expect(vadStopMs).toBeLessThanOrEqual(480);
  expect(vadLongMs).toBeGreaterThanOrEqual(CALL_SILENCE_MS);
  expect(blipUtterances).toBe(0);

  if (profile) {
    console.log("context cache, prompt size & VAD endpointing", {
      workspaces: coldCtx.workspaces.length,
      contextColdMs: +coldMs.toFixed(2),
      contextHotMedianMs: +medianOf(hotTimes).toFixed(4),
      gitProbesCold: gitCold,
      gitProbesHot: gitHot,
      rulesBytes,
      vadGoMs,
      vadStopMs,
      vadLongMs,
      defaultSilenceMs: CALL_SILENCE_MS,
      blipsRejected: blipUtterances === 0,
    });
  }
});
