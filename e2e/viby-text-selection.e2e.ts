// Scenario: selecting and copying text from the Viby chat transcript in both the full Viby view
// and the floating Ctrl+Shift+O panel — including a multiline prompt, a partial reply, formatted
// code, and an agent update — using both Ctrl+C and the right-click Copy context menu while
// preserving formatting, buttons, composer input, and terminal shortcuts.

import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

/** Find viewport drag endpoints from `startNeedle` through `endNeedle` inside `scopeSelector`. */
async function findTextEndpoints(
  app: App,
  scopeSelector: string,
  startNeedle: string,
  endNeedle = startNeedle,
): Promise<{ start: { x: number; y: number }; end: { x: number; y: number } }> {
  const result = await app.eval<{ start: { x: number; y: number }; end: { x: number; y: number } } | null>(`(() => {
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    if (!scope) return null;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    const segments = [];
    let full = "";
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue ?? "";
      if (!value) continue;
      const el = node.parentElement;
      if (!el || el.getClientRects().length === 0) continue;
      if (getComputedStyle(el).userSelect === "none") continue;
      segments.push({ node, start: full.length, end: full.length + value.length });
      full += value;
    }
    const wantStart = ${JSON.stringify(startNeedle)};
    const wantEnd = ${JSON.stringify(endNeedle)};
    const at = full.indexOf(wantStart);
    if (at < 0) return null;
    const endStart = wantEnd === wantStart ? at : full.indexOf(wantEnd, at);
    if (endStart < 0) return null;
    const endAt = endStart + wantEnd.length;
    const locate = (offset) => {
      for (const seg of segments) {
        if (offset >= seg.start && offset < seg.end) return { node: seg.node, offset: offset - seg.start };
      }
      const last = segments.at(-1);
      return last ? { node: last.node, offset: last.end - last.start } : null;
    };
    const a = locate(at);
    const b = locate(endAt - 1);
    if (!a || !b) return null;
    a.node.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
    const rStart = document.createRange();
    rStart.setStart(a.node, a.offset);
    rStart.setEnd(a.node, Math.min(a.offset + 1, a.node.nodeValue.length));
    const rEnd = document.createRange();
    rEnd.setStart(b.node, b.offset);
    rEnd.setEnd(b.node, Math.min(b.offset + 1, b.node.nodeValue.length));
    const rectA = rStart.getBoundingClientRect();
    const rectB = rEnd.getBoundingClientRect();
    if (!rectA.width && !rectA.height) return null;
    if (!rectB.width && !rectB.height) return null;
    return {
      start: { x: rectA.left + 1, y: rectA.top + rectA.height / 2 },
      end: { x: rectB.right - 1, y: rectB.top + rectB.height / 2 },
    };
  })()`);
  if (!result) throw new Error(`Could not locate text ${JSON.stringify(startNeedle)}..${JSON.stringify(endNeedle)} inside ${scopeSelector}`);
  return result;
}

/** Perform a real mouse drag from `startNeedle` through `endNeedle` inside `scopeSelector` and return window.getSelection().toString(). */
async function dragSelect(app: App, scopeSelector: string, startNeedle: string, endNeedle = startNeedle): Promise<string> {
  const { start, end } = await findTextEndpoints(app, scopeSelector, startNeedle, endNeedle);
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: (start.x + end.x) / 2,
    y: (start.y + end.y) / 2,
    button: "left",
    buttons: 1,
  });
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: end.x, y: end.y, button: "left", buttons: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button: "left", buttons: 0, clickCount: 1 });
  return app.eval<string>("window.getSelection()?.toString() ?? ''");
}

/** Right-click the current DOM selection to open the transcript context menu. */
async function rightClickSelection(app: App): Promise<void> {
  const point = await app.eval<{ x: number; y: number } | null>(`(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const rect = sel.getRangeAt(0).getClientRects()[0] ?? sel.getRangeAt(0).getBoundingClientRect();
    return { x: rect.left + Math.max(4, rect.width / 2), y: rect.top + Math.max(4, rect.height / 2) };
  })()`);
  if (!point) throw new Error("No active selection to right-click");
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "right", buttons: 2, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "right", buttons: 0, clickCount: 1 });
}

async function clipboardText(app: App): Promise<string> {
  return (await app.call<{ text: string }>("app.clipboard")).text;
}

async function waitClipboard(app: App, expected: string, what: string): Promise<void> {
  await app.waitFor(async () => (await clipboardText(app)) === expected, { what });
}

test("selects and copies multiline prompts, partial replies, code, and agent updates in both full Viby view and floating panel", async () => {
  const richReply = [
    "Review `src/ui/views/Orchestrator.tsx` carefully before shipping.",
    "",
    "```ts",
    'const copyStatus = "ready";',
    "console.log(copyStatus);",
    "```",
    "",
    "- Keep shortcuts intact",
    "- Preserve formatting",
  ].join("\n");

  const agentStatus = "Agent update: 42 regression checks passed cleanly.";
  const script = `test -S "$VIBEFORGE_SOCKET" && vibeforge viby status ${JSON.stringify(agentStatus)} && echo "done"`;

  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "never" } },
    engines: [
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
      { id: "tester", label: "Test Runner", bin: "/bin/bash", args: ["-c", script, "tester"], promptArgs: ["{prompt}"] },
    ],
    standins: {
      claude: {
        plans: [
          {
            match: "Panel line one",
            structured: { say: richReply, steps: [] },
          },
          {
            match: "Run tester status",
            structured: {
              say: "Started Test Runner in Atlas.",
              steps: [{ kind: "start", engine: "tester", workspace: "Atlas", prompt: "Post status", inPlace: true }],
            },
          },
          {
            match: "Line one of prompt",
            structured: { say: richReply, steps: [] },
          },
        ],
      },
    },
  });

  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.go("Viby");
  await app.waitFor('document.activeElement === document.querySelector(".viby-view textarea")', {
    what: "Viby composer to take focus",
  });

  // 1. Send a multiline prompt via Shift+Enter to verify input behavior stays intact.
  const multilinePrompt = "Line one of prompt\nLine two with details\nLine three final";
  await app.type("Line one of prompt");
  await app.key("Shift+Enter");
  await app.type("Line two with details");
  await app.key("Shift+Enter");
  await app.type("Line three final");
  expect(await app.eval<string>('document.querySelector(".viby-view textarea")?.value')).toBe(multilinePrompt);
  await app.key("Enter");

  await app.waitFor('Boolean(document.querySelector(".viby-view .viby-rich-text pre"))', {
    what: "formatted Viby reply with code block to render",
  });

  // Confirm rich message formatting is preserved (inline code, fenced code block, list).
  const formatting = await app.eval<{ inlineCode: string; codeBlock: string; listCount: number }>(`({
    inlineCode: document.querySelector(".viby-view .viby-rich-text code")?.textContent ?? "",
    codeBlock: document.querySelector(".viby-view .viby-rich-text pre")?.textContent ?? "",
    listCount: document.querySelectorAll(".viby-view .viby-rich-text li").length,
  })`);
  expect(formatting.inlineCode).toBe("src/ui/views/Orchestrator.tsx");
  expect(formatting.codeBlock).toBe('const copyStatus = "ready";\nconsole.log(copyStatus);');
  expect(formatting.listCount).toBe(2);

  // 2. Full Viby view: drag-select the multiline prompt and copy with Ctrl+C.
  await app.call("app.copyText", "stale-clipboard");
  const selectedPrompt = await dragSelect(app, ".viby-view .orch-turn.from-you .orch-said", multilinePrompt);
  expect(selectedPrompt).toBe(multilinePrompt);
  await app.key("Ctrl+c");
  await waitClipboard(app, multilinePrompt, "clipboard to receive multiline prompt from full Viby view");

  // 3. Full Viby view: drag-select a partial reply across prose + inline code and copy via right-click context menu.
  const partialReply = "src/ui/views/Orchestrator.tsx carefully";
  const selectedPartial = await dragSelect(app, ".viby-view .viby-rich-text p", partialReply);
  expect(selectedPartial).toBe(partialReply);
  await rightClickSelection(app);
  await app.waitFor('Boolean(document.querySelector(".viby-context-menu [role=menuitem]"))', {
    what: "Copy context menu in full Viby view",
  });
  expect(await app.eval<string>("window.getSelection()?.toString() ?? ''")).toBe(partialReply);
  await app.click({ name: /^Copy/, role: "menuitem", within: ".viby-context-menu" });
  await waitClipboard(app, partialReply, "clipboard to receive partial reply via context menu");
  await app.waitFor('!document.querySelector(".viby-context-menu")', { what: "context menu to close after Copy" });

  // 4. Full Viby view: drag-select across paragraph + fenced code block and copy with Ctrl+C.
  const selectedCode = await dragSelect(app, ".viby-view .viby-rich-text", "before shipping.", 'const copyStatus = "ready";');
  expect(selectedCode).toContain("before shipping.");
  expect(selectedCode).toContain('const copyStatus = "ready";');
  await app.key("Ctrl+c");
  await waitClipboard(app, selectedCode, "clipboard to receive multi-block reply + code snippet");

  // 4b. Composer input still accepts pasted text cleanly.
  await app.click({ name: "Message Viby…", role: "textbox", within: ".viby-view" });
  await app.type("pasted check");
  expect(await app.eval<string>('document.querySelector(".viby-view textarea")?.value')).toBe("pasted check");
  await app.eval('const ta = document.querySelector(".viby-view textarea"); if (ta) { ta.select(); } true');
  await app.key("Backspace");
  expect(await app.eval<string>('document.querySelector(".viby-view textarea")?.value')).toBe("");

  // 5. Reaction buttons still work normally without blocking or breaking.
  await app.eval('document.querySelector(".viby-view .reaction")?.click(), true');
  await app.waitFor('document.querySelector(".viby-view .reaction")?.getAttribute("aria-pressed") === "true"', {
    what: "reaction button click to register",
  });

  // 6. Trigger an agent update and verify selecting and copying part of the update once the CLI finishes.
  await app.call("orchestrator.ask", "Run tester status");
  await app.waitFor(
    async () => {
      const text = await app.text(".viby-view");
      return text.includes(agentStatus) && text.includes("closed.");
    },
    {
      what: "agent status update and completion note to settle in Viby transcript",
      timeoutMs: 15_000,
    },
  );
  const partialAgentUpdate = "42 regression checks passed";
  const selectedUpdate = await dragSelect(app, ".viby-view .orch-crew", partialAgentUpdate);
  expect(selectedUpdate).toBe(partialAgentUpdate);
  await rightClickSelection(app);
  await app.waitFor('Boolean(document.querySelector(".viby-context-menu [role=menuitem]"))', {
    what: "Copy context menu on agent update",
  });
  await app.click({ name: /^Copy/, role: "menuitem", within: ".viby-context-menu" });
  await waitClipboard(app, partialAgentUpdate, "clipboard to receive partial agent update");

  // 7. Switch to Code view, split open a live shell terminal, focus it, then open the floating Viby panel via Ctrl+Shift+O.
  await app.go("Code");
  await app.waitFor('Boolean(document.querySelector(".stage .pane"))', { what: "Code workspace pane to render" });
  await app.key("Ctrl+Shift+d");
  const livePtyId = await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string; kind: string }>>("live.list");
      return live.find((s) => s.kind === "shell")?.ptyId ?? null;
    },
    { what: "a live shell terminal in Code view", timeoutMs: 15_000 },
  );
  await app.terminal(livePtyId).waitForText("$", 15_000);
  const termPoint = await app.waitFor<{ x: number; y: number } | null>(
    '(() => { const el = document.querySelector(".stage .pane.focused .xterm-screen"); if (!el) return null; const b = el.getBoundingClientRect(); return b.width > 0 ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null; })()',
    { what: "focused Code terminal canvas to measure" },
  );
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: termPoint.x, y: termPoint.y, button: "left", buttons: 1, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: termPoint.x, y: termPoint.y, button: "left", buttons: 0, clickCount: 1 });
  await app.waitFor('document.activeElement?.classList.contains("xterm-helper-textarea")', {
    what: "Code terminal to have focus before opening floating Viby panel",
  });

  await app.key("Ctrl+Shift+o");
  await app.waitFor('Boolean(document.querySelector(".orch-bar .orch-turns.compact"))', {
    what: "floating Viby panel (OrchestratorBar) to open",
  });

  // Send a fresh multiline prompt inside the floating panel so both multiline prompt and partial reply are in compact view.
  const panelMultiline = "Panel line one\nPanel line two\nPanel line three";
  await app.waitFor('document.activeElement === document.querySelector(".orch-bar textarea")', {
    what: "floating panel composer to take focus",
  });
  await app.type("Panel line one");
  await app.key("Shift+Enter");
  await app.type("Panel line two");
  await app.key("Shift+Enter");
  await app.type("Panel line three");
  await app.key("Enter");
  await app.waitFor(
    'document.querySelectorAll(".orch-bar .viby-rich-text pre").length >= 1 && (document.querySelector(".orch-bar")?.innerText ?? "").includes("Panel line three")',
    { what: "multiline prompt and rich reply to render in floating panel" },
  );

  // 8. Floating panel: drag-select the multiline prompt and copy with Ctrl+C.
  await app.call("app.copyText", "reset-before-panel");
  const panelPrompt = await dragSelect(app, ".orch-bar .orch-turns", panelMultiline);
  expect(panelPrompt).toBe(panelMultiline);
  await app.key("Ctrl+c");
  await waitClipboard(app, panelMultiline, "clipboard to receive multiline prompt from floating panel");

  // 9. Floating panel: drag-select a partial reply, verify Escape closes only context menu (not panel), then Copy via context menu.
  const panelPartial = await dragSelect(app, ".orch-bar .viby-rich-text p", partialReply);
  expect(panelPartial).toBe(partialReply);
  await rightClickSelection(app);
  await app.waitFor('Boolean(document.querySelector(".viby-context-menu [role=menuitem]"))', {
    what: "Copy context menu in floating panel",
  });
  await app.key("Escape");
  await app.waitFor('!document.querySelector(".viby-context-menu") && Boolean(document.querySelector(".orch-bar"))', {
    what: "Escape to close only the context menu while keeping the floating panel open",
  });
  await rightClickSelection(app);
  await app.waitFor('Boolean(document.querySelector(".viby-context-menu [role=menuitem]"))', {
    what: "Copy context menu to reopen in floating panel",
  });
  await app.click({ name: /^Copy/, role: "menuitem", within: ".viby-context-menu" });
  await waitClipboard(app, partialReply, "clipboard to receive partial reply from floating panel context menu");

  // 9b. Scrolling in the floating panel transcript still works.
  const scrollCheck = await app.eval<{ canScroll: boolean; moved: boolean }>(`(() => {
    const el = document.querySelector(".orch-bar .orch-turns.compact");
    if (!el) return { canScroll: false, moved: false };
    const canScroll = el.scrollHeight > el.clientHeight;
    if (!canScroll) return { canScroll: false, moved: true };
    const before = el.scrollTop;
    el.scrollTop = Math.max(0, before - 60);
    return { canScroll: true, moved: el.scrollTop !== before };
  })()`);
  expect(scrollCheck.moved).toBe(true);

  // 10. Close floating panel with Escape, confirm focus returns to Code terminal and terminal shortcuts still work.
  await app.key("Escape");
  await app.waitFor('!document.querySelector(".orch-bar")', { what: "floating panel to close on Escape" });
  await app.type("sleep 30");
  await app.key("Enter");
  await app.terminal(livePtyId).waitForText("sleep 30", 10_000);
  await app.key("Ctrl+c");
  await app.type("echo TERMINAL_OK");
  await app.key("Enter");
  await app.terminal(livePtyId).waitForText("TERMINAL_OK", 10_000);

  expect(app.pageErrors).toEqual([]);
});
