// End-to-end verification of the comprehensive product overhaul features on the built Electron app:
// 1. Instant Settings search filtering sections
// 2. Scoped Ctrl+K Omnibox (`>` commands, `!` workspaces, `/` files)
// 3. Workspace Playbooks & Services popover discovering package.json scripts
// 4. Ctrl+P Quick File Finder opening a source file in Code's Viewer + DocumentViewer in-context find
// 5. Task DAG dependencies (blockedBy) and interactive acceptance checklists
// 6. Universal SKILL.md Bridge (discover & import from workspace .claude/skills) + Skill Duplicate

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("settings search, scoped Ctrl+K omnibox, workspace services, Ctrl+P quick file + viewer find, task pipelines and SKILL.md bridge", async () => {
  const app = await launchApp();

  const repo = app.repo("overhaul-app", {
    "package.json": JSON.stringify(
      {
        name: "overhaul-app",
        scripts: {
          dev: "vite --port 5173",
          test: "vitest run",
        },
      },
      null,
      2,
    ),
    "src/hello.ts": [
      "export function greet(name: string): string {",
      '  const prefix = "Hello";',
      '  return prefix + ", " + name + "!";',
      "}",
      "export const OVERHAUL_SENTINEL = 42;",
    ].join("\n"),
    ".claude/skills/deploy-check/SKILL.md": [
      "---",
      "name: deploy-check",
      "description: Verify build and smoke checks before shipping",
      "---",
      "",
      "## Steps",
      "1. Run tests and build.",
    ].join("\n"),
  });

  const ws = await app.call<{ id: string; name: string }>("workspaces.add", repo);

  // 1. Instant Settings search filters visible sections and TOC cleanly.
  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="settings-search"]'))`, { what: "Settings search input" });
  const visibleSectionsExpr = `document.querySelectorAll('.section-title[id^="settings-"]:not(.settings-section-hidden)').length`;
  const totalSectionsBefore = await app.eval<number>(visibleSectionsExpr);
  expect(totalSectionsBefore).toBeGreaterThan(5);

  await app.eval(`document.querySelector('[data-testid="settings-search"]').focus(); true`);
  await app.insertText("Strict Offline");
  await app.waitFor(`${visibleSectionsExpr} > 0 && ${visibleSectionsExpr} < ${totalSectionsBefore}`, {
    what: "Settings search to narrow visible sections",
  });
  expect(await app.text(".page-body")).toContain("Security");

  // Clear filter restores all sections.
  await app.eval(`(() => {
    const el = document.querySelector('[data-testid="settings-search"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await app.waitFor(`${visibleSectionsExpr} === ${totalSectionsBefore}`, {
    what: "Settings sections restored after clearing search",
  });

  // 2. Scoped Ctrl+K Omnibox (`!` workspaces and `>` commands).
  await app.key("Ctrl+k");
  await app.waitFor(`Boolean(document.querySelector(".switcher input"))`, { what: "Ctrl+K omnibox to open" });
  await app.insertText("!overhaul");
  await app.waitFor(`(document.querySelector(".switcher")?.innerText ?? "").includes("overhaul-app")`, {
    what: "scoped !workspaces match in Ctrl+K",
  });
  await app.key("Enter");
  await app.waitFor(
    `[...document.querySelectorAll("nav.rail button.rail-btn")].find((b) => b.getAttribute("aria-label") === "Code")?.getAttribute("aria-current") === "page"`,
    { what: "Code view opened from Ctrl+K workspace pick" },
  );

  // 3. Workspace Playbooks & Services popover discovers package.json scripts.
  await app.waitFor(`Boolean(document.querySelector('[data-testid="code-services-btn"]'))`, { what: "Code Services toolbar button" });
  await app.eval(`document.querySelector('[data-testid="code-services-btn"]').click(); true`);
  await app.waitFor(`Boolean(document.querySelector('[data-testid="services-popover"]'))`, { what: "Services popover to open" });
  await app.waitFor(
    `(() => { const t = document.querySelector('[data-testid="services-popover"]')?.innerText ?? ""; return t.includes("npm dev") && t.includes("npm run dev"); })()`,
    { what: "discovered npm dev script in Services popover" },
  );
  await app.key("Escape");
  await app.waitFor(`!document.querySelector('[data-testid="services-popover"]')`, { what: "Services popover to close" });

  // 4. Ctrl+P Quick File Finder opens src/hello.ts in Viewer, and DocumentViewer in-context find matches it.
  await app.key("Ctrl+p");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="quick-file-modal"] input'))`, { what: "Ctrl+P Quick File modal" });
  await app.eval(`document.querySelector('[data-testid="quick-file-modal"] input').focus(); true`);
  await app.insertText("hello.ts");
  await app.waitFor(
    `(document.querySelector('[data-testid="quick-file-modal"] .quick-file-row.is-selected')?.innerText ?? "").includes("src/hello.ts")`,
    { what: "src/hello.ts selected in Quick File modal" },
  );
  await app.key("Enter");
  await app.waitFor(`(document.querySelector('[data-testid="viewer-code-text"]')?.innerText ?? "").includes("OVERHAUL_SENTINEL")`, {
    what: "hello.ts opened in Code Viewer",
  });

  // Open DocumentViewer in-context find and search for OVERHAUL_SENTINEL.
  await app.click({ name: "Find…", role: "button", within: '[data-testid="viewer-panel"]' });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="viewer-panel"] .viewer-find-bar input'))`, {
    what: "DocumentViewer find bar input",
  });
  await app.eval(`document.querySelector('[data-testid="viewer-panel"] .viewer-find-bar input').focus(); true`);
  await app.insertText("OVERHAUL_SENTINEL");
  await app.waitFor(`(document.querySelector('[data-testid="viewer-panel"] .viewer-find-bar')?.innerText ?? "").includes("1/1")`, {
    what: "1/1 match counter in DocumentViewer find bar",
  });

  // 5. Task DAG dependency (blockedBy) and interactive acceptance checklist.
  const upstream = await app.call<{ id: string }>("tasks.save", {
    title: "Build API schema",
    body: "Define API types",
    workspaceId: ws.id,
  });
  const downstream = await app.call<{ id: string }>("tasks.save", {
    title: "Wire frontend client",
    body: "Consume API schema",
    workspaceId: ws.id,
    blockedBy: [upstream.id],
    checklist: [{ id: "c1", text: "Handles empty state", done: false }],
  });

  await app.go("Tasks");
  await app.waitFor(`(document.querySelector(".stage")?.innerText ?? "").includes("Wire frontend client")`, {
    what: "downstream task on Tasks board",
  });
  await app.eval(`(() => {
    const cards = [...document.querySelectorAll(".stage button, .stage .task-card")];
    const hit = cards.find((el) => (el.innerText ?? "").includes("Wire frontend client"));
    hit?.click();
    return Boolean(hit);
  })()`);
  await app.waitFor(`(document.querySelector(".task-page")?.innerText ?? "").includes("Build API schema")`, {
    what: "upstream dependency visible on downstream task page",
  });
  await app.waitFor(`(document.querySelector(".task-page")?.innerText ?? "").includes("Handles empty state")`, {
    what: "checklist item visible on task page",
  });

  // Toggle the checklist checkbox and verify persistence via IPC.
  await app.eval(`(() => {
    const label = [...document.querySelectorAll(".task-check-item label")].find((el) => (el.innerText ?? "").includes("Handles empty state"));
    const input = label?.querySelector('input[type="checkbox"]');
    input?.click();
    return Boolean(input);
  })()`);
  await app.waitFor(
    async () => {
      const list = await app.call<Array<{ id: string; checklist?: Array<{ id: string; done: boolean }> }>>("tasks.list");
      const found = list.find((item) => item.id === downstream.id);
      return Boolean(found?.checklist?.find((c) => c.id === "c1")?.done);
    },
    { what: "checklist completion persisted to task" },
  );

  // 6. Universal SKILL.md Bridge import + Duplicate skill.
  await app.go("Skills");
  await app.click({ name: "Import", role: "button" });
  await app.waitFor(`(document.querySelector(".modal")?.innerText ?? "").includes("deploy-check")`, {
    what: "discovered workspace SKILL.md in Import modal",
  });
  await app.click({ name: "Import", role: "button", within: ".modal" });
  await app.waitFor(`(document.querySelector(".skill-page, .page-head")?.innerText ?? "").includes("deploy-check")`, {
    what: "imported deploy-check skill opened",
  });

  await app.click({ name: "Duplicate", role: "button" });
  await app.waitFor(
    async () => {
      const skills = await app.call<Array<{ name: string }>>("skills.list");
      return skills.some((s) => s.name.includes("deploy-check") && s.name !== "deploy-check");
    },
    { what: "duplicated skill created" },
  );

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
