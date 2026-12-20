import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyCopyFiles, copyBranch, copyPatch, copyReview, createCopy, leftInCopy, prepareCopy, type CopyOwner, type WorkingCopy } from "../../src/core/worktrees.js";

// Real git in throwaway repositories: Apply never loses the person's bytes, and says what it did.
// These began as the 2026-12-20 audit's reproductions (docs/archive/audit-2026-12-20/evidence/git-repros).

const made: string[] = [];

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-safe-"));
  made.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GIT_SSH_COMMAND;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe" }).toString();
}

function write(root: string, name: string, body: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), body);
}

function read(root: string, name: string): string {
  return fs.readFileSync(path.join(root, name), "utf8");
}

/** Every file under `root` (outside .git) and its text, to tell whether anything moved or changed. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(root);
  return out;
}

const indexState = (repo: string) => `${git(repo, "diff", "--cached", "--binary")}\n--unmerged--\n${git(repo, "ls-files", "-u")}`;

const BODY = `${Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n")}\n`;

async function repoWithCopy(files: Record<string, string>, taskId = "task-1") {
  const repo = temp();
  git(repo, "init", "-q");
  for (const [name, body] of Object.entries(files)) write(repo, name, body);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const dataRoot = temp();
  const owner: CopyOwner = { dataRoot, taskId };
  const copy = await createCopy(repo, path.join(dataRoot, "worktrees", taskId), copyBranch(taskId));
  return { repo, copy, owner, dataRoot };
}

async function apply(copy: WorkingCopy, owner: CopyOwner, options: { skip?: string[]; offline?: boolean } = {}) {
  return applyCopyFiles(copy, await copyPatch(copy, owner), options);
}

describe("Apply where git would move the workspace's own files", () => {
  it("keeps a file the person added in a folder the copy renamed (committed), and names it", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "lib/a.ts": "a\n".repeat(20), "lib/b.ts": "b\n".repeat(20) });
    git(copy.path, "mv", "lib", "src");
    git(copy.path, "commit", "-qm", "rename dir");
    write(repo, "lib/new.ts", "my precious new file\n");
    git(repo, "add", "lib/new.ts");
    git(repo, "commit", "-qm", "person adds a file");

    const { result, applied } = await apply(copy, owner);
    expect(read(repo, "lib/new.ts")).toBe("my precious new file\n");
    expect(read(repo, "src/a.ts")).toBe("a\n".repeat(20));
    expect(fs.existsSync(path.join(repo, "lib/a.ts"))).toBe(false);
    expect(result.kept).toEqual(["lib/new.ts"]);
    expect(result.conflicts).toEqual(["lib/new.ts"]);
    // The copy's own renames went in, and are remembered for the copy that stays.
    expect(applied.map((file) => file.path).sort()).toEqual(["lib/a.ts", "lib/b.ts", "src/a.ts", "src/b.ts"]);
  });

  it("keeps a staged file with further unstaged edits there, and leaves the index alone", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "lib/a.ts": "a\n".repeat(20), "lib/b.ts": "b\n".repeat(20) });
    git(copy.path, "mv", "lib", "src");
    write(repo, "lib/new.ts", "staged version\n");
    git(repo, "add", "lib/new.ts");
    write(repo, "lib/new.ts", "staged version\nplus unstaged work\n");
    const before = indexState(repo);

    const { result } = await apply(copy, owner);
    expect(read(repo, "lib/new.ts")).toBe("staged version\nplus unstaged work\n");
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
    expect(result.kept).toEqual(["lib/new.ts"]);
    expect(indexState(repo)).toBe(before);
  });

  it("keeps an edited file the copy turned into a folder, rather than deleting it", async () => {
    const { repo, copy, owner } = await repoWithCopy({ docs: "line1\nline2\n", "keep.txt": "k\n" });
    fs.rmSync(path.join(copy.path, "docs"));
    write(copy.path, "docs/readme.md", "new readme\n");
    write(repo, "docs", "line1\nline2\nMY UNCOMMITTED EDIT\n");

    const { result, applied } = await apply(copy, owner);
    expect(read(repo, "docs")).toBe("line1\nline2\nMY UNCOMMITTED EDIT\n");
    expect(fs.readdirSync(repo).filter((name) => name.startsWith("docs"))).toEqual(["docs"]);
    expect(result.kept).toEqual(["docs", "docs/readme.md"]);
    expect(result.conflicts).toEqual(["docs", "docs/readme.md"]);
    expect(applied).toEqual([]);
  });

  it("keeps the old name of a rename whose new name is blocked by an untracked folder", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "notes.md": BODY });
    git(copy.path, "mv", "notes.md", "guide");
    write(repo, "notes.md", BODY.replace("l3", "PERSON UNCOMMITTED EDIT"));
    write(repo, "guide/scratch.txt", "untracked folder in the way\n");

    const { result, applied } = await apply(copy, owner);
    expect(read(repo, "notes.md")).toBe(BODY.replace("l3", "PERSON UNCOMMITTED EDIT"));
    expect(read(repo, "guide/scratch.txt")).toBe("untracked folder in the way\n");
    expect(result.kept).toEqual(["guide", "notes.md"]);
    expect(applied).toEqual([]);
  });

  it("only ever names, as kept, files that still hold what the workspace had", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "lib/a.ts": "a\n".repeat(20), docs: "d\n", "notes.md": BODY });
    git(copy.path, "mv", "lib", "src");
    fs.rmSync(path.join(copy.path, "docs"));
    write(copy.path, "docs/readme.md", "new readme\n");
    git(copy.path, "mv", "notes.md", "guide");
    write(repo, "lib/new.ts", "mine\n");
    write(repo, "docs", "d\nedited\n");
    write(repo, "notes.md", BODY.replace("l9", "edited"));
    write(repo, "guide/x", "in the way\n");
    const before = tree(repo);

    const { result } = await apply(copy, owner);
    const after = tree(repo);
    for (const name of result.kept ?? []) expect(after[name]).toBe(before[name]);
    for (const [name, body] of Object.entries(before)) if (!name.startsWith("lib/a.ts")) expect(after[name]).toBe(body);
  });
});

describe("a partial or repeated Apply", () => {
  for (const commit of [false, true]) {
    it(`carries an edit into a file the person renamed (${commit ? "committed" : "staged"}), and the next Apply brings the rest`, async () => {
      const { repo, copy, owner } = await repoWithCopy({ "A.txt": BODY, "Z.txt": "z\n" });
      write(copy.path, "A.txt", BODY.replace("l5", "AGENT EDIT"));
      write(copy.path, "Z.txt", "z agent\n");
      git(repo, "mv", "A.txt", "C.txt");
      if (commit) git(repo, "commit", "-qm", "person renames");

      const first = await apply(copy, owner, { skip: ["Z.txt"] });
      expect(first.result).toMatchObject({ files: ["A.txt"], conflicts: [], stayed: 1 });
      expect(read(repo, "C.txt")).toBe(BODY.replace("l5", "AGENT EDIT"));
      expect(fs.existsSync(path.join(repo, "A.txt"))).toBe(false);
      expect(read(repo, "Z.txt")).toBe("z\n");

      copy.applied = first.applied;
      const review = await copyReview(copy, owner);
      expect(review.files.find((file) => file.path === "A.txt")?.applied).toBe(true);
      const second = await apply(copy, owner, { skip: ["A.txt"] });
      expect(second.result).toMatchObject({ files: ["Z.txt"], conflicts: [], already: 1 });
      expect(read(repo, "Z.txt")).toBe("z agent\n");
      expect(read(repo, "C.txt")).toBe(BODY.replace("l5", "AGENT EDIT"));
    });
  }

  it("carries an edit into a folder the person renamed when only some files are ticked", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "lib/a.ts": BODY, "z.txt": "z\n" });
    write(copy.path, "lib/a.ts", BODY.replace("l7", "AGENT EDIT"));
    write(copy.path, "z.txt", "z agent\n");
    git(repo, "mv", "lib", "src");
    git(repo, "commit", "-qm", "person renames the folder");

    const { result } = await apply(copy, owner, { skip: ["z.txt"] });
    expect(result).toMatchObject({ files: ["lib/a.ts"], conflicts: [], stayed: 1 });
    expect(read(repo, "src/a.ts")).toBe(BODY.replace("l7", "AGENT EDIT"));
    expect(fs.existsSync(path.join(repo, "lib"))).toBe(false);
  });
});

describe("Apply while something else writes in the workspace", () => {
  it("merges in an edit saved during its look at the upstream branch", async () => {
    const root = temp();
    const up = path.join(root, "up");
    fs.mkdirSync(up);
    git(up, "init", "-q", "-b", "main");
    const lines = `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n`;
    write(up, "a.txt", lines);
    git(up, "add", "-A");
    git(up, "commit", "-qm", "init");
    git(root, "clone", "-q", up, "ws");
    const ws = path.join(root, "ws");
    // A remote that takes a moment to answer. No network is used: the ssh command only sleeps and fails.
    git(ws, "remote", "set-url", "origin", "ssh://example.invalid/up.git");
    process.env.GIT_SSH_COMMAND = "sleep 2; false";
    const dataRoot = temp();
    const owner: CopyOwner = { dataRoot, taskId: "task-1" };
    const copy = await createCopy(ws, path.join(dataRoot, "worktrees", "task-1"), copyBranch("task-1"));
    write(copy.path, "a.txt", lines.replace("line 25", "AGENT line 25"));
    git(copy.path, "commit", "-qam", "agent");
    const patch = await copyPatch(copy, owner);

    const applying = applyCopyFiles(copy, patch, {});
    await new Promise((resolve) => setTimeout(resolve, 800));
    write(ws, "a.txt", lines.replace("line 2\n", "PERSON line 2\n"));
    const { result } = await applying;
    const now = read(ws, "a.txt");
    expect(now).toContain("PERSON line 2\n");
    expect(now).toContain("AGENT line 25\n");
    expect(result).toEqual({ files: ["a.txt"], conflicts: [], kept: [] });
  });

  it("leaves a file saved while it was being written, names it, and doesn't count it as applied", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "a.txt": BODY, "b.txt": BODY, ".gitattributes": "a.txt filter=slow\n" });
    write(copy.path, "a.txt", BODY.replace("l15", "AGENT"));
    write(copy.path, "b.txt", BODY.replace("l15", "AGENT"));
    write(repo, "a.txt", BODY.replace("l1\n", "PERSON\n"));
    // Checkout's filter for a.txt runs just before Apply writes it; this one saves an edit to the
    // workspace's a.txt meanwhile, as an editor's autosave would.
    const saver = path.join(temp(), "saver.sh");
    fs.writeFileSync(saver, `#!/bin/sh\nprintf 'LATE SAVE\\n' >> "${path.join(repo, "a.txt")}"\ncat\n`, { mode: 0o755 });
    git(repo, "config", "filter.slow.smudge", saver);

    const { result, applied } = await apply(copy, owner);
    expect(read(repo, "a.txt")).toBe(`${BODY.replace("l1\n", "PERSON\n")}LATE SAVE\n`);
    expect(read(repo, "b.txt")).toBe(BODY.replace("l15", "AGENT"));
    expect(result.changed).toEqual(["a.txt"]);
    expect(result.conflicts).toEqual(["a.txt"]);
    expect(applied.map((file) => file.path)).toEqual(["b.txt"]);
    // Nothing of Apply's own is left lying in the folder.
    expect(fs.readdirSync(repo).filter((name) => name.includes(".vibeforge-"))).toEqual([]);
  });

  it("keeps an old name that changed after the new one was written", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "old.txt": BODY, ".gitattributes": "new.txt filter=slow\n" });
    git(copy.path, "mv", "old.txt", "new.txt");
    write(copy.path, "new.txt", BODY.replace("l15", "AGENT"));
    write(repo, "old.txt", BODY.replace("l1\n", "PERSON\n"));
    const saver = path.join(temp(), "saver.sh");
    fs.writeFileSync(saver, `#!/bin/sh\nprintf 'LATE SAVE\\n' >> "${path.join(repo, "old.txt")}"\ncat\n`, { mode: 0o755 });
    git(repo, "config", "filter.slow.smudge", saver);

    const { result } = await apply(copy, owner);
    expect(read(repo, "old.txt")).toBe(`${BODY.replace("l1\n", "PERSON\n")}LATE SAVE\n`);
    expect(read(repo, "new.txt")).toBe(BODY.replace("l1\n", "PERSON\n").replace("l15", "AGENT"));
    expect(result.changed).toEqual(["old.txt"]);
  });

  it("leaves a file whole when its write fails part-way, and says it was kept", async () => {
    const { repo, copy, owner } = await repoWithCopy({ "a.txt": BODY, "b.txt": BODY });
    write(copy.path, "a.txt", BODY.replace("l15", "AGENT"));
    write(copy.path, "b.txt", BODY.replace("l15", "AGENT"));
    const mine = `${BODY.replace("l1\n", "PERSON\n")}${"my long text\n".repeat(400)}`;
    write(repo, "a.txt", mine);
    const real = fs.writeFileSync;
    // A full disk: the first write of new content stops with half of it written.
    let failed = false;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (!failed && typeof file === "number") {
        failed = true;
        real(file, Buffer.from(data as Buffer).subarray(0, 100));
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real(file, data, options);
    });

    const { result } = await apply(copy, owner);
    expect(read(repo, "a.txt")).toBe(mine);
    expect(read(repo, "b.txt")).toBe(BODY.replace("l15", "AGENT"));
    expect(result.kept).toEqual(["a.txt"]);
    expect(fs.readdirSync(repo).filter((name) => name.includes(".vibeforge-"))).toEqual([]);
  });
});

describe("Apply's fast-forward", () => {
  it("never overwrites a file git ignores that the upstream started tracking", async () => {
    const root = temp();
    const up = path.join(root, "up");
    fs.mkdirSync(up);
    git(up, "init", "-q", "-b", "main");
    write(up, ".gitignore", "secret.json\n");
    write(up, "a.txt", "a\n");
    git(up, "add", "-A");
    git(up, "commit", "-qm", "init");
    git(root, "clone", "-q", up, "ws");
    const ws = path.join(root, "ws");
    const dataRoot = temp();
    const owner: CopyOwner = { dataRoot, taskId: "task-1" };
    const copy = await createCopy(ws, path.join(dataRoot, "worktrees", "task-1"), copyBranch("task-1"));
    write(copy.path, ".gitignore", "");
    write(copy.path, "secret.json", '{"shared":true}\n');
    write(copy.path, "a.txt", "a changed\n");
    git(copy.path, "add", "-A");
    git(copy.path, "commit", "-qm", "agent work");
    git(up, "fetch", "-q", ws, "vibeforge/task-1:pr");
    git(up, "merge", "-q", "--ff-only", "pr");
    write(ws, "secret.json", '{"MY":"LOCAL SECRET"}\n');
    git(ws, "fetch", "-q");
    const head = git(ws, "rev-parse", "HEAD");

    const { result } = await apply(copy, owner, { offline: true });
    expect(read(ws, "secret.json")).toContain("LOCAL SECRET");
    // Fell back to the three-way merge: no fast-forward, the clash named.
    expect(result.pulled).toBeUndefined();
    expect(result.conflicts).toContain("secret.json");
    expect(git(ws, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("file names that aren't UTF-8", () => {
  it("leaves a Latin-1 named file alone and names it, instead of writing a mangled twin", async () => {
    const repo = temp();
    git(repo, "init", "-q");
    const name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // "caf\xe9.txt"
    const full = Buffer.concat([Buffer.from(`${repo}/`), name]);
    fs.writeFileSync(full, "old\n");
    fs.writeFileSync(path.join(repo, "plain.txt"), "plain\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const dataRoot = temp();
    const owner: CopyOwner = { dataRoot, taskId: "task-1" };
    const copy = await createCopy(repo, path.join(dataRoot, "worktrees", "task-1"), copyBranch("task-1"));
    fs.writeFileSync(Buffer.concat([Buffer.from(`${copy.path}/`), name]), "new from agent\n");
    fs.writeFileSync(path.join(copy.path, "plain.txt"), "plain agent\n");

    const { result, applied } = await apply(copy, owner);
    expect(fs.readFileSync(full, "utf8")).toBe("old\n");
    expect(fs.readdirSync(repo, { encoding: "buffer" }).map((entry) => entry.toString("hex")).sort()).toEqual([".git", "caf\xe9.txt", "plain.txt"].map((entry) => Buffer.from(entry, "latin1").toString("hex")).sort());
    expect(read(repo, "plain.txt")).toBe("plain agent\n");
    expect(result.conflicts).toEqual(["caf\uFFFD.txt"]);
    expect(result.kept).toEqual(["caf\uFFFD.txt"]);
    expect(applied.map((file) => file.path)).toEqual(["plain.txt"]);
  });
});

describe("a copy record anyone can edit", () => {
  it("refuses a base that isn't a commit id, and touches no file it names", async () => {
    const { copy, owner } = await repoWithCopy({ "a.txt": "a\n" }, "fix-login");
    write(copy.path, "a.txt", "agent work\n");
    const victim = path.join(temp(), "important.txt");
    fs.writeFileSync(victim, "important content\n");
    const tampered = { ...copy, base: `--output=${victim}` };
    await expect(copyPatch(tampered, owner)).rejects.toThrow("the commit it started from is not a commit id");
    await expect(copyReview(tampered, owner)).rejects.toThrow("not a commit id");
    await expect(applyCopyFiles(tampered, "diff --git a/a.txt b/a.txt\n", {})).rejects.toThrow("The changes don't apply");
    expect(fs.readFileSync(victim, "utf8")).toBe("important content\n");
  });
});

describe("what copy setup brought in", () => {
  async function seeded() {
    const repo = temp();
    git(repo, "init", "-q");
    write(repo, ".gitignore", ".env\nnode_modules/\nfixtures/\n");
    write(repo, "a.txt", "a\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    write(repo, ".env", "TOKEN=abc\n");
    write(repo, "node_modules/x/index.js", "module.exports = 1;\n");
    write(repo, "fixtures/one.json", "{}\n");
    const dataRoot = temp();
    const { copy } = await prepareCopy({ folder: repo, target: path.join(dataRoot, "worktrees", "task-1"), branch: copyBranch("task-1"), copySetup: { folders: ["node_modules", "fixtures"] } });
    expect(copy.seeded?.sort()).toEqual([".env", "fixtures/", "node_modules/"]);
    return { repo, copy };
  }

  it("names nothing while it is as it was brought in", async () => {
    const { copy } = await seeded();
    expect(await leftInCopy(copy)).toEqual([]);
  });

  it("names a brought-along file the agent edited, and files it changed in a cloned folder, so the copy stays", async () => {
    const { copy } = await seeded();
    write(copy.path, ".env", "TOKEN=changed by the agent\n");
    write(copy.path, "fixtures/one.json", '{"edited":true}\n');
    write(copy.path, "fixtures/two.json", "{}\n");
    // What builds and installs make is never the agent's work.
    write(copy.path, "node_modules/x/index.js", "module.exports = 2;\n");
    expect((await leftInCopy(copy)).sort()).toEqual([".env", "fixtures/one.json", "fixtures/two.json"]);
  });

  it("names nothing for a brought-along file the agent deleted", async () => {
    const { copy } = await seeded();
    fs.rmSync(path.join(copy.path, ".env"));
    expect(await leftInCopy(copy)).toEqual([]);
  });
});
