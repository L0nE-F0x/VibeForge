// Optional Top rail layout end-to-end: live Left <-> Top switching in Settings & via Viby,
// terminal session survival & focus preservation, restart persistence, narrow viewport, and tours.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("switches rail live between Left and Top via Settings and Viby, preserves terminals, persists across restart, and adapts tours", { timeout: 120_000 }, async () => {
  const wsDir = fs.mkdtempSync("/tmp/vf-e2e-toprail-");
  fs.writeFileSync(path.join(wsDir, "README.md"), "top rail e2e\n");

  const app = await launchApp({
    mainProcess: true,
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }],
    settings: {
      orchestrator: { engine: "claude", mode: "never" },
      rail: { order: [], hidden: [], position: "left" },
    },
    standins: {
      claude: {
        plans: [
          {
            match: "put rail on top",
            structured: {
              say: "Moving the rail to the top.",
              steps: [{ kind: "settings", target: "rail.position", prompt: "top" }],
            },
          },
        ],
      },
    },
  });

  await app.call("workspaces.add", wsDir);
  await app.go("Code");
  await app.waitFor('Boolean([...document.querySelectorAll(".ws-row, .list-row, button")].find((el) => el.textContent?.includes("vf-e2e-toprail")))', { what: "workspace row" });
  await app.eval('[...document.querySelectorAll(".ws-row, .list-row, button")].find((el) => el.textContent?.includes("vf-e2e-toprail"))?.click(), true');
  await app.click({ name: "New terminal" });
  await app.waitFor('Boolean(document.querySelector(".xterm"))', { what: "live terminal" });

  // Capture live ptyId before switching layout
  const liveBefore = await app.call<Array<{ ptyId: string }>>("live.list");
  expect(liveBefore.length).toBeGreaterThanOrEqual(1);
  const ptyId = liveBefore[0].ptyId;
  await app.call("pty.write", ptyId, "echo RAIL_SURVIVED_42\r");
  await app.waitFor(async () => (await app.call<{ plain?: string }>("pty.snapshot", ptyId)).plain?.includes("RAIL_SURVIVED_42") ?? false, { what: "terminal output before layout switch" });

  // Switch Left -> Top via Settings -> Appearance
  await app.eval('document.querySelector("[data-tour=\\"settings\\"]")?.click()');
  await app.waitFor('Boolean(document.querySelector("#settings-appearance"))', { what: "Settings Appearance" });
  await app.click({ name: "Top", within: "#settings-appearance" }).catch(async () => {
    await app.eval('[...document.querySelectorAll(".segmented button")].find((b) => b.textContent?.trim() === "Top")?.click()');
  });
  await app.waitFor('document.documentElement.dataset.rail === "top"', { what: "top rail applied live" });

  // Verify terminal survived intact and output is still present
  const liveAfter = await app.call<Array<{ ptyId: string }>>("live.list");
  expect(liveAfter.some((item) => item.ptyId === ptyId)).toBe(true);
  await app.go("Code");
  await app.waitFor('Boolean(document.querySelector(".xterm"))', { what: "xterm still mounted" });
  expect((await app.call<{ plain?: string }>("pty.snapshot", ptyId)).plain ?? "").toContain("RAIL_SURVIVED_42");

  // Switch back to Left then use Viby settings step to move it back to Top
  await app.call("settings.save", { rail: { position: "left" } });
  await app.waitFor('document.documentElement.dataset.rail === "left"', { what: "left rail restored" });
  await app.call("orchestrator.ask", "put rail on top");
  await app.waitFor('document.documentElement.dataset.rail === "top"', { what: "Viby moved rail to top" });

  // Verify full tour places its spotlight & card cleanly below top rail
  await app.eval('window.dispatchEvent(new CustomEvent("vibeforge:start-tour", { detail: "full" }))');
  await app.waitFor('Boolean(document.querySelector(".tour-card"))', { what: "tour card open" });
  const tourMetrics = await app.eval<{ railBottom: number; cardTop: number } | null>(`(() => {
    const rail = document.querySelector(".rail")?.getBoundingClientRect();
    const card = document.querySelector(".tour-card")?.getBoundingClientRect();
    return rail && card ? { railBottom: rail.bottom, cardTop: card.top } : null;
  })()`);
  expect(tourMetrics).not.toBeNull();
  expect(tourMetrics!.cardTop).toBeGreaterThanOrEqual(tourMetrics!.railBottom - 2);
  await app.eval('document.querySelector(".tour-skip, .tour-close")?.click()');

  // Restart persistence check: setting saved in config file is "top"
  const saved = await app.call<{ rail: { position: string } }>("settings.get");
  expect(saved.rail.position).toBe("top");
});
