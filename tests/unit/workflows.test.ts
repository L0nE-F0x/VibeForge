import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The GitHub workflows that decide what is published: the checks a tag waits for, the nightly
// issue, code scanning, and the AUR PKGBUILD made with each release. The release gate's own script
// runs here against a stand-in `gh`, so a tag on a commit whose e2e failed is shown to be refused.

const repo = path.resolve(import.meta.dirname, "..", "..");
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const workflowsDir = path.join(repo, ".github", "workflows");
const workflow = (name: string) => parse(read(path.join(".github", "workflows", name))) as Workflow;

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { name?: string; needs?: string[] | string; if?: string; permissions?: Record<string, string>; steps: Step[]; strategy?: { matrix?: Record<string, unknown> } };
type Workflow = { permissions?: unknown; jobs: Record<string, Job> };

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-workflows-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The release gate, run with a stand-in gh that answers each check with the state given (success unless named). */
function gate(states: Record<string, string>) {
  const step = workflow("release.yml").jobs.build.steps.find((item) => item.name === "CI passed on the tagged commit");
  if (!step?.run) throw new Error("release.yml has no step named 'CI passed on the tagged commit'");
  const dir = fs.mkdtempSync(path.join(scratch, "gate-"));
  fs.writeFileSync(path.join(dir, "states"), Object.entries(states).map(([check, state]) => `${check} ${state}\n`).join(""));
  fs.writeFileSync(path.join(dir, "asked"), "");
  fs.writeFileSync(
    path.join(dir, "gh"),
    `#!/bin/sh
for arg; do case "$arg" in *check_name=*) name="\${arg#*check_name=}"; name="\${name%%&*}" ;; esac; done
echo "$name" >> '${dir}/asked'
awk -v n="$name" '$1 == n { print $2; found = 1 } END { if (!found) print "success" }' '${dir}/states'
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], {
    encoding: "utf8",
    env: { PATH: `${dir}:/usr/bin:/bin`, COMMIT: "c0ffee", GITHUB_REPOSITORY: "owner/repo", GH_TOKEN: "unused" },
    timeout: 15_000,
  });
  const asked = fs.readFileSync(path.join(dir, "asked"), "utf8").split("\n").filter(Boolean);
  return { status: result.status, out: `${result.stdout}${result.stderr}`, asked };
}

describe("the release waits for CI", () => {
  it("publishes a commit only once test, typecheck, lint, smoke and e2e all passed on it", () => {
    const passed = gate({});
    expect(passed.status, passed.out).toBe(0);
    expect(passed.asked).toEqual(["test", "typecheck", "lint", "smoke", "e2e"]);
    expect(passed.out).toContain("test, typecheck, lint, smoke and e2e passed on c0ffee.");
  });

  it("refuses a tag on a commit whose e2e failed, whatever the other checks say", () => {
    const refused = gate({ e2e: "failure" });
    expect(refused.status).toBe(1);
    expect(refused.out).toContain("::error::The e2e check on c0ffee ended: failure.");
  });

  it("waits only for checks CI really runs, each by its job's name", () => {
    const ci = workflow("ci.yml");
    const names = new Set(Object.values(ci.jobs).map((job) => job.name));
    const step = workflow("release.yml").jobs.build.steps.find((item) => item.name === "CI passed on the tagged commit");
    const checks = /for check in ([^;]+); do/.exec(step?.run ?? "")?.[1].trim().split(/\s+/) ?? [];
    expect(checks).toContain("e2e");
    for (const check of checks) expect(names, `ci.yml has a job named ${check}`).toContain(check);
  });
});

describe("the Android widget", () => {
  it("has its unit tests run on every pull request, on the JVM, and its Gradle dependencies kept up by Dependabot", () => {
    const job = workflow("ci.yml").jobs.widget;
    expect(job.name).toBe("widget");
    const uses = job.steps.map((step) => step.uses ?? "");
    expect(uses.some((action) => action.startsWith("actions/setup-java@"))).toBe(true);
    expect(uses.some((action) => action.startsWith("gradle/actions/setup-gradle@"))).toBe(true);
    const tests = job.steps.find((step) => step.run?.includes("gradle testDebugUnitTest"));
    expect(tests?.run).toContain("--no-daemon");
    expect((tests as { "working-directory"?: string } | undefined)?.["working-directory"]).toBe("android-widget");
    expect(fs.existsSync(path.join(repo, "android-widget", "app", "src", "test"))).toBe(true);
    const dependabot = parse(read(".github/dependabot.yml")) as { updates: Array<{ "package-ecosystem": string; directory: string }> };
    expect(dependabot.updates).toContainEqual(expect.objectContaining({ "package-ecosystem": "gradle", directory: "/android-widget" }));
  });
});

describe("every workflow", () => {
  const files = fs.readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));

  it("pins each action to a full commit, with the version beside it for Dependabot", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(path.join(workflowsDir, file), "utf8");
      for (const [, action, comment] of text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/gm)) {
        if (action.startsWith("./")) continue;
        expect(action, `${file}: ${action}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
        expect(comment, `${file}: ${action}`).toMatch(/#\s*v\d/);
      }
    }
  });

  it("says what its token may do, and asks for no more than reading by default", () => {
    for (const file of files) {
      const parsed = workflow(file);
      expect(parsed.permissions, file).toBeDefined();
      expect(["{}", JSON.stringify({ contents: "read" })], file).toContain(JSON.stringify(parsed.permissions));
    }
  });
});

describe("the nightly checks", () => {
  it("open an issue when a scheduled night fails, and close it after a green one", () => {
    const nightly = workflow("nightly.yml");
    const checks = ["test", "release-build", "drift"];
    expect(nightly.jobs.report.needs).toEqual(checks);
    expect(nightly.jobs.report.if).toMatch(/failure\(\).*schedule/);
    const close = nightly.jobs.close;
    expect(close.needs).toEqual(checks);
    expect(close.if).toMatch(/success\(\).*schedule/);
    expect(close.permissions).toEqual({ issues: "write" });
    const script = close.steps.map((step) => step.run ?? "").join("\n");
    expect(script).toContain("--label nightly-failure --state open");
    expect(script).toContain("gh issue close");
  });
});

describe("code scanning", () => {
  it("runs CodeQL on the JavaScript and TypeScript, and on the workflows, with no more than it needs", () => {
    const codeql = workflow("codeql.yml");
    const job = codeql.jobs.analyze;
    expect(job.strategy?.matrix?.language).toEqual(expect.arrayContaining(["javascript-typescript", "actions"]));
    expect(job.permissions).toEqual({ contents: "read", "security-events": "write" });
    const uses = job.steps.map((step) => step.uses ?? "");
    expect(uses.some((action) => action.startsWith("github/codeql-action/init@"))).toBe(true);
    expect(uses.some((action) => action.startsWith("github/codeql-action/analyze@"))).toBe(true);
  });
});

describe("the AUR PKGBUILD", () => {
  const version = (JSON.parse(read("package.json")) as { version: string }).version;
  const sums = (lines: string[]) => {
    const file = path.join(fs.mkdtempSync(path.join(scratch, "sums-")), "SHA256SUMS");
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  };
  const render = (sumsFile: string, tag = `v${version}`) =>
    spawnSync("bash", [path.join(repo, "scripts", "aur-pkgbuild.sh"), path.join(repo, "packaging", "aur", "PKGBUILD"), sumsFile, tag], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", TMPDIR: scratch },
    });

  it("is made for each release with that release's real checksums in place of SKIP", () => {
    const x64 = "a".repeat(64);
    const arm64 = "b".repeat(64);
    const result = render(
      sums([`${"c".repeat(64)}  install.sh`, `${x64}  vibeforge-${version}-linux-x64.tar.zst`, `${"d".repeat(64)}  vibeforge-app-${version}-linux-x64.tar.zst`, `${arm64}  vibeforge-${version}-linux-arm64.tar.zst`]),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`sha256sums_x86_64=('${x64}')`);
    expect(result.stdout).toContain(`sha256sums_aarch64=('${arm64}')`);
    expect(result.stdout).toContain(`pkgver=${version}\n`);
    expect(result.stdout).not.toMatch(/^sha256sums.*SKIP/m);
    // Everything else is the repository's copy, line for line.
    const lines = (text: string) => text.split("\n").filter((line) => !/^(sha256sums_|pkgver=|pkgrel=)/.test(line));
    expect(lines(result.stdout)).toEqual(lines(read("packaging/aur/PKGBUILD")));
  });

  it("is not made when a CPU's archive has no checksum", () => {
    const result = render(sums([`${"a".repeat(64)}  vibeforge-${version}-linux-x64.tar.zst`]));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`no SHA-256 for vibeforge-${version}-linux-arm64.tar.zst`);
    expect(result.stdout).toBe("");
  });

  it("is kept with the release run, and needs no Node to install", () => {
    const release = read(".github/workflows/release.yml");
    expect(release).toContain("bash scripts/aur-pkgbuild.sh packaging/aur/PKGBUILD assets/SHA256SUMS");
    expect(release).toContain("            packaging/aur/PKGBUILD\n            scripts/aur-pkgbuild.sh\n");
    expect(read("packaging/aur/PKGBUILD")).not.toMatch(/^depends=\([^)]*nodejs/m);
  });
});
