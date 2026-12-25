// End-to-end verification for proactive voice calling with Watch using controlled stand-in
// audio tools (piper, pw-play, pw-record) and stand-in CLI with zero live audio/mic usage.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

const resize = (app: App, width: number, height: number) =>
  app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

function installAudioFixtures(app: Awaited<ReturnType<typeof launchApp>>) {
  const voiceFile = path.join(app.paths.data, "voices", "en_US-fixture.onnx");
  fs.mkdirSync(path.dirname(voiceFile), { recursive: true });
  fs.writeFileSync(voiceFile, "fixture-onnx");
  fs.writeFileSync(`${voiceFile}.json`, JSON.stringify({ audio: { sample_rate: 22050 } }));
  const modelFile = path.join(app.paths.data, "models", "ggml-base.en.bin");
  fs.mkdirSync(path.dirname(modelFile), { recursive: true });
  fs.writeFileSync(modelFile, Buffer.alloc(1_000_001));
  return voiceFile;
}

function logCount(dir: string, name: string): number {
  const file = path.join(dir, `${name}.log`);
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
}

test("proactive voice defaults to Off, configures Watch conditions, announces background approval without stealing view, and keeps mic closed until accepted", async () => {
  const tempLogRoot = fs.mkdtempSync(path.join("/tmp", "vf-pv-audio-"));
  const audioPrograms = {
    piper: `echo "piper $*" >> ${JSON.stringify(path.join(tempLogRoot, "piper.log"))}\nprintf '\\x00\\x00\\x00\\x00'\n`,
    "pw-play": `echo "play $*" >> ${JSON.stringify(path.join(tempLogRoot, "play.log"))}\ncat >/dev/null\n`,
    "pw-record": `echo "record $*" >> ${JSON.stringify(path.join(tempLogRoot, "record.log"))}\nsleep 5\n`,
    "whisper-cli": "echo 'Yes, tell me the details.'\n",
  };

  const app = await launchApp({
    size: { width: 1400, height: 900 },
    programs: audioPrograms,
    env: {
      VIBEFORGE_WHISPER_SERVER: "no-whisper-server",
      VIBEFORGE_ECHO_CANCEL: "off",
    },
    standins: {
      claude: {
        turns: [
          {
            match: ".*",
            say: ["Checking project"],
            gate: "approve",
            busy: true,
            after: ["", "Allow editing package.json? [y/n]"],
            stay: true,
          },
        ],
      },
    },
    settings: {
      voice: { talkBack: true, speaker: "" },
    },
  });

  try {
    const voiceFile = installAudioFixtures(app);
    const currentSettings = await app.call<{ voice: Record<string, unknown> }>("settings.get");
    await app.call("settings.save", {
      voice: { ...currentSettings.voice, speaker: voiceFile, talkBack: true },
    });
    // Restart so Voice scans the newly installed fixture instead of reusing its empty startup cache.
    await app.restart();

    // 1. Default is Off with zero audio or microphone invocations.
    const initialSettings = await app.call<{ orchestrator: { proactiveVoice?: { mode: string; autoListen: boolean } } }>("settings.get");
    expect(initialSettings.orchestrator.proactiveVoice?.mode).toBe("off");
    expect(initialSettings.orchestrator.proactiveVoice?.autoListen).toBe(false);
    expect(logCount(tempLogRoot, "play")).toBe(0);
    expect(logCount(tempLogRoot, "record")).toBe(0);

    // 2. Settings → Viby card in dark theme, light theme, and narrow (~520px) width.
    await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
    await app.waitFor(`!!document.querySelector('[data-testid="proactive-voice-settings"]')`, { what: "proactive voice settings card" });
    await app.eval(`document.querySelector('[data-testid="proactive-voice-settings"]').scrollIntoView({ block: "center" })`);
    await app.screenshot("proactive-settings-dark");

    await app.call("settings.save", { theme: "flexoki-light" });
    await app.waitFor(`document.documentElement.dataset.theme === "flexoki-light" || !!document.querySelector('[data-testid="proactive-voice-settings"]')`, { what: "light theme settle" });
    await app.screenshot("proactive-settings-light");

    await resize(app, 520, 760);
    await app.eval(`document.querySelector('[data-testid="proactive-voice-settings"]').scrollIntoView({ block: "center" })`);
    await app.screenshot("proactive-settings-narrow");
    await resize(app, 1400, 900);
    await app.call("settings.save", { theme: "omarchy" });

    // 3. Safe test proactive call speaks with microphone closed and zero recorder invocations.
    await app.click({ name: "Test proactive call", role: "button", within: '[data-testid="proactive-voice-settings"]' });
    await app.waitFor(`!!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "proactive call card on test" });
    expect(await app.text('[data-testid="proactive-mic-indicator"]')).toContain("Mic closed");
    await app.waitFor(() => logCount(tempLogRoot, "piper") >= 1 && logCount(tempLogRoot, "play") >= 1, {
      what: "stand-in piper and pw-play invoked for test call",
    });
    expect(logCount(tempLogRoot, "record")).toBe(0);
    await app.screenshot("proactive-test-call");
    // Verify the compact card in light theme and at narrow (~520px) width too.
    await app.call("settings.save", { theme: "flexoki-light" });
    await app.waitFor(`document.documentElement.dataset.theme === "light" || document.documentElement.dataset.theme === "flexoki-light" || !!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "light theme on call card" });
    await app.screenshot("proactive-test-call-light");
    await resize(app, 520, 760);
    const narrowBox = await app.eval<{ left: number; top: number; right: number; width: number }>(
      `(() => { const r = document.querySelector('[data-testid="proactive-call-card"] .proactive-call-card').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, width: r.width }; })()`,
    );
    expect(narrowBox.left).toBeGreaterThanOrEqual(0);
    expect(narrowBox.right).toBeLessThanOrEqual(520);
    expect(narrowBox.top).toBeLessThan(120);
    await app.screenshot("proactive-test-call-narrow");
    await resize(app, 1400, 900);
    await app.call("settings.save", { theme: "omarchy" });
    await app.click({ name: "End", role: "button", within: '[data-testid="proactive-call-card"]' });
    await app.waitFor(`!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "test call card closed" });

    // 4. Enable Custom mode and create a Watch scoped to Base Reality from natural language.
    await app.click({ name: "Custom", role: "button", within: '[data-testid="proactive-voice-settings"]' });
    const updatedSettings = await app.call<{ orchestrator: { proactiveVoice: { mode: string } } }>("settings.get");
    expect(updatedSettings.orchestrator.proactiveVoice.mode).toBe("custom");

    const baseFolder = app.repo("Base Reality", { "package.json": "{\"name\":\"base-reality\"}\n" });
    const added = await app.call<{ workspaces: Array<{ id: string; name: string }> }>("workspaces.add", baseFolder);
    const baseWs = added.workspaces.find((ws) => ws.name === "Base Reality") ?? added.workspaces[0];

    await app.go("Viby");
    await app.click({ name: "More", role: "button", within: ".viby-view" });
    await app.click({ name: /Proactive calls/, role: "button", within: ".viby-more-popover" });
    await app.waitFor(`!!document.querySelector(".proactive-popover")`, { what: "proactive calls popover" });
    await app.click({ name: "New watch", role: "button", within: ".proactive-popover" });
    await app.eval(`document.querySelector('textarea[aria-label="When should Viby call?"]').focus()`);
    await app.send("Input.insertText", {
      text: "Watch these agents and only call me if they need approval or the playable build is ready.",
    });
    await app.waitFor(async () => (await app.text(".proactive-popover")).includes("Approval needed") && (await app.text(".proactive-popover")).includes("playable build is ready"), {
      what: "interpreted approval and milestone condition chips",
    });
    await app.screenshot("watch-panel-open");
    await app.click({ name: "Save", role: "button", within: ".proactive-rule-form" });
    await app.waitFor(async () => (await app.call<{ watches: Array<{ events: string[] }> }>("proactive.view")).watches.length === 1, { what: "saved proactive rule" });
    expect((await app.call<{ watches: Array<{ events: string[] }> }>("proactive.view")).watches[0].events).toEqual(
      expect.arrayContaining(["approval", "milestone"]),
    );
    await app.key("Escape");

    // 5. Real background approval prompt in Base Reality while user stays on Home.
    const agent = await app.call<{ id: string }>("agents.save", {
      name: "Builder",
      brief: "Build the game.",
      engine: "claude",
      places: [baseFolder],
    });
    const task = await app.call<{ id: string }>("tasks.save", {
      title: "Check package config",
      body: "Verify package.json",
      agentId: agent.id,
      workspaceId: baseWs.id,
      isolated: false,
    });
    await app.go("Home");
    await app.call("tasks.execute", task.id);
    await app.waitForGate("approve");
    await app.waitFor(
      async () => (await app.call<Array<{ taskId: string | null; working?: boolean }>>("live.list")).some((session) => session.taskId === task.id && session.working),
      { what: "the CLI to count as working", timeoutMs: 30_000 },
    );
    app.openGate("approve");
    await app.waitFor(`!!document.querySelector('[data-testid="proactive-call-card"]')`, {
      what: "proactive call card for background Base Reality approval",
      timeoutMs: 30_000,
    });
    const approvalText = await app.text('[data-testid="proactive-call-card"]');
    expect(approvalText).toContain("Base Reality");
    expect(approvalText).toContain("needs your approval");
    expect(await app.text('[data-testid="proactive-mic-indicator"]')).toContain("Mic closed");
    expect(logCount(tempLogRoot, "record")).toBe(0);
    // Active view must remain Home (no view switching / focus stealing).
    expect(await app.eval(`document.querySelector('nav.rail button[aria-label="Home"]')?.getAttribute("aria-current")`)).toBe("page");
    // Card must stay compact and anchored in the top-right corner, never blocking the bottom of the window.
    const awaitingBox = await app.eval<{ left: number; top: number; right: number; bottom: number; width: number; height: number }>(
      `(() => { const r = document.querySelector('[data-testid="proactive-call-card"] .proactive-call-card').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`,
    );
    expect(awaitingBox.width).toBeLessThanOrEqual(340);
    expect(awaitingBox.top).toBeLessThan(120);
    expect(awaitingBox.bottom).toBeLessThan(320);
    expect(awaitingBox.right).toBeGreaterThan(1350);
    await app.screenshot("proactive-approval-home");

    // Explicit Accept opens microphone, keeps the card compact in top-right (never colliding with bottom .listening bar), then End closes cleanly.
    await app.click({ name: "Accept & talk", role: "button", within: '[data-testid="proactive-call-card"]' });
    await app.waitFor(async () => (await app.text('[data-testid="proactive-mic-indicator"]')).includes("Mic open"), {
      what: "Mic open indicator after explicit Accept",
    });
    const listeningBox = await app.eval<{ left: number; top: number; right: number; bottom: number; width: number; height: number }>(
      `(() => { const r = document.querySelector('[data-testid="proactive-call-card"] .proactive-call-card').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`,
    );
    expect(listeningBox.width).toBeLessThanOrEqual(340);
    expect(listeningBox.top).toBeLessThan(120);
    expect(listeningBox.bottom).toBeLessThan(340);
    expect(listeningBox.right).toBeGreaterThan(1350);
    await app.screenshot("proactive-listening-home");
    await app.waitFor(() => logCount(tempLogRoot, "record") > 0, { what: "pw-record started after Accept" });
    await app.click({ name: "End", role: "button", within: '[data-testid="proactive-call-card"]' });
    await app.waitFor(`!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "accepted card ended" });
    expect((await app.call<{ on: boolean }>("call.get")).on).toBe(false);

    // 6. Fallback when talk-back is off: ordinary notification + fallback notice, mic remains closed.
    await app.go("Home");
    const beforeFallbackPlay = logCount(tempLogRoot, "play");
    await app.call("settings.save", {
      voice: { ...(await app.call<{ voice: Record<string, unknown> }>("settings.get")).voice, talkBack: false },
    });
    await app.call("proactive.test");
    await app.waitFor(`!!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "fallback proactive card over Home" });
    expect(await app.text('[data-testid="proactive-call-card"]')).toContain("Voice playback is unavailable");
    expect(await app.text('[data-testid="proactive-mic-indicator"]')).toContain("Mic closed");
    expect(logCount(tempLogRoot, "play")).toBe(beforeFallbackPlay);
    expect(await app.eval(`document.querySelector('nav.rail button[aria-label="Home"]')?.getAttribute("aria-current")`)).toBe("page");
    await app.screenshot("proactive-fallback-home");
    await app.click({ name: "Decline", role: "button", within: '[data-testid="proactive-call-card"]' });
    await app.waitFor(`!document.querySelector('[data-testid="proactive-call-card"]')`, { what: "fallback card dismissed" });

    // 7. Restart does not replay stale proactive calls.
    await app.restart();
    const afterRestart = await app.call<{ phase: string }>("proactive.get");
    expect(afterRestart.phase).toBe("idle");
    expect(app.pageErrors).toEqual([]);
  } finally {
    fs.rmSync(tempLogRoot, { recursive: true, force: true });
  }
});
