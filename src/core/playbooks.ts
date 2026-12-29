import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { classifyCommandRisk } from "../shared/command-risk.js";
import {
  normalizeWorkspaceServices,
  type PlaybookService,
  type PlaybookServiceSource,
  type WorkspaceServiceConfig,
} from "../shared/playbooks.js";
import { matchProtectedPath } from "./protected-paths.js";

const MAX_CONFIG_BYTES = 128 * 1024;
const PREFERRED_NPM_SCRIPTS = ["dev", "start", "serve", "preview", "test", "lint", "typecheck", "build"];
const PREFERRED_MAKE_TARGETS = ["dev", "run", "serve", "start", "test", "lint", "check", "build"];

function safeReadUtf8(filePath: string, protectedPaths: readonly string[], homeDir: string): string | null {
  try {
    const resolved = fs.realpathSync(filePath);
    if (matchProtectedPath(resolved, protectedPaths, { homeDir }) !== null) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    return fs.readFileSync(resolved, "utf8");
  } catch {
    return null;
  }
}

function detectJsRunner(workspacePath: string): "pnpm" | "yarn" | "bun" | "npm" {
  if (fs.existsSync(path.join(workspacePath, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(workspacePath, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(workspacePath, "bun.lockb")) || fs.existsSync(path.join(workspacePath, "bun.lock"))) return "bun";
  return "npm";
}

function jsRunCommand(runner: "pnpm" | "yarn" | "bun" | "npm", script: string): string {
  if (runner === "npm") return script === "test" || script === "start" ? `npm ${script}` : `npm run ${script}`;
  if (runner === "yarn") return `yarn ${script}`;
  if (runner === "bun") return `bun run ${script}`;
  return `pnpm ${script}`;
}

function readYamlPlaybook(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  for (const name of ["playbook.yaml", "playbook.yml"]) {
    const file = path.join(workspacePath, ".vibeforge", name);
    const raw = safeReadUtf8(file, protectedPaths, homeDir);
    if (!raw) continue;
    try {
      const doc = parseYaml(raw) as { services?: unknown; commands?: unknown } | null;
      if (!doc || typeof doc !== "object") continue;
      const list = Array.isArray(doc.services) ? doc.services : Array.isArray(doc.commands) ? doc.commands : [];
      return normalizeWorkspaceServices(list);
    } catch {
      return [];
    }
  }
  return [];
}

function discoverPackageScripts(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  const raw = safeReadUtf8(path.join(workspacePath, "package.json"), protectedPaths, homeDir);
  if (!raw) return [];
  try {
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!pkg?.scripts || typeof pkg.scripts !== "object") return [];
    const runner = detectJsRunner(workspacePath);
    const out: WorkspaceServiceConfig[] = [];
    for (const script of PREFERRED_NPM_SCRIPTS) {
      if (typeof pkg.scripts[script] !== "string" || !pkg.scripts[script].trim()) continue;
      out.push({
        id: `pkg-${script}`,
        name: `${runner} ${script}`,
        command: jsRunCommand(runner, script),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function discoverMakefileTargets(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  const raw = safeReadUtf8(path.join(workspacePath, "Makefile"), protectedPaths, homeDir);
  if (!raw) return [];
  const targets = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9_-]+)\s*:/.exec(line);
    if (match && !match[1].startsWith(".")) targets.add(match[1]);
  }
  const out: WorkspaceServiceConfig[] = [];
  for (const name of PREFERRED_MAKE_TARGETS) {
    if (!targets.has(name)) continue;
    out.push({ id: `make-${name}`, name: `make ${name}`, command: `make ${name}` });
  }
  return out;
}

function discoverCargoServices(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  const raw = safeReadUtf8(path.join(workspacePath, "Cargo.toml"), protectedPaths, homeDir);
  if (!raw) return [];
  return [
    { id: "cargo-run", name: "cargo run", command: "cargo run" },
    { id: "cargo-test", name: "cargo test", command: "cargo test" },
    { id: "cargo-check", name: "cargo check", command: "cargo check" },
  ];
}

function discoverPythonServices(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  const raw = safeReadUtf8(path.join(workspacePath, "pyproject.toml"), protectedPaths, homeDir);
  if (!raw) return [];
  const out: WorkspaceServiceConfig[] = [];
  if (/\bpytest\b/i.test(raw)) out.push({ id: "py-pytest", name: "pytest", command: "pytest" });
  if (/\bruff\b/i.test(raw)) out.push({ id: "py-ruff", name: "ruff check", command: "ruff check ." });
  if (!out.length) out.push({ id: "py-pytest", name: "pytest", command: "pytest" });
  return out;
}

function discoverDockerServices(workspacePath: string, protectedPaths: readonly string[], homeDir: string): WorkspaceServiceConfig[] {
  for (const file of ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"]) {
    const raw = safeReadUtf8(path.join(workspacePath, file), protectedPaths, homeDir);
    if (raw) return [{ id: "docker-compose-up", name: "docker compose up", command: "docker compose up" }];
  }
  return [];
}

/**
 * Discover workspace companion services & dev commands from saved workspace overrides,
 * `.vibeforge/playbook.yaml`, and read-only project manifests (`package.json`, `Makefile`,
 * `Cargo.toml`, `pyproject.toml`, `docker-compose.yml`). Never runs anything automatically.
 */
export function discoverWorkspacePlaybook(
  workspacePath: string,
  savedServices: readonly WorkspaceServiceConfig[] | undefined,
  protectedPaths: readonly string[] = [],
  homeDir = os.homedir(),
): PlaybookService[] {
  const out: PlaybookService[] = [];
  const seenCmds = new Set<string>();
  const seenIds = new Set<string>();

  const pushGroup = (items: readonly WorkspaceServiceConfig[], source: PlaybookServiceSource) => {
    for (const item of items) {
      const assessment = classifyCommandRisk(item.command, { protectedPaths });
      if (assessment.blocked === "protected-path") continue;
      const cmdKey = `${item.cwd ?? ""}\0${item.command.trim().replace(/\s+/g, " ")}`;
      if (seenCmds.has(cmdKey)) continue;
      seenCmds.add(cmdKey);
      let id = item.id;
      let n = 2;
      while (seenIds.has(id)) {
        id = `${item.id}-${n}`;
        n += 1;
      }
      seenIds.add(id);
      out.push({
        ...item,
        id,
        source,
        risk: assessment.risk === "high" ? "confirm" : "safe",
      });
    }
  };

  pushGroup(normalizeWorkspaceServices(savedServices ?? []), "workspace");
  pushGroup(readYamlPlaybook(workspacePath, protectedPaths, homeDir), "playbook");
  pushGroup(discoverPackageScripts(workspacePath, protectedPaths, homeDir), "package");
  pushGroup(discoverMakefileTargets(workspacePath, protectedPaths, homeDir), "makefile");
  pushGroup(discoverCargoServices(workspacePath, protectedPaths, homeDir), "cargo");
  pushGroup(discoverPythonServices(workspacePath, protectedPaths, homeDir), "python");
  pushGroup(discoverDockerServices(workspacePath, protectedPaths, homeDir), "docker");

  return out;
}
