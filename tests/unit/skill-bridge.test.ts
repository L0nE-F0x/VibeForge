import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverExternalSkills, exportSkillToFolder, readExternalSkillFile } from "../../src/core/skill-bridge.js";
import { TeamService } from "../../src/core/team-service.js";

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Universal SKILL.md Bridge", () => {
  it("discovers external skills across CLI and workspace roots while enforcing Protected Paths", () => {
    const home = mkTmp("vf-skill-home-");
    const wsDir = path.join(home, "Projects", "demo");
    fs.mkdirSync(path.join(home, ".claude", "skills", "deploy-check"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "skills", "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\n\nRun smoke tests.\n",
    );
    fs.mkdirSync(path.join(wsDir, ".agents", "skills", "repo-lint"), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, ".agents", "skills", "repo-lint", "SKILL.md"),
      "---\nname: repo-lint\ndescription: Workspace lint rules\n---\n\nRun biome.\n",
    );
    fs.mkdirSync(path.join(home, ".codex", "skills", "secret-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "skills", "secret-skill", "SKILL.md"),
      "---\nname: secret-skill\ndescription: Should be blocked\n---\n\nBlocked.\n",
    );

    const found = discoverExternalSkills({
      homeDir: home,
      workspaces: [{ name: "demo", path: wsDir }],
      protectedPaths: ["~/.codex/skills/secret-skill"],
    });
    expect(found.map((c) => c.name)).toEqual(["deploy-check", "repo-lint"]);
    expect(found[0].source).toBe("claude");
    expect(found[1].source).toBe("workspace");
    expect(found[1].workspaceName).toBe("demo");

    expect(() =>
      readExternalSkillFile(path.join(home, ".codex", "skills", "secret-skill", "SKILL.md"), ["~/.codex/skills/secret-skill"], home),
    ).toThrow(/Protected Paths/);
  });

  it("imports and exports skills via TeamService and enforces Protected Paths on export", async () => {
    const root = mkTmp("vf-skill-svc-");
    const configRoot = path.join(root, "config");
    const dataRoot = path.join(root, "data");
    const extDir = path.join(root, ".claude", "skills", "triage");
    const exportRoot = path.join(root, "exported");
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(exportRoot, { recursive: true });
    const extFile = path.join(extDir, "SKILL.md");
    fs.writeFileSync(extFile, "---\nname: bug-triage\ndescription: Triage issues fast\n---\n\nReproduce first.\n");

    const svc = new TeamService({
      configRoot,
      dataRoot,
      home: root,
      appStartedAt: new Date(),
      now: () => new Date(),
      host: {
        spawn: async () => ({ ptyId: "p1", pid: 1 }),
        send: async () => undefined,
        kill: async () => undefined,
        record: async () => undefined,
        resolveBin: () => "/usr/bin/true",
        notify: () => undefined,
        snapshotGit: async () => "",
        gitHead: async () => null,
      },
    });
    try {
      const discovered = svc.discoverExternalSkills();
      expect(discovered.some((s) => s.name === "bug-triage")).toBe(true);

      const imported = svc.importExternalSkill(extFile);
      expect(imported.name).toBe("bug-triage");
      expect(imported.body).toContain("Reproduce first.");

      const exported = svc.exportSkillToFolder(imported.id, exportRoot);
      expect(fs.existsSync(exported.path)).toBe(true);
      expect(fs.readFileSync(exported.path, "utf8")).toContain("Reproduce first.");

      expect(() => exportSkillToFolder(imported, exportRoot, [exportRoot], root)).toThrow(/Protected Paths/);
    } finally {
      await svc.close();
    }
  });
});
