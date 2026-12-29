import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractTerminalFileCandidates, isPreviewableFileKind, type TerminalFileKind } from "../../shared/terminal-links.js";
import { SECURITY_ERRORS } from "../../shared/security.js";
import {
  matchesViewerKind,
  normalizeViewerKindFilter,
  type ViewerArtifact,
  type ViewerArtifactSource,
  type ViewerContextData,
  type ViewerMode,
  type ViewerResolution,
  type ViewerStateSnapshot,
} from "../../shared/viewer.js";
import { classifyFileKind, listViewerSiblingsAsync, resolveTerminalFileLink, scanRecentWorkspaceArtifactsAsync } from "../files.js";
import { matchProtectedPath } from "../protected-paths.js";
import type { ServiceCore } from "./core.js";

const MAX_RECENT_ARTIFACTS = 80;
const BATCH_WINDOW_MS = 120_000;
const RECENT_CACHE_MS = 2_000;

export interface PresentViewerInput {
  paths: readonly string[];
  cwd?: string;
  workspaceId?: string;
  ptyId?: string | null;
  mode?: ViewerMode;
  title?: string;
  line?: number;
  source: ViewerArtifactSource;
  /** When true (e.g. Viby request or `--focus`), switch to Code view and focus the target workspace. */
  focusView?: boolean;
}

export type PresentViewerResult =
  | {
      ok: true;
      shown: string;
      name: string;
      kind: TerminalFileKind;
      count: number;
      mode: ViewerMode;
      workspace: string | null;
      paths: string[];
    }
  | { ok: false; error: string };

export interface ResolveViewerInput {
  query?: string;
  kind?: string;
  workspaceId?: string;
  ptyId?: string;
  recentTexts?: readonly string[];
  looking?: { workspaceId?: string; ptyId?: string } | null;
}

const EMPTY_STATE: ViewerStateSnapshot = {
  open: false,
  mode: "docked",
  workspaceId: null,
  path: null,
  name: null,
  kind: null,
  title: null,
  line: null,
  galleryPaths: [],
  galleryIndex: -1,
};

function expandLocalPath(raw: string, baseDir: string, home: string): string | null {
  const clean = raw.trim();
  if (!clean || clean.includes("\0")) return null;
  if (clean === "~") return path.resolve(home);
  if (clean.startsWith("~/")) return path.resolve(home, clean.slice(2));
  if (path.isAbsolute(clean)) return path.resolve(clean);
  return baseDir ? path.resolve(baseDir, clean) : null;
}

function insideDir(root: string, target: string): boolean {
  const normRoot = path.resolve(root);
  const normTarget = path.resolve(target);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

/**
 * Owns VibeForge's integrated Viewer artifact ledger, live Viewer state, `vibeforge show` handling,
 * and conversational artifact resolution for Viby.
 */
export class ViewerDesk {
  private readonly artifacts: ViewerArtifact[] = [];
  private state: ViewerStateSnapshot = { ...EMPTY_STATE };
  private readonly recentCache = new Map<string, { at: number; items: ViewerArtifact[] }>();

  constructor(private readonly core: ServiceCore) {}

  private home(): string {
    return this.core.options.home ?? os.homedir();
  }

  private protectedPaths(): readonly string[] {
    return this.core.store.readSettings().security.protectedPaths;
  }

  private workspaceForPath(targetPath: string, preferredId?: string): { id: string; name: string; path: string } | null {
    const wsFile = this.core.store.readWorkspaces();
    const list = wsFile.workspaces;
    if (preferredId) {
      const explicit = list.find((w) => w.id === preferredId);
      if (explicit && insideDir(explicit.path, targetPath)) return explicit;
    }
    // Prefer the deepest matching workspace (e.g. a worktree inside a parent folder).
    let best: { id: string; name: string; path: string } | null = null;
    for (const ws of list) {
      if (insideDir(ws.path, targetPath) && (!best || ws.path.length > best.path.length)) {
        best = ws;
      }
    }
    if (best) return best;
    if (preferredId) return list.find((w) => w.id === preferredId) ?? null;
    if (wsFile.lastWorkspaceId) return list.find((w) => w.id === wsFile.lastWorkspaceId) ?? list[0] ?? null;
    return list[0] ?? null;
  }

  private buildArtifact(
    resolvedPath: string,
    stat: fs.Stats,
    meta: {
      workspaceId?: string;
      ptyId?: string;
      agentLabel?: string;
      title?: string;
      source: ViewerArtifactSource;
      addedAt?: number;
    },
  ): ViewerArtifact {
    const { kind, mime } = classifyFileKind(resolvedPath, stat);
    const ws = this.workspaceForPath(resolvedPath, meta.workspaceId);
    const relPath = ws && insideDir(ws.path, resolvedPath) ? path.relative(ws.path, resolvedPath).split(path.sep).join("/") : undefined;
    return {
      path: resolvedPath,
      name: path.basename(resolvedPath),
      ...(relPath ? { relPath } : {}),
      kind,
      ...(mime ? { mime } : {}),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ...(ws ? { workspaceId: ws.id, workspaceName: ws.name } : meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      ...(meta.ptyId ? { ptyId: meta.ptyId } : {}),
      ...(meta.agentLabel ? { agentLabel: meta.agentLabel } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      source: meta.source,
      addedAt: meta.addedAt ?? this.core.now().getTime(),
    };
  }

  /** Records an existing, non-protected file into the in-memory Recent Outputs ledger. */
  recordArtifact(input: {
    path: string;
    workspaceId?: string;
    ptyId?: string;
    agentLabel?: string;
    title?: string;
    source: ViewerArtifactSource;
    addedAt?: number;
  }): ViewerArtifact | null {
    const clean = input.path.trim();
    if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return null;
    let resolved: string;
    let stat: fs.Stats;
    try {
      resolved = fs.realpathSync(clean);
      stat = fs.statSync(resolved);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    if (matchProtectedPath(resolved, this.protectedPaths(), { homeDir: this.home() }) !== null) return null;
    const item = this.buildArtifact(resolved, stat, input);
    const existingIdx = this.artifacts.findIndex((a) => a.path === item.path);
    if (existingIdx >= 0) this.artifacts.splice(existingIdx, 1);
    this.artifacts.unshift(item);
    if (this.artifacts.length > MAX_RECENT_ARTIFACTS) this.artifacts.length = MAX_RECENT_ARTIFACTS;
    this.recentCache.clear();
    return item;
  }

  /** Syncs the active Viewer UI state from the renderer so Viby always knows what is displayed. */
  reportState(next: Partial<ViewerStateSnapshot>): ViewerStateSnapshot {
    this.state = {
      ...this.state,
      ...next,
      galleryPaths: Array.isArray(next.galleryPaths) ? next.galleryPaths.slice(0, 200) : this.state.galleryPaths,
    };
    if (this.state.path && this.state.open) {
      this.recordArtifact({
        path: this.state.path,
        workspaceId: this.state.workspaceId ?? undefined,
        title: this.state.title ?? undefined,
        source: "user",
      });
    }
    return this.getState();
  }

  getState(): ViewerStateSnapshot {
    return { ...this.state, galleryPaths: [...this.state.galleryPaths] };
  }

  /** Compact synchronous snapshot included in Viby's `PlanContext` (no disk scan). */
  planSummary(): {
    viewer?: { open: boolean; mode: ViewerMode; path?: string; name?: string; kind?: string; workspaceId?: string; count?: number };
    recentArtifacts?: Array<{ path: string; name: string; relPath?: string; kind: TerminalFileKind; workspace?: string; workspaceId?: string; agent?: string; source: ViewerArtifactSource; ageSec: number }>;
  } {
    const now = this.core.now().getTime();
    const liveRecent = this.artifacts.slice(0, 8).map((item) => ({
      path: item.path,
      name: item.name,
      ...(item.relPath ? { relPath: item.relPath } : {}),
      kind: item.kind,
      ...(item.workspaceName ? { workspace: item.workspaceName } : {}),
      ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
      ...(item.agentLabel ? { agent: item.agentLabel } : {}),
      source: item.source,
      ageSec: Math.max(0, Math.round((now - item.addedAt) / 1000)),
    }));
    const viewer =
      this.state.open || this.state.path
        ? {
            open: this.state.open,
            mode: this.state.mode,
            ...(this.state.path ? { path: this.state.path } : {}),
            ...(this.state.name ? { name: this.state.name } : {}),
            ...(this.state.kind ? { kind: this.state.kind } : {}),
            ...(this.state.workspaceId ? { workspaceId: this.state.workspaceId } : {}),
            ...(this.state.galleryPaths.length > 1 ? { count: this.state.galleryPaths.length } : {}),
          }
        : undefined;
    return {
      ...(viewer ? { viewer } : {}),
      ...(liveRecent.length ? { recentArtifacts: liveRecent } : {}),
    };
  }

  /**
   * Validates, records, and opens one or more files in VibeForge's Viewer.
   * Used by `vibeforge show`, Viby's `workbench` `viewer-open`, and UI actions.
   */
  present(input: PresentViewerInput): PresentViewerResult {
    const rawList = input.paths.map((p) => p.trim()).filter(Boolean).slice(0, 32);
    if (!rawList.length) return { ok: false, error: "Give at least one file path to show." };

    const session = input.ptyId ? this.core.live.get(input.ptyId) : undefined;
    const preferredWsId = input.workspaceId || session?.workspaceId || undefined;
    const wsFromId = preferredWsId ? this.core.workspaceById(preferredWsId) : null;
    const baseDir = (input.cwd && input.cwd.trim()) || session?.programCwd || session?.cwd || wsFromId?.path || this.home();
    const protectedList = this.protectedPaths();
    const home = this.home();
    const agentLabel = session
      ? (session.agentId ? this.core.store.listAgents().find((a) => a.id === session.agentId)?.name : null) ||
        session.program ||
        session.title.split(" · ")[0] ||
        undefined
      : undefined;

    const resolvedItems: ViewerArtifact[] = [];
    for (const raw of rawList) {
      const candidate = expandLocalPath(raw, baseDir, home);
      if (!candidate) return { ok: false, error: `Invalid file path: ${raw}` };
      let real: string;
      let stat: fs.Stats;
      try {
        real = fs.realpathSync(candidate);
        stat = fs.statSync(real);
      } catch {
        return { ok: false, error: `File not found: ${raw}` };
      }
      if (matchProtectedPath(real, protectedList, { homeDir: home, cwd: baseDir }) !== null) {
        this.core.options.host.audit?.({
          category: "policy",
          action: "viewer-blocked",
          outcome: "denied",
          summary: `Blocked Viewer access to Protected Path (${path.basename(real)}).`,
        });
        return { ok: false, error: SECURITY_ERRORS.protectedPath };
      }
      if (stat.isDirectory()) {
        return { ok: false, error: `"${path.basename(real)}" is a folder, not a file.` };
      }
      const artifact = this.recordArtifact({
        path: real,
        workspaceId: preferredWsId,
        ptyId: input.ptyId ?? undefined,
        agentLabel,
        title: resolvedItems.length === 0 ? input.title : undefined,
        source: input.source,
      });
      if (artifact) resolvedItems.push(artifact);
    }

    if (!resolvedItems.length) return { ok: false, error: "No viewable files matched." };
    const primary = resolvedItems[0];
    const targetWsId = primary.workspaceId ?? preferredWsId ?? this.core.store.readWorkspaces().lastWorkspaceId ?? this.core.store.readWorkspaces().workspaces[0]?.id;
    const wsName = targetWsId ? (this.core.workspaceById(targetWsId)?.name ?? null) : null;
    const mode: ViewerMode = input.mode ?? "docked";
    const galleryPaths = resolvedItems.map((item) => item.path);

    this.state = {
      open: true,
      mode,
      workspaceId: targetWsId ?? null,
      path: primary.path,
      name: primary.name,
      kind: primary.kind,
      title: input.title ?? null,
      line: input.line ?? null,
      galleryPaths,
      galleryIndex: 0,
    };

    if (input.focusView && targetWsId) {
      this.core.options.host.show?.({ view: "code", workspaceId: targetWsId }, true);
    } else if (input.focusView) {
      this.core.options.host.show?.({ view: "code" }, true);
    }

    this.core.options.host.codeWorkbench?.({
      kind: "viewer-open",
      ...(targetWsId ? { workspaceId: targetWsId } : {}),
      path: primary.path,
      ...(galleryPaths.length > 1 ? { paths: galleryPaths } : {}),
      ...(input.line ? { line: input.line } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.title ? { title: input.title } : {}),
      preserveFocus: !input.focusView,
    });

    return {
      ok: true,
      shown: primary.path,
      name: primary.name,
      kind: primary.kind,
      count: resolvedItems.length,
      mode,
      workspace: wsName,
      paths: galleryPaths,
    };
  }

  /** Lists live recorded artifacts plus recently modified visual/media/doc files in `workspaceId`. */
  async listRecent(workspaceId?: string, limit = 24): Promise<ViewerArtifact[]> {
    const cacheKey = `${workspaceId ?? ""}\0${limit}`;
    const nowMs = Date.now();
    const cached = this.recentCache.get(cacheKey);
    if (cached && nowMs - cached.at < RECENT_CACHE_MS) {
      return cached.items.map((item) => ({ ...item }));
    }
    const protectedList = this.protectedPaths();
    const home = this.home();
    const out: ViewerArtifact[] = [];
    const seen = new Set<string>();

    const keepRecorded = (item: ViewerArtifact): boolean => {
      if (seen.has(item.path)) return false;
      try {
        const real = fs.realpathSync(item.path);
        const stat = fs.statSync(real);
        if (!stat.isFile()) return false;
        if (matchProtectedPath(real, protectedList, { homeDir: home }) !== null) return false;
        seen.add(real);
        out.push({ ...item, path: real, size: stat.size, mtimeMs: stat.mtimeMs });
        return true;
      } catch {
        return false;
      }
    };

    // Prioritize matching workspace recorded artifacts, then other recorded artifacts.
    if (workspaceId) {
      for (const item of this.artifacts) {
        if (item.workspaceId === workspaceId) keepRecorded(item);
      }
    }
    for (const item of this.artifacts) {
      if (!workspaceId || item.workspaceId !== workspaceId) keepRecorded(item);
    }

    // Supplement with recently modified visual/media/doc artifacts from the active workspace.
    const ws = workspaceId ? this.core.workspaceById(workspaceId) : null;
    if (ws && out.length < limit) {
      const scanned = await scanRecentWorkspaceArtifactsAsync(ws.path, protectedList, home, {
        workspaceId: ws.id,
        workspaceName: ws.name,
        limit: limit,
        preferVisual: true,
      });
      for (const item of scanned) {
        if (out.length >= limit) break;
        if (seen.has(item.path)) continue;
        seen.add(item.path);
        out.push(item);
      }
    }
    const result = out.slice(0, limit);
    this.recentCache.set(cacheKey, { at: Date.now(), items: result });
    return result.map((item) => ({ ...item }));
  }

  /** Lists viewable sibling files in the same folder plus recent workspace outputs. */
  async contextForFile(targetPath: string, workspaceId?: string): Promise<ViewerContextData> {
    const protectedList = this.protectedPaths();
    const home = this.home();
    const [siblings, recent] = await Promise.all([
      listViewerSiblingsAsync(targetPath, protectedList, home),
      this.listRecent(workspaceId, 24),
    ]);
    return { path: targetPath, siblings, recent };
  }

  /**
   * Resolves explicit paths OR conversational references ("that image", "the chart", "the latest render")
   * against explicit paths, recent Viewer/CLI artifacts, recent CLI replies/screens, and recent workspace files.
   * Returns `ambiguous` when multiple unrelated candidates tie closely without a clear winner.
   */
  async resolveReference(input: ResolveViewerInput): Promise<ViewerResolution> {
    const query = (input.query ?? "").trim();
    const kindFilter = normalizeViewerKindFilter(input.kind);
    const protectedList = this.protectedPaths();
    const home = this.home();
    const wsFile = this.core.store.readWorkspaces();
    const targetWsId = input.workspaceId || input.looking?.workspaceId || wsFile.lastWorkspaceId || undefined;
    const targetWs = targetWsId ? wsFile.workspaces.find((w) => w.id === targetWsId) : undefined;
    const targetPtyId = input.ptyId || input.looking?.ptyId || undefined;
    const ptySession = targetPtyId ? this.core.live.get(targetPtyId) : undefined;
    const baseDir = ptySession?.programCwd || ptySession?.cwd || targetWs?.path || home;

    // 1. Direct explicit path resolution (absolute, `~/...`, or relative to workspace/PTY cwd).
    if (query) {
      const explicitCandidate = expandLocalPath(query, baseDir, home);
      if (explicitCandidate) {
        try {
          const real = fs.realpathSync(explicitCandidate);
          const stat = fs.statSync(real);
          if (stat.isFile()) {
            if (matchProtectedPath(real, protectedList, { homeDir: home, cwd: baseDir }) !== null) {
              return { status: "not_found", reason: SECURITY_ERRORS.protectedPath };
            }
            const art = this.buildArtifact(real, stat, { workspaceId: targetWsId, source: "viby" });
            return { status: "resolved", artifact: art, related: [art], reason: "Matched explicit file path." };
          }
        } catch {
          /* fall through to candidate discovery */
        }
      }
      // Also try resolving against any other workspace root if query looks like a relative path.
      if (query.includes("/") || /\.[a-z0-9]{2,5}$/i.test(query)) {
        for (const ws of wsFile.workspaces) {
          if (ws.id === targetWs?.id) continue;
          const alt = expandLocalPath(query, ws.path, home);
          if (!alt) continue;
          try {
            const real = fs.realpathSync(alt);
            const stat = fs.statSync(real);
            if (!stat.isFile()) continue;
            if (matchProtectedPath(real, protectedList, { homeDir: home, cwd: ws.path }) !== null) {
              return { status: "not_found", reason: SECURITY_ERRORS.protectedPath };
            }
            const art = this.buildArtifact(real, stat, { workspaceId: ws.id, source: "viby" });
            return { status: "resolved", artifact: art, related: [art], reason: `Matched file in ${ws.name}.` };
          } catch {
            /* keep searching */
          }
        }
      }
    }

    // 2. Gather ranked candidates from (a) recorded artifacts, (b) recent CLI/Viby text mentions, (c) workspace scan.
    interface Scored {
      artifact: ViewerArtifact;
      score: number;
      tier: number;
    }
    const byPath = new Map<string, Scored>();
    const now = this.core.now().getTime();

    const consider = (art: ViewerArtifact, baseScore: number, tier: number) => {
      if (!isPreviewableFileKind(art.kind)) return;
      if (!matchesViewerKind(art.kind, kindFilter)) return;
      if (query) {
        const qLower = query.toLowerCase();
        const hay = `${art.name} ${art.relPath ?? ""} ${art.title ?? ""}`.toLowerCase();
        const words = qLower.split(/[\s_-]+/).filter((w) => w.length >= 2);
        const exactName = art.name.toLowerCase() === qLower || (art.relPath?.toLowerCase() === qLower);
        const contains = hay.includes(qLower) || (words.length > 0 && words.every((w) => hay.includes(w)));
        if (!exactName && !contains) return;
        if (exactName) baseScore += 80;
        else baseScore += 30;
      }
      const ageMs = Math.max(0, now - Math.max(art.addedAt, art.mtimeMs));
      const recencyBonus = ageMs < 60_000 ? 35 : ageMs < 5 * 60_000 ? 25 : ageMs < 30 * 60_000 ? 12 : 0;
      const wsBonus = targetWsId && art.workspaceId === targetWsId ? 20 : 0;
      const ptyBonus = targetPtyId && art.ptyId === targetPtyId ? 20 : 0;
      const visualBonus = art.kind === "image" || art.kind === "video" || art.kind === "pdf" || art.kind === "model3d" ? 8 : 0;
      const total = baseScore + recencyBonus + wsBonus + ptyBonus + visualBonus;
      const prev = byPath.get(art.path);
      if (!prev || total > prev.score) {
        byPath.set(art.path, { artifact: art, score: total, tier });
      }
    };

    // 2a. Recorded Viewer/CLI artifacts
    const recordedPaths = new Set<string>();
    let maxRecordedMtimeMs = 0;
    for (let i = 0; i < this.artifacts.length; i += 1) {
      const item = this.artifacts[i];
      try {
        const real = fs.realpathSync(item.path);
        const stat = fs.statSync(real);
        if (!stat.isFile()) continue;
        if (matchProtectedPath(real, protectedList, { homeDir: home }) !== null) continue;
        recordedPaths.add(real);
        if (matchesViewerKind(item.kind, kindFilter) && stat.mtimeMs > maxRecordedMtimeMs) {
          maxRecordedMtimeMs = stat.mtimeMs;
        }
        const sourceScore = item.source === "cli" ? 110 : item.source === "viby" ? 95 : 85;
        consider({ ...item, path: real, size: stat.size, mtimeMs: stat.mtimeMs }, sourceScore - Math.min(i * 2, 20), 1);
      } catch {
        /* file removed */
      }
    }

    // 2b. Paths mentioned in recent CLI replies / crew reports / terminal outputs / Viby turns
    const searchDirs = [baseDir, ...(targetWs ? [targetWs.path] : []), ...wsFile.workspaces.map((w) => w.path)];
    const uniqueDirs = [...new Set(searchDirs.filter(Boolean))];
    for (let tIdx = 0; tIdx < (input.recentTexts?.length ?? 0); tIdx += 1) {
      const block = input.recentTexts![tIdx];
      if (!block) continue;
      const lines = block.split(/\r?\n/).slice(-120);
      for (const line of lines) {
        const cands = extractTerminalFileCandidates(line);
        for (const cand of cands) {
          for (const dir of uniqueDirs) {
            const resolved = resolveTerminalFileLink(cand.rawPath, dir, protectedList, home);
            if (!resolved || resolved.blocked || resolved.kind === "dir" || !isPreviewableFileKind(resolved.kind)) continue;
            try {
              const stat = fs.statSync(resolved.path);
              const art = this.buildArtifact(resolved.path, stat, {
                workspaceId: targetWsId,
                ptyId: targetPtyId,
                source: "scan",
                addedAt: now - tIdx * 1000,
              });
              const freshBoost = maxRecordedMtimeMs > 0 && !recordedPaths.has(art.path) && art.mtimeMs > maxRecordedMtimeMs + 1000 ? 35 : 0;
              consider(art, 105 - Math.min(tIdx * 8, 32) + freshBoost, 2);
              break;
            } catch {
              /* ignore */
            }
          }
        }
      }
    }

    // 2c. Bounded scan of the target workspace (and fallback workspaces if none matched yet)
    const workspacesToScan = targetWs ? [targetWs] : wsFile.workspaces.slice(0, 3);
    for (const ws of workspacesToScan) {
      const scanned = await scanRecentWorkspaceArtifactsAsync(ws.path, protectedList, home, {
        workspaceId: ws.id,
        workspaceName: ws.name,
        limit: 25,
        preferVisual: !query && (!kindFilter || kindFilter !== "text"),
      });
      for (const art of scanned) {
        // A brand-new unviewed file written strictly after previously viewed files should win "show that in the viewer".
        const freshUnviewedBoost =
          maxRecordedMtimeMs > 0 && !recordedPaths.has(art.path) && art.mtimeMs > maxRecordedMtimeMs + 1000 ? 72 : 0;
        consider(art, 60 + freshUnviewedBoost, 3);
      }
    }

    const ranked = [...byPath.values()].sort(
      (a, b) => b.score - a.score || b.artifact.mtimeMs - a.artifact.mtimeMs,
    );
    if (!ranked.length) {
      return {
        status: "not_found",
        reason: query
          ? `Could not find a viewable file matching "${query}".`
          : kindFilter
            ? `No recent ${kindFilter} files were found to show in the Viewer.`
            : "No recent generated files were found to show in the Viewer.",
      };
    }

    const top = ranked[0];
    if (ranked.length === 1) {
      return { status: "resolved", artifact: top.artifact, related: [top.artifact], reason: "Matched single candidate." };
    }

    const second = ranked[1];
    // Clear winner if score leads decisively or exact filename matched.
    if (top.score - second.score >= 18) {
      return {
        status: "resolved",
        artifact: top.artifact,
        related: ranked.slice(0, 12).map((r) => r.artifact),
        reason: "Resolved top recent artifact.",
      };
    }

    // Sibling batch: multiple close candidates of the same kind in the same folder generated together -> open newest with full batch in filmstrip!
    const topDir = path.dirname(top.artifact.path);
    const sameBatch = ranked.filter(
      (r) =>
        path.dirname(r.artifact.path) === topDir &&
        r.artifact.kind === top.artifact.kind &&
        Math.abs(r.artifact.mtimeMs - top.artifact.mtimeMs) <= BATCH_WINDOW_MS,
    );
    if (sameBatch.length >= 2 && sameBatch.some((r) => r.artifact.path === second.artifact.path)) {
      return {
        status: "resolved",
        artifact: top.artifact,
        related: sameBatch.slice(0, 20).map((r) => r.artifact),
        reason: `Opened newest of ${sameBatch.length} related files in the same folder.`,
      };
    }

    // Genuine ambiguity across different folders/workspaces/kinds with close scores -> ask the user sensibly!
    const closeCandidates = ranked.filter((r) => top.score - r.score < 18).slice(0, 5).map((r) => r.artifact);
    return {
      status: "ambiguous",
      candidates: closeCandidates,
      reason: `Found ${closeCandidates.length} recent files that could match.`,
    };
  }
}
