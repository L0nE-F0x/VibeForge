import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverWorkspacePlaybook } from "../../src/core/playbooks.js";
import { extractLocalUrls, normalizeWorkspaceServices } from "../../src/shared/playbooks.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-playbooks-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace playbooks and companion services", () => {
  it("normalizes saved service configs and strips unsafe paths/newlines", () => {
    const clean = normalizeWorkspaceServices([
      { name: " API\nServer ", command: "npm run dev\r\n", cwd: "apps/api", url: "localhost:4000" },
      { name: "Escape", command: "echo hi", cwd: "../outside", url: "javascript:alert(1)" },
      { name: "", command: "npm test" },
    ]);
    expect(clean).toEqual([
      { id: "api-server", name: "API Server", command: "npm run dev", cwd: "apps/api", url: "http://localhost:4000" },
      { id: "escape", name: "Escape", command: "echo hi" },
    ]);
  });

  it("extracts and normalizes localhost URLs from service terminal output", () => {
    const urls = extractLocalUrls(
      "  ➜  Local:   http://localhost:5173/\n  ➜  Bind:    http://0.0.0.0:8080/api,\n  ➜  Docs:    http://127.0.0.1:8080/docs).",
    );
    expect(urls).toEqual(["http://localhost:5173/", "http://localhost:8080/api", "http://127.0.0.1:8080/docs"]);
  });

  it("discovers workspace overrides, .vibeforge/playbook.yaml, and project manifests while blocking protected paths", () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, ".vibeforge"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".vibeforge", "playbook.yaml"),
      [
        "services:",
        "  - name: Frontend",
        "    command: pnpm dev",
        "    url: http://localhost:5173",
        "  - name: Secret leak",
        "    command: cat ~/.ssh/id_rsa",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { dev: "vite", test: "vitest run", lint: "biome lint" } }),
    );
    fs.writeFileSync(path.join(root, "Makefile"), "build:\n\techo build\n");

    const services = discoverWorkspacePlaybook(
      root,
      [{ id: "custom-api", name: "Custom API", command: "node server.js", url: "http://localhost:3001" }],
      ["~/.ssh"],
    );

    expect(services.some((s) => s.name === "Secret leak")).toBe(false);
    expect(services[0]).toMatchObject({ id: "custom-api", source: "workspace", url: "http://localhost:3001" });
    // Deduplicates `pnpm dev` so playbook version wins over package.json duplicate
    const devMatches = services.filter((s) => s.command === "pnpm dev");
    expect(devMatches).toHaveLength(1);
    expect(devMatches[0]).toMatchObject({ name: "Frontend", source: "playbook", url: "http://localhost:5173" });
    expect(services.some((s) => s.source === "package" && s.command === "pnpm test")).toBe(true);
    expect(services.some((s) => s.source === "makefile" && s.command === "make build")).toBe(true);
  });
});
