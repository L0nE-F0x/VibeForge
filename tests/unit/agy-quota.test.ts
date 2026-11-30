import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAgyQuota } from "../../src/core/agy-quota.js";
import { codexReading } from "../../src/core/plans.js";
import { setup } from "./fixtures/service-harness.js";

const NOW = Date.parse("2026-11-30T02:07:00Z");

// Antigravity CLI 1.5.20's /usage, as a VibeForge terminal showed it on 2026-11-30 (account left out).
const SCREEN = `  Models & Quota

  Account: someone@example.com

GEMINI MODELS
  Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Orchestrator

  Weekly Limit Remaining
[████████████████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 32.82%
Refreshes in 3d 4h 55m

  Five Hour Limit Remaining
[██████████████████████████████████████████████████] 100.00%
Quota available


CLAUDE AND GPT MODELS
  Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B

  Weekly Limit Remaining
[██████████████████████████████████████████████████] 100.00%
Quota available

  Five Hour Limit Remaining
[████████████████████████████████████████░░░░░░░░░░] 80.00%
Refreshes in 2h 10m


  │Within each group, models share a weekly limit and a 5-hour limit.
  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close
  auto · Gemini 4 Neon · xhigh`;

const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe("Gemini's limits from Antigravity's own /usage screen", () => {
  it("reads each window's remaining share and refresh time as the card's used windows", () => {
    expect(parseAgyQuota(SCREEN, NOW)).toEqual([
      { windowMinutes: 10080, usedPercent: 67.18, resetsAt: at(3 * 1440 + 4 * 60 + 55) },
      { windowMinutes: 300, usedPercent: 0, resetsAt: null },
      // Claude and GPT models show once some is used, under their own name.
      { windowMinutes: 300, usedPercent: 20, resetsAt: at(130), name: "Claude & GPT 5-hour" },
    ]);
    const reading = codexReading(parseAgyQuota(SCREEN, NOW)!);
    expect(reading?.windows.map((window) => [window.name, window.percent])).toEqual([
      ["5-hour", 0],
      ["7-day", 67.18],
      ["Claude & GPT 5-hour", 20],
    ]);
    expect(reading).toMatchObject({ percent: 67.18, limiter: "7-day" });
    expect(parseAgyQuota("Gemini 4 Neon · xhigh\n> ", NOW)).toBeNull();
    // Drawn twice (as a terminal's scrollback keeps it): the newer copy, once.
    expect(parseAgyQuota(`${SCREEN.replace("32.82%", "50.00%")}\n${SCREEN}`, NOW)?.map((limit) => limit.usedPercent)).toEqual([67.18, 0, 20]);
  });

  it("keeps the reading when an Antigravity terminal goes quiet on it, and nothing from other CLIs", async () => {
    let now = NOW;
    const ctx = setup({ now: () => new Date(now) });
    const rows = JSON.parse(fs.readFileSync(path.join(ctx.configRoot, "engines.json"), "utf8"));
    rows.engines.push({ id: "agy", label: "Antigravity CLI", bin: "argy", args: [] });
    fs.writeFileSync(path.join(ctx.configRoot, "engines.json"), JSON.stringify(rows));
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const google = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "agy" });
    const other = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "pasty" });
    let screen = SCREEN;
    ctx.host.screen = async () => screen;
    const quiet = async (ptyId: string) => {
      ctx.svc.onPtyActivity(ptyId, true);
      ctx.svc.onPtyActivity(ptyId, false);
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    // Another CLI showing the same text is not Antigravity's quota.
    await quiet(other.ptyId);
    expect(ctx.svc.antigravityQuota()).toBeNull();

    await quiet(google.ptyId);
    expect(ctx.svc.antigravityQuota()).toMatchObject({ at: new Date(NOW).toISOString(), limits: [{ usedPercent: 67.18 }, { usedPercent: 0 }, { usedPercent: 20 }] });

    // The view left open: the same numbers later keep the first reading and its refresh times.
    now += 30 * 60_000;
    await quiet(google.ptyId);
    expect(ctx.svc.antigravityQuota()?.at).toBe(new Date(NOW).toISOString());

    // A new /usage with new numbers replaces it, and it survives a restart.
    screen = SCREEN.replace("32.82%", "30.00%");
    await quiet(google.ptyId);
    expect(ctx.svc.antigravityQuota()?.at).toBe(new Date(now).toISOString());
    expect(ctx.svc.antigravityQuota()?.limits[0].usedPercent).toBe(70);
    const saved = JSON.parse(fs.readFileSync(path.join(ctx.dataRoot, "agy-quota.json"), "utf8"));
    expect(saved.limits[0].usedPercent).toBe(70);

    // With usage off, nothing is read.
    ctx.svc.saveSettings({ usage: false });
    screen = SCREEN.replace("32.82%", "10.00%");
    await quiet(google.ptyId);
    expect(ctx.svc.antigravityQuota()?.limits[0].usedPercent).toBe(70);
    ctx.svc.close();
  });
});
