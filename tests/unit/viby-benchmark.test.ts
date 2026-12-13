import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as vcs from "../../src/core/vcs.js";
import { ocrLabels, uniqueLabel } from "../../src/core/computer-vision.js";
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
