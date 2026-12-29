import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsx.js";
import { matchProtectedPath } from "./protected-paths.js";
import { parseSkill, skillDocument } from "./store/library.js";
import type { Skill, Workspace } from "./types.js";

export type ExternalSkillSource = "claude" | "gemini" | "codex" | "agents" | "workspace";

export interface ExternalSkillCandidate {
  source: ExternalSkillSource;
  /** Human-readable source label, e.g. "~/.claude/skills" or "MyApp (.claude/skills)". */
  label: string;
  name: string;
  description: string;
  /** Absolute realpath to the SKILL.md file on disk. */
  path: string;
  workspaceName?: string;
}

const MAX_SKILL_BYTES = 256 * 1024;

interface ScanRoot {
  source: ExternalSkillSource;
  label: string;
  dir: string;
  cwd?: string;
  workspaceName?: string;
}

function scanSkillRoot(
  root: ScanRoot,
  protectedPaths: readonly string[],
  homeDir: string,
  seenReal: Set<string>,
  out: ExternalSkillCandidate[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root.dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const subDir = path.join(root.dir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(subDir).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDir) continue;
    const candidateFile = path.join(subDir, "SKILL.md");
    let realFile: string;
    let stat: fs.Stats;
    try {
      realFile = fs.realpathSync(candidateFile);
      stat = fs.statSync(realFile);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES || seenReal.has(realFile)) continue;
    if (matchProtectedPath(realFile, protectedPaths, { homeDir, cwd: root.cwd }) !== null) continue;
    seenReal.add(realFile);
    try {
      const text = fs.readFileSync(realFile, "utf8");
      const parsed = parseSkill(entry.name, text);
      out.push({
        source: root.source,
        label: root.label,
        name: parsed.name,
        description: parsed.description,
        path: realFile,
        ...(root.workspaceName ? { workspaceName: root.workspaceName } : {}),
      });
    } catch {
      /* unreadable skill file skipped */
    }
  }
}

/**
 * Scan standard Agent Skills (`SKILL.md`) directories from Claude Code, Gemini/Antigravity,
 * Codex, `.agents`, and registered workspaces while strictly enforcing Protected Paths.
 */
export function discoverExternalSkills(opts: {
  homeDir: string;
  workspaces: readonly Pick<Workspace, "name" | "path">[];
  protectedPaths: readonly string[];
}): ExternalSkillCandidate[] {
  const { homeDir, workspaces, protectedPaths } = opts;
  const roots: ScanRoot[] = [
    { source: "claude", label: "~/.claude/skills", dir: path.join(homeDir, ".claude", "skills") },
    { source: "gemini", label: "~/.gemini/skills", dir: path.join(homeDir, ".gemini", "skills") },
    { source: "gemini", label: "~/.gemini/config/skills", dir: path.join(homeDir, ".gemini", "config", "skills") },
    { source: "codex", label: "~/.codex/skills", dir: path.join(homeDir, ".codex", "skills") },
    { source: "agents", label: "~/.agents/skills", dir: path.join(homeDir, ".agents", "skills") },
  ];
  for (const ws of workspaces) {
    roots.push(
      { source: "workspace", label: `${ws.name} (.claude/skills)`, dir: path.join(ws.path, ".claude", "skills"), cwd: ws.path, workspaceName: ws.name },
      { source: "workspace", label: `${ws.name} (.agents/skills)`, dir: path.join(ws.path, ".agents", "skills"), cwd: ws.path, workspaceName: ws.name },
      { source: "workspace", label: `${ws.name} (.vibeforge/skills)`, dir: path.join(ws.path, ".vibeforge", "skills"), cwd: ws.path, workspaceName: ws.name },
    );
  }
  const seenReal = new Set<string>();
  const found: ExternalSkillCandidate[] = [];
  for (const root of roots) {
    scanSkillRoot(root, protectedPaths, homeDir, seenReal, found);
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read an external `SKILL.md` file (enforcing Protected Paths and size limits) and parse it for import. */
export function readExternalSkillFile(
  filePath: string,
  protectedPaths: readonly string[],
  homeDir: string,
): { name: string; description: string; body: string; realPath: string } {
  const clean = filePath.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) {
    throw new Error("Choose a valid SKILL.md file path.");
  }
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = fs.realpathSync(clean);
    stat = fs.statSync(realPath);
  } catch {
    throw new Error("That SKILL.md file could not be found.");
  }
  if (!stat.isFile()) throw new Error("Choose a SKILL.md file, not a folder.");
  if (stat.size > MAX_SKILL_BYTES) throw new Error("That SKILL.md file is larger than 256 KB.");
  if (matchProtectedPath(realPath, protectedPaths, { homeDir }) !== null) {
    throw new Error("Blocked by Protected Paths in Settings → Security.");
  }
  const raw = fs.readFileSync(realPath, "utf8");
  const fallbackId = path.basename(path.dirname(realPath)) || "imported-skill";
  const parsed = parseSkill(fallbackId, raw);
  return { name: parsed.name, description: parsed.description, body: parsed.body, realPath };
}

/** Write a VibeForge skill to `<targetRootDir>/<skill.id>/SKILL.md` atomically, enforcing Protected Paths. */
export function exportSkillToFolder(
  skill: Skill,
  targetRootDir: string,
  protectedPaths: readonly string[],
  homeDir: string,
  rawSkillText?: string | null,
): { path: string } {
  const cleanRoot = targetRootDir.trim();
  if (!cleanRoot || cleanRoot.includes("\0") || !path.isAbsolute(cleanRoot)) {
    throw new Error("Choose a valid folder to export into.");
  }
  const resolvedRoot = path.resolve(cleanRoot);
  const outDir = path.join(resolvedRoot, skill.id);
  const outFile = path.join(outDir, "SKILL.md");
  if (
    matchProtectedPath(resolvedRoot, protectedPaths, { homeDir, resolveSymlinks: true }) !== null ||
    matchProtectedPath(outFile, protectedPaths, { homeDir }) !== null
  ) {
    throw new Error("Blocked by Protected Paths in Settings → Security.");
  }
  fs.mkdirSync(outDir, { recursive: true });
  const content = rawSkillText && rawSkillText.trim() ? rawSkillText : skillDocument(skill);
  writeFileAtomic(outFile, content);
  return { path: outFile };
}
