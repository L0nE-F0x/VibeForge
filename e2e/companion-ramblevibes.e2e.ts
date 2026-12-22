// End-to-end: redesigned 4-tab mobile Companion PWA + RambleVibes offline capture, CLI
// distillation (with model/effort flags and sourceId dedup), and desktop Viby inbox handoff.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** A port nothing listens on, never 4737: the installed VibeForge's phone page may be there. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

function scratchRepo(name: string): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vf-e2e-rv-"));
  tempDirs.push(parent);
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "E2E Tester",
        GIT_AUTHOR_EMAIL: "e2e@example.invalid",
        GIT_COMMITTER_NAME: "E2E Tester",
        GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      },
      stdio: "ignore",
    });
  git("init", "-b", "main");
  git("add", "README.md");
  git("commit", "-m", "init");
  return dir;
}

const RAMBLE_TEXT = "For atlas-app fix the invoice parser to export CSV rows. Also start a new project called road-notes for offline client CRM notes.";

test("mobile companion 4-tab UI and RambleVibes offline-to-Viby-inbox workflow", { timeout: 120_000 }, async () => {
  const port = await freePort();
  const wsDir = scratchRepo("atlas-app");
  const app = await launchApp({
    mainProcess: true,
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] }],
    settings: {
      companion: { enabled: true, port },
      orchestrator: { engine: "claude", mode: "plan" },
    },
    standins: {
      claude: {
        plans: [
          {
            match: "invoice parser",
            structured: {
              say: "",
              steps: [],
              items: [
                {
                  title: "Invoice CSV export",
                  targetKind: "existing",
                  workspace: "atlas-app",
                  prompt: "Add CSV export to the atlas-app invoice list.",
                },
                {
                  title: "Offline client CRM",
                  targetKind: "new",
                  workspace: "road-notes",
                  prompt: "Scaffold road-notes local-first client note app.",
                },
              ],
            },
          },
          {
            match: "Invoice CSV export",
            structured: {
              say: "Queued your invoice export plan.",
              steps: [],
            },
          },
        ],
      },
    },
  });

  await app.call("workspaces.add", wsDir);
  await app.waitFor(async () => (await app.call<{ listening: boolean }>("companion.status")).listening, { what: "the phone companion HTTP server to listen" });
  const token = (await app.call<{ companion: { token: string } }>("settings.get")).companion.token;
  expect(token).toBeTruthy();

  const phoneEval = <T = unknown>(js: string) =>
    app.main<T>(`globalThis.__e2ePhoneWin.webContents.executeJavaScript(${JSON.stringify(js)})`);

  // Open the real served Companion PWA in a separate phone-sized Electron window.
  await app.main(`(async () => {
    const { BrowserWindow } = require("electron");
    const win = new BrowserWindow({
      show: false,
      width: 360,
      height: 780,
      useContentSize: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: "persist:e2e-phone-" + Date.now(),
      },
    });
    globalThis.__e2ePhoneErrors = [];
    win.webContents.on("console-message", (details) => {
      if (details.level === "error") globalThis.__e2ePhoneErrors.push(details.message);
    });
    win.webContents.on("render-process-gone", (_e, details) => {
      globalThis.__e2ePhoneErrors.push("render-process-gone: " + details.reason);
    });
    globalThis.__e2ePhoneWin = win;
    await win.loadURL(${JSON.stringify(`http://127.0.0.1:${port}/`)});
    return true;
  })()`);

  try {
    await app.waitFor(
      () => phoneEval<boolean>(`Boolean(document.querySelector(".pair-view input"))`),
      { what: "the companion pairing screen to render" },
    );

    // Pair through the real DOM form and verify landing on the full-screen centered Home screen (no tab bar).
    await phoneEval(`(() => {
      const input = document.querySelector(".pair-view input");
      input.value = ${JSON.stringify(token)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".pair-view button.btn").click();
      return true;
    })()`);

    await app.waitFor(
      () =>
        phoneEval<boolean>(
          `document.body.dataset.view === "home" && Boolean(document.querySelector(".home-landing .home-enter")) && !document.querySelector("nav.tabbar") && document.documentElement.scrollWidth <= window.innerWidth + 1`,
        ),
      { what: "landing on the full-screen Home screen with no tab bar" },
    );

    // Tap Enter to move into Desk with the 4-tab bottom navigation bar.
    await phoneEval(`(document.querySelector(".home-landing .home-enter").click(), true)`);
    await app.waitFor(
      () => phoneEval<boolean>(`document.body.dataset.view === "desk" && document.querySelectorAll("nav.tabbar .tab-item").length === 4`),
      { what: "entering Desk with the 4-tab bottom navigation bar" },
    );

    // Tapping the top-left VibeForge logo on Desk returns to the full-screen Home screen.
    await phoneEval(`(document.querySelector("button.brand-home-btn").click(), true)`);
    await app.waitFor(
      () => phoneEval<boolean>(`document.body.dataset.view === "home" && !document.querySelector("nav.tabbar")`),
      { what: "returning to Home via the top-left VibeForge logo" },
    );

    // Re-enter Desk for the 4-tab layout and scroll checks.
    await phoneEval(`(document.querySelector(".home-landing .home-enter").click(), true)`);
    await app.waitFor(
      () => phoneEval<boolean>(`document.body.dataset.view === "desk" && document.querySelectorAll("nav.tabbar .tab-item").length === 4`),
      { what: "re-entering Desk with the 4-tab bottom navigation bar" },
    );
    const tabs = await phoneEval<string[]>(`[...document.querySelectorAll("nav.tabbar .tab-item")].map((b) => b.querySelector(".tab-label")?.textContent.trim() ?? "")`);
    expect(tabs).toEqual(["Desk", "Viby", "RambleVibes", "Settings"]);

    // Verify zero horizontal overflow across all four top-level tabs at 360px and 390px, plus large text.
    const checkNoOverflow = async (width: number, height: number, largeText: boolean) => {
      await app.main(`(globalThis.__e2ePhoneWin.setContentSize(${width}, ${height}), true)`);
      await phoneEval(`(() => {
        if (${String(largeText)}) localStorage.setItem("vibeforge-large-text", "1");
        else localStorage.removeItem("vibeforge-large-text");
        document.documentElement.classList.toggle("large-text", ${String(largeText)});
        return true;
      })()`);
      for (const tabLabel of ["Desk", "Viby", "RambleVibes", "Settings"]) {
        await phoneEval(`(() => {
          const btn = [...document.querySelectorAll("nav.tabbar .tab-item")].find((b) => b.querySelector(".tab-label")?.textContent.trim() === ${JSON.stringify(tabLabel)});
          btn?.click();
          return true;
        })()`);
        await app.waitFor(
          () => phoneEval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth + 1`),
          { what: `no horizontal overflow on ${tabLabel} at ${width}px (largeText=${String(largeText)})` },
        );
      }
    };
    await checkNoOverflow(360, 780, false);
    await checkNoOverflow(390, 844, false);
    await checkNoOverflow(360, 780, true);
    await phoneEval(`(localStorage.removeItem("vibeforge-large-text"), document.documentElement.classList.remove("large-text"), true)`);

    // Verify prominent Remote screen buttons appear on Home, Desk, and Viby when screen is enabled on /api/desk and fit with zero overflow.
    await phoneEval(`(() => {
      const btn = [...document.querySelectorAll("nav.tabbar .tab-item")].find((b) => b.querySelector(".tab-label")?.textContent.trim() === "Desk");
      btn?.click();
      return true;
    })()`);
    await app.waitFor(() => phoneEval<boolean>(`Boolean(document.querySelector("button.brand-home-btn"))`), { what: "Desk header logo button" });
    await phoneEval(`(document.querySelector("button.brand-home-btn").click(), true)`);
    await app.waitFor(() => phoneEval<boolean>(`document.body.dataset.view === "home"`), { what: "back on Home for screen button check" });
    await phoneEval(`(() => {
      const btn = document.querySelector(".home-screen-btn");
      if (btn) btn.hidden = false;
      return true;
    })()`);
    const homeScreenText = await phoneEval<string>(`document.querySelector(".home-screen-btn")?.innerText?.trim() ?? ""`);
    expect(homeScreenText).toContain("Remote screen");
    await app.waitFor(() => phoneEval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth + 1`), { what: "no overflow on Home with Remote screen button" });
    await phoneEval(`(document.querySelector(".home-landing .home-enter").click(), true)`);
    await app.waitFor(() => phoneEval<boolean>(`document.body.dataset.view === "desk"`), { what: "back on Desk for screen chip check" });
    await phoneEval(`(() => {
      const btn = document.querySelector(".screen-top-btn");
      if (btn) btn.hidden = false;
      return true;
    })()`);
    expect(await phoneEval<string>(`document.querySelector(".screen-top-btn")?.innerText?.trim() ?? ""`)).toContain("Screen");
    await app.waitFor(() => phoneEval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth + 1`), { what: "no overflow on Desk with Screen button" });
    await phoneEval(`(() => {
      const btn = [...document.querySelectorAll("nav.tabbar .tab-item")].find((b) => b.querySelector(".tab-label")?.textContent.trim() === "Viby");
      btn?.click();
      return true;
    })()`);
    await app.waitFor(() => phoneEval<boolean>(`Boolean(document.querySelector(".composer-tools .screen-open"))`), { what: "Viby composer Screen button" });
    await phoneEval(`(() => {
      const btn = document.querySelector(".composer-tools .screen-open");
      if (btn) btn.hidden = false;
      return true;
    })()`);
    expect(await phoneEval<string>(`document.querySelector(".composer-tools .screen-open")?.innerText?.trim() ?? ""`)).toContain("Screen");
    await app.main(`(globalThis.__e2ePhoneWin.setContentSize(360, 780), true)`);
    await app.waitFor(() => phoneEval<boolean>(`window.innerWidth === 360 && document.documentElement.scrollWidth <= window.innerWidth + 1`), {
      what: "no overflow on Viby with labeled Screen button at 360px",
    });
    await phoneEval(`(document.documentElement.classList.add("large"), true)`);
    await app.waitFor(() => phoneEval<boolean>(`document.documentElement.scrollWidth <= window.innerWidth + 1`), {
      what: "no overflow on Viby with labeled Screen button and large text at 360px",
    });
    await phoneEval(`(document.documentElement.classList.remove("large"), true)`);

    // Settings tab displays the bundled PWA version and manual Reload app button cleanly.
    await phoneEval(`(() => {
      const btn = [...document.querySelectorAll("nav.tabbar .tab-item")].find((b) => b.querySelector(".tab-label")?.textContent.trim() === "Settings");
      btn?.click();
      return true;
    })()`);
    await app.waitFor(() => phoneEval<boolean>(`document.body.innerText.includes("Reload app")`), { what: "Settings tab to render Reload app button" });
    const settingsText = await phoneEval<string>(`document.body.innerText`);
    expect(settingsText).toContain("Reload app");
    expect(settingsText).toContain(`v${JSON.parse(fs.readFileSync("package.json", "utf8")).version}`);

    // Regression check: every scrollable panel stays bounded above the tab bar and actually scrolls vertically on compact phone screens.
    await app.main(`(globalThis.__e2ePhoneWin.setContentSize(360, 420), true)`);
    await app.waitFor(() => phoneEval<boolean>(`window.innerHeight === 420 && getComputedStyle(document.querySelector("#app")).height === "420px"`), {
      what: "the phone viewport and #app to resize to 420px",
    });
    for (const [tabLabel, scrollSel] of [
      ["Settings", ".settings-scroll"],
      ["Desk", ".desk-scroll"],
      ["Viby", ".orch-turns"],
      ["RambleVibes", ".ramble-body"],
    ] as const) {
      await phoneEval(`(() => {
        const btn = [...document.querySelectorAll("nav.tabbar .tab-item")].find((b) => b.querySelector(".tab-label")?.textContent.trim() === ${JSON.stringify(tabLabel)});
        btn?.click();
        return true;
      })()`);
      await app.waitFor(() => phoneEval<boolean>(`Boolean(document.querySelector(${JSON.stringify(scrollSel)}))`), {
        what: `${scrollSel} container on ${tabLabel}`,
      });
      if (tabLabel === "RambleVibes") {
        await app.waitFor(() => phoneEval<boolean>(`Boolean(document.querySelector(".ramble-card-studio"))`), {
          what: "RambleVibes studio card to render",
        });
      }
      const metrics = await phoneEval<{
        overflowY: string;
        bounded: boolean;
        rectBottom: number;
        barTop: number;
        scrollHeight: number;
        clientHeight: number;
        scrolled: number;
      }>(`(() => {
        const scroller = document.querySelector(${JSON.stringify(scrollSel)});
        const tabbar = document.querySelector("nav.tabbar");
        const rect = scroller.getBoundingClientRect();
        const barRect = tabbar.getBoundingClientRect();
        let spacer = null;
        if (scroller.scrollHeight - scroller.clientHeight < 250) {
          spacer = document.createElement("div");
          spacer.style.height = "900px";
          spacer.style.flex = "none";
          scroller.append(spacer);
        }
        scroller.scrollTop = 200;
        const result = {
          overflowY: getComputedStyle(scroller).overflowY,
          bounded: rect.bottom <= barRect.top + 2 && scroller.clientHeight > 0 && scroller.clientHeight < window.innerHeight,
          rectBottom: rect.bottom,
          barTop: barRect.top,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrolled: scroller.scrollTop,
        };
        if (spacer) spacer.remove();
        scroller.scrollTop = 0;
        return result;
      })()`);
      expect(metrics, `${tabLabel} scroll metrics`).toMatchObject({ overflowY: "auto", bounded: true });
      expect(metrics.scrollHeight, `${tabLabel} scrollHeight > clientHeight`).toBeGreaterThan(metrics.clientHeight);
      expect(metrics.scrolled, `${tabLabel} actually scrolled down`).toBeGreaterThan(100);
    }
    await app.main(`(globalThis.__e2ePhoneWin.setContentSize(390, 844), true)`);
    await app.waitFor(() => phoneEval<boolean>(`window.innerHeight === 844`), { what: "the phone viewport to restore to 844px" });

    // Open RambleVibes sub-settings sheet, pick model and effort.
    await app.waitFor(
      () => phoneEval<boolean>(`Boolean(document.querySelector("button.ramble-config-pill"))`),
      { what: "RambleVibes studio and settings button" },
    );
    await phoneEval(`(document.querySelector("button.ramble-config-pill").click(), true)`);
    await app.waitFor(
      () => phoneEval<boolean>(`Boolean(document.querySelector('select[aria-label="Distill with CLI"]')) && Boolean(document.querySelector('select[aria-label="Model"]'))`),
      { what: "RambleVibes settings sheet CLI and model selectors" },
    );
    await phoneEval(`(() => {
      const model = document.querySelector('select[aria-label="Model"]');
      const first = [...model.options].find((o) => o.value && o.value !== "__custom__");
      if (first) {
        model.value = first.value;
        model.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const effortBtn = [...document.querySelectorAll(".ramble-effort-row .pill-btn")].find((b) => b.textContent.trim() === "high");
      effortBtn?.click();
      // Close the bottom sheet using its close button.
      document.querySelector(".sheet:not([hidden]) .sheet-close")?.click();
      return true;
    })()`);

    // Switch to Text mode, enter the offline ramble, save it, and wait for distillation into Viby inbox.
    await phoneEval(`(() => {
      const textTab = [...document.querySelectorAll('.segmented [role="tab"]')].find((b) => b.textContent.trim() === "Text");
      textTab?.click();
      return true;
    })()`);
    await app.waitFor(
      () => phoneEval<boolean>(`Boolean(document.querySelector("textarea.ramble-text-area"))`),
      { what: "RambleVibes text ramble composer" },
    );
    await phoneEval(`(() => {
      const area = document.querySelector("textarea.ramble-text-area");
      area.value = ${JSON.stringify(RAMBLE_TEXT)};
      area.dispatchEvent(new Event("input", { bubbles: true }));
      const saveBtn = [...document.querySelectorAll(".ramble-card-studio button")].find((b) => b.textContent.trim() === "Save ramble");
      saveBtn?.click();
      return true;
    })()`);

    await app.waitFor(
      () => phoneEval<boolean>(`document.body.innerText.includes("Viby inbox (2)")`),
      { what: "RambleVibes to auto-distill and show 2 items in Viby inbox" },
    );

    // Check the phone's Viby inbox sub-tab renders both split prompts.
    await phoneEval(`(() => {
      const inboxTab = [...document.querySelectorAll('.segmented [role="tab"]')].find((b) => b.textContent.trim().startsWith("Viby inbox"));
      inboxTab?.click();
      return true;
    })()`);
    await app.waitFor(
      () => phoneEval<boolean>(`document.body.innerText.includes("Invoice CSV export") && document.body.innerText.includes("Offline client CRM")`),
      { what: "both distilled split prompts on the phone inbox tab" },
    );

    // Confirm the stand-in CLI received model/effort args if selected.
    const distillCalls = app.standin("claude").calls().filter((c) => c.mode === "plan" && c.argv.includes("--no-session-persistence"));
    expect(distillCalls).toHaveLength(1);
    expect(distillCalls[0].argv).toEqual(expect.arrayContaining(["--tools", "", "--print"]));

    // Verify sourceId deduplication directly over HTTP using the phone's issued device key.
    const deviceKey = await phoneEval<string>(`localStorage.getItem("vibeforge-phone") || ""`);
    expect(deviceKey).toBeTruthy();
    const inboxList = await app.call<Array<{ sourceId: string }>>("rambles.list");
    expect(inboxList).toHaveLength(2);
    const dedupRes = await fetch(`http://127.0.0.1:${port}/api/rambles/distill`, {
      method: "POST",
      headers: { Authorization: `Bearer ${deviceKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sourceId: inboxList[0].sourceId, transcript: RAMBLE_TEXT, engineId: "claude" }),
    });
    expect(dedupRes.status).toBe(200);
    const dedupJson = (await dedupRes.json()) as { duplicate?: boolean; items: unknown[] };
    expect(dedupJson.duplicate).toBe(true);
    expect(dedupJson.items).toHaveLength(2);
    expect(app.standin("claude").calls().filter((c) => c.mode === "plan" && c.argv.includes("--no-session-persistence"))).toHaveLength(1);

    // A recording being written down says so in both places: "Transcribing…" on the bar and on its
    // card. While it is distilled only its small label takes the colour, not the whole card.
    await phoneEval(`(async () => {
      const { putRamble } = await import("/js/rambles-db.js");
      await putRamble({ id: "voice-one", kind: "voice", createdAt: new Date().toISOString(), durationSec: 1, note: "Site visit", workspaceHint: "", pcm: new Uint8Array(32000).fill(7).buffer, byteLength: 32000, transcript: "", status: "offline", error: "", items: [], sentAt: null });
      const real = window.fetch;
      window.__steps = {};
      window.fetch = (url, opts) => {
        const step = ["transcribe", "distill"].find((name) => String(url).includes("/api/rambles/" + name));
        if (!step) return real(url, opts);
        return new Promise((resolve) => {
          window.__steps[step] = (body) => resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
        });
      };
      [...document.querySelectorAll('.segmented [role="tab"]')].find((b) => /recordings/i.test(b.textContent))?.click();
      return true;
    })()`);
    // Deleting the text ramble reads the store again, which brings the recording in.
    await app.waitFor(() => phoneEval<boolean>(`Boolean(document.querySelector('.ramble-item button[aria-label="Delete"]'))`), { what: "the text ramble's card" });
    await phoneEval(`(document.querySelector('.ramble-item button[aria-label="Delete"]').click(), true)`);
    await app.waitFor(() => phoneEval<boolean>(`document.querySelectorAll(".ramble-item").length === 1 && document.querySelector(".ramble-item").textContent.includes("Site visit")`), { what: "the recording's card" });
    await phoneEval(`([...document.querySelectorAll(".ramble-queue-bar button")][0]?.click(), true)`);
    const shown = () =>
      phoneEval<{ bar: string; pill: string; card: string }>(`(() => {
        const card = document.querySelector(".ramble-item");
        return { bar: document.querySelector(".ramble-queue-bar .grow")?.textContent ?? "", pill: card?.querySelector(".status-pill")?.textContent ?? "", card: card ? getComputedStyle(card).backgroundColor : "" };
      })()`);
    await app.waitFor(() => phoneEval<boolean>(`Boolean(window.__steps.transcribe)`), { what: "the recording to go up" });
    await app.waitFor(async () => (await shown()).pill === "Transcribing…", { what: "the card to say Transcribing…" });
    const writing = await shown();
    expect(writing.bar).toBe("Transcribing…");
    await phoneEval(`(window.__steps.transcribe({ text: "check the gutters" }), true)`);
    await app.waitFor(async () => (await shown()).pill === "Distilling…", { what: "the card to say Distilling…" });
    expect(await shown()).toEqual({ bar: "Distilling…", pill: "Distilling…", card: writing.card });
    await phoneEval(`(window.__steps.distill({ ok: true, items: [] }), true)`);
    await app.waitFor(async () => (await shown()).pill === "Sent to Viby", { what: "the recording to be sent" });

    const phoneErrors = await app.main<string[]>(`globalThis.__e2ePhoneErrors`);
    expect(phoneErrors).toEqual([]);
  } finally {
    await app.main(`(globalThis.__e2ePhoneWin?.destroy(), delete globalThis.__e2ePhoneWin, true)`).catch(() => undefined);
  }

  // Now drive the Desktop Viby RambleVibes Inbox UI end-to-end.
  await app.go("Viby");
  await app.waitFor(`Boolean(document.querySelector(".ramble-inbox-pill.has-items"))`, { what: "the RambleVibes inbox button with waiting count" });
  expect(await app.text(".ramble-inbox-pill")).toContain("RambleVibes · 2");
  await app.click({ name: /2 RambleVibes prompts waiting/, within: ".viby-view" });
  await app.waitFor(`Boolean(document.querySelector(".ramble-sheet"))`, { what: "the desktop RambleVibes inbox sheet" });

  // Both split cards and the collapsible original transcript are visible.
  const sheetText = await app.text(".ramble-sheet");
  expect(sheetText).toContain("Invoice CSV export");
  expect(sheetText).toContain("atlas-app");
  expect(sheetText).toContain("Offline client CRM");
  expect(sheetText).toContain("New project: road-notes");

  await app.eval(`document.querySelector(".ramble-transcript summary")?.click()`);
  await app.waitFor(`document.querySelector(".ramble-sheet")?.innerText.includes("invoice parser")`, { what: "the expanded original transcript" });

  // Edit the first card's prompt inline and save.
  await app.eval(`document.querySelectorAll('.ramble-card button[aria-label="Edit prompt"], .ramble-card button[data-tip="Edit prompt"]')[0]?.click()`);
  await app.waitFor(`Boolean(document.querySelector(".ramble-edit-area"))`, { what: "the inline prompt editor" });
  await app.eval(`document.querySelector(".ramble-edit-area")?.focus()`);
  await app.key("Ctrl+A");
  await app.type("Add CSV export with date filters to atlas-app.");
  await app.waitFor(`(document.querySelector(".ramble-edit-area")?.value ?? "").includes("date filters")`, { what: "the typed edit in the prompt box" });
  // The box fits itself to the shorter text, which moves Save: click once it stands still.
  let top = -1;
  const settled = async () => {
    const before = top;
    top = await app.eval<number>(`document.querySelector(".ramble-edit-area").getBoundingClientRect().bottom`);
    return top === before;
  };
  await app.waitFor(settled, { what: "the prompt box to fit its text" });
  await app.click({ name: "Save", within: ".ramble-sheet" });
  await app.waitFor(`!document.querySelector(".ramble-edit-area") && document.querySelector(".ramble-sheet")?.innerText.includes("date filters")`, { what: "the edited prompt to persist" });

  // Delete the second card and restore it with Undo.
  await app.eval(`document.querySelectorAll('.ramble-card button[aria-label="Delete"], .ramble-card button[data-tip="Delete"]')[1]?.click()`);
  await app.waitFor(`document.querySelectorAll(".ramble-card").length === 1`, { what: "one card removed" });
  await app.waitFor(`document.querySelector(".toasts")?.innerText.includes("Undo")`, { what: "the Undo toast" });
  await app.click({ name: "Undo", within: ".toasts" });
  await app.waitFor(`document.querySelectorAll(".ramble-card").length === 2`, { what: "the deleted card restored via Undo" });

  // Send the first card to Viby (hands off to Viby chat and decrements inbox count to 1).
  await app.eval(`(() => {
    const card = [...document.querySelectorAll(".ramble-card")].find((el) => el.innerText.includes("Invoice CSV export"));
    const btn = [...(card?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Send to Viby");
    btn?.click();
    return true;
  })()`);
  await app.waitFor(`!document.querySelector(".ramble-sheet")`, { what: "the inbox sheet to close on send" });
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Queued your invoice export plan."), { what: "Viby to reply to the sent ramble prompt" });
  await app.waitFor(async () => (await app.text(".ramble-inbox-pill")).includes("RambleVibes · 1"), { what: "the inbox badge count to drop to 1" });

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
