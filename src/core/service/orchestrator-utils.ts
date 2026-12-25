import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { humanizeCommandLabel } from "../../shared/command-risk.js";
import { stepCondition } from "../../shared/computer-use.js";
import { looksLikeSecret } from "../../shared/memory.js";
import { localStamp } from "../../shared/reminders.js";
import { containsSecret, REDACTED } from "../../shared/secret-scrub.js";
import { cutText } from "../../shared/text.js";
import { runGit } from "../git.js";
import { TASTE_HEADING, formatSettingsRules, messageLines, plannerLibrary, runningState, type OrchestratorCheck, type OrchestratorStep, type PlanContext, type PlanSettingsContext } from "../orchestrator.js";
import { textTouchesProtectedPath } from "../protected-paths.js";
import type { ApplyResult } from "../worktrees.js";
import type { ServiceCore } from "./core.js";

/** The size a terminal starts at before its pane in Code resizes it. */
export const START_SIZE = { cols: 120, rows: 32 };
/** Folders on disk a lookup names at most, and how long it may look for them. */
export const LOOKUP_FOLDERS = 8;
export const LOOKUP_WALK_MS = 3000;

/** A folder written from home (`~/x`), read from this machine's home: the store's own reading of one. */
export { fromHome as expandHome } from "../store/fields.js";
export { parseRailView } from "../../shared/orchestrator-settings.js";

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Resolve symlinks on both paths so a symlink inside `parent` cannot escape outside it. */
export function realInside(parent: string, child: string): string | null {
  try {
    const realParent = fs.realpathSync(parent);
    const realChild = fs.realpathSync(child);
    return isInside(realParent, realChild) ? realChild : null;
  } catch {
    return null;
  }
}

export function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${cutText(line, max - 1).trimEnd()}…` : line;
}

/** Why these words may not go to another CLI, or from one to Viby: a secret is in them, or a protected path. Null when they may. */
export function unfit(core: ServiceCore, text: string): "secret" | "path" | null {
  if (looksLikeSecret(text) || containsSecret(text)) return "secret";
  for (const token of core.ptyTokens.values()) if (token && text.includes(token)) return "secret";
  return textTouchesProtectedPath(text, core.store.readSettings().security.protectedPaths) ? "path" : null;
}

export function gitIn(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return runGit(args, { cwd, timeoutMs: 5000, maxBuffer: 4 * 1024 * 1024 });
}

/** A repository with at least one commit, which a copy can be made from. */
export async function hasCommit(folder: string): Promise<boolean> {
  return (await gitIn(["rev-parse", "--verify", "-q", "HEAD"], folder)).code === 0;
}

/** A task or routine step that is waiting for its folder (core.orchWaitsTurn). */
export function waitsTurn(behind: readonly string[]): string {
  return `Waiting for ${behind.join(", ") || "another CLI"} in that folder; it starts on its own once it's quiet.`;
}

/** Files changed and not committed in a repository (new ones included); 0 when git can't say. */
export async function uncommitted(folder: string): Promise<number> {
  const status = await gitIn(["status", "--porcelain", "--untracked-files=normal"], folder);
  return status.code === 0 ? status.stdout.split("\n").filter(Boolean).length : 0;
}

export function tildify(folder: string): string {
  const home = os.homedir();
  return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
}

/** Replace a planned placeholder id (`new:<stepId>`) across all later steps in the same turn. */
export function substitutePlannedId(
  steps: OrchestratorStep[] | undefined,
  placeholder: string,
  realId: string,
  extraPath?: string,
): void {
  if (!steps) return;
  for (const later of steps) {
    if (later.workspaceId === placeholder) later.workspaceId = realId;
    if (later.target === placeholder) later.target = realId;
    if (later.agentId === placeholder) later.agentId = realId;
    if (later.taskId === placeholder) later.taskId = realId;
    if (later.places?.includes(placeholder)) {
      later.places = later.places.map((p) => (p === placeholder ? (extraPath ?? realId) : p));
    }
    if (later.skills?.includes(placeholder)) {
      later.skills = later.skills.map((s) => (s === placeholder ? realId : s));
    }
    if (later.agents?.includes(placeholder)) {
      later.agents = later.agents.map((a) => (a === placeholder ? realId : a));
    }
    if (later.route) {
      let changed = false;
      const nextRoute: Record<string, string> = {};
      for (const [key, val] of Object.entries(later.route)) {
        if (val === placeholder) {
          nextRoute[key] = realId;
          changed = true;
        } else {
          nextRoute[key] = val;
        }
      }
      if (changed) later.route = nextRoute;
    }
  }
}

export function formatApplyResult(result: ApplyResult, cleanLabel: string): string {
  if (result.conflicts.length) {
    const before = result.unresolved ?? [];
    if (before.length === result.conflicts.length && !result.files.length) {
      return `Not applied: conflict markers from an earlier Apply are still in ${before.slice(0, 5).join(", ")}${before.length > 5 ? "…" : ""}. They are resolved in the workspace first; the copy stays until then.`;
    }
    return `Applied with conflicts to sort out in ${result.conflicts.slice(0, 5).join(", ")}${result.conflicts.length > 5 ? "…" : ""}. The copy stays until they are.`;
  }
  if (result.pulled) {
    const { branch, upstream, alreadyUpToDate } = result.pulled;
    const head = alreadyUpToDate ? `Already merged in ${branch}.` : `Already merged on ${upstream}; fast-forwarded ${branch}.`;
    if (result.left) {
      return `${head} Ignored files stay in the copy (${result.left.files.slice(0, 5).join(", ")}${result.left.files.length > 5 ? "…" : ""}) at ${result.left.folder} until discarded.`;
    }
    return `${head} The copy is gone.`;
  }
  if (result.left) {
    return `Applied as uncommitted changes. Ignored files stay in the copy (${result.left.files.slice(0, 5).join(", ")}${result.left.files.length > 5 ? "…" : ""}) at ${result.left.folder} until discarded.`;
  }
  return cleanLabel;
}

export interface LiveSectionFingerprints {
  clis: string;
  workspaces: string;
  running: string;
  messages: string;
  copies: string;
  watch: string;
  proactive: string;
  rambles: string;
}

export function liveSectionFingerprints(context: PlanContext): LiveSectionFingerprints {
  return {
    clis: JSON.stringify([context.defaultEngine, context.engines.map(({ id, label, available }) => [id, label, available])]),
    workspaces: JSON.stringify(context.workspaces.map((w) => `${w.id}:${w.name}:${w.folder}:${w.git}`)),
    running: JSON.stringify(context.running.map((r) => `${r.id}:${r.engine}:${r.workspace}:${r.working ? 1 : 0}:${r.waiting ?? ""}:${r.doing ?? ""}:${r.background ?? ""}:${r.branch ?? ""}:${r.asked ?? ""}`)),
    // Without their ages, and without how long a CLI has been at something: those change by themselves.
    messages: JSON.stringify([(context.messages ?? []).map((m) => [m.id, m.waits, m.text]), context.circles ?? []]),
    copies: JSON.stringify((context.copies ?? []).map((c) => `${c.id}:${c.name}:${c.branch}:${c.workspace}`)),
    watch: JSON.stringify(context.watch ?? null),
    proactive: JSON.stringify([context.proactiveRules ?? [], context.activeProactive ?? null]),
    rambles: JSON.stringify((context.rambles ?? []).map((r) => `${r.title}:${r.targetKind}:${r.targetName}`)),
  };
}

/** Compact fingerprint of workspaces, live sessions, and review copies so cached planners hear deltas. */
export function liveStateFingerprint(context: PlanContext): string {
  const s = liveSectionFingerprints(context);
  return JSON.stringify([s.clis, s.workspaces, s.running, s.messages, s.copies, s.watch, s.proactive, s.rambles]);
}

export function formatLiveUpdate(context: PlanContext, prev?: LiveSectionFingerprints | null): string {
  const cur = liveSectionFingerprints(context);
  const lines: string[] = [];
  if (!prev || prev.clis !== cur.clis) {
    const clis = context.engines.filter((e) => e.available).map((e) => `${e.id} (${e.label})${context.defaultEngine === e.id ? " [default]" : ""}`).join(", ");
    lines.push(`- Available CLIs: ${clis || "none"}`);
  }
  if (!prev || prev.workspaces !== cur.workspaces) {
    const workspaces = context.workspaces.length ? context.workspaces.map((w) => `${w.name} (${w.folder})`).join(", ") : "none";
    lines.push(`- Workspaces: ${workspaces}`);
  }
  if (!prev || prev.running !== cur.running) {
    const running = context.running.length
      ? context.running
          .map(
            (r) =>
              `${r.id} (${r.engine} in ${r.workspace}, ${runningState(r)}${r.branch ? `, ${r.branch}` : ""}${r.asked ? `; asked: ${r.asked}` : ""})`,
          )
          .join("; ")
      : "none";
    lines.push(`- Running: ${running}`);
  }
  if (prev ? prev.messages !== cur.messages : context.messages?.length) {
    lines.push(`- Messages that wait, written by programs: ${messageLines(context).join("; ") || "none"}`);
  }
  if (!prev || prev.copies !== cur.copies) {
    const copies = context.copies?.length ? context.copies.map((c) => `${c.id} (${c.name}, ${c.branch} from ${c.workspace})`).join(", ") : "none";
    lines.push(`- Copies waiting for review: ${copies}`);
  }
  if (prev ? prev.watch !== cur.watch : Boolean(context.watch)) {
    lines.push(
      context.watch
        ? `- Watch: until ${new Date(context.watch.until).toISOString()} over ${context.watch.over.join(", ") || "closed CLIs"}; goal ${JSON.stringify(cutText(context.watch.goal, 240))}; allowed ${context.watch.allowed.join(", ") || "none"}; waiting ${context.watch.needs}`
        : "- Watch: off",
    );
  }
  if (prev ? prev.proactive !== cur.proactive : Boolean(context.proactiveRules?.length || context.activeProactive)) {
    const rules = context.proactiveRules?.length
      ? context.proactiveRules.map((r) => `${r.id}: ${r.name} (${r.active ? "active" : "paused"})`).join("; ")
      : "none";
    const activeCall = context.activeProactive ? `; latest call (${context.activeProactive.workspace}): ${context.activeProactive.summary}` : "";
    lines.push(`- Proactive voice: rules ${rules}${activeCall}`);
  }
  if (prev ? prev.rambles !== cur.rambles : Boolean(context.rambles?.length)) {
    const rambles = context.rambles?.length
      ? context.rambles.map((item) => `${JSON.stringify(item.title)} [${item.targetKind === "general" ? "general" : `${item.targetKind}: ${item.targetName}`}]`).join("; ")
      : "none";
    lines.push(`- RambleVibes inbox: ${rambles}`);
  }
  return lines.length ? `(Updated live state:\n${lines.join("\n")})` : "";
}

export interface LibrarySectionFingerprints {
  agents: string;
  skills: string;
  routines: string;
  tasks: string;
  chats: string;
  runs: string;
  reminders: string;
}

const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

export function librarySectionFingerprints(context: PlanContext): LibrarySectionFingerprints {
  const lib = plannerLibrary(context);
  const empty = context.unreadable?.length ? "- unavailable or empty" : "- none";
  return {
    agents: shortHash(lib.agents || empty),
    skills: shortHash(lib.skills || empty),
    routines: shortHash(lib.routines || empty),
    tasks: shortHash(lib.tasks || empty),
    chats: shortHash(lib.chats || empty),
    runs: shortHash(lib.runs || empty),
    reminders: shortHash(lib.reminders || empty),
  };
}

/** Compact fingerprint of saved library items so a resumed planner notices changes between turns. */
export function libraryFingerprint(context: PlanContext): string {
  // Store only a digest in the conversation, never a second copy of the library.
  const s = librarySectionFingerprints(context);
  return createHash("sha256").update(`${s.agents}:${s.skills}:${s.routines}:${s.tasks}:${s.chats}:${s.runs}:${s.reminders}`).digest("hex").slice(0, 16);
}

export function formatLibraryUpdate(context: PlanContext, prev?: LibrarySectionFingerprints | null): string {
  const lib = plannerLibrary(context);
  const cur = librarySectionFingerprints(context);
  const empty = context.unreadable?.length ? "- unavailable or empty" : "- none";
  const sections: Array<[keyof LibrarySectionFingerprints, string, string]> = [
    ["agents", "Agents:", lib.agents || empty],
    ["skills", "Skills:", lib.skills || empty],
    ["routines", "Routines:", lib.routines || empty],
    ["tasks", "Tasks:", lib.tasks || empty],
    ["chats", "Chats:", lib.chats || empty],
    ["runs", "Recent runs:", lib.runs || empty],
    ["reminders", "Reminders:", lib.reminders || empty],
  ];
  const body: string[] = [];
  for (const [key, header, content] of sections) {
    if (!prev || prev[key] !== cur[key]) body.push(header, content);
  }
  return body.length ? ["(Updated library state:", ...body, ")"].join("\n") : "";
}

export function formatSettingsUpdate(settings: PlanSettingsContext, prevLines?: readonly string[] | null): string {
  const nextLines = formatSettingsRules(settings, { slim: true });
  const changed = prevLines ? nextLines.filter((line) => !prevLines.includes(line)) : nextLines;
  return changed.length ? `(Updated settings:\n${changed.join("\n")})` : "";
}

export function memoryFingerprint(memory: string): string {
  return createHash("sha256").update(memory).digest("hex").slice(0, 12);
}

export function formatMemoryUpdate(memory: string): string {
  return `(Updated Viby memory (~/.config/vibeforge/viby.md):\n${memory.trim() || "(empty)"})`;
}

/** The person reacted to an answer since this session was last told: the whole of it again, as it is short. */
export function formatTasteUpdate(taste: readonly string[]): string {
  return `(${TASTE_HEADING}\n${taste.length ? taste.join("\n") : "(none now)"})`;
}

/**
 * The time, ahead of every request: the planner has no clock, and a resumed session may be days old.
 * The weekday and offset save it working them out.
 */
export function nowLine(now: Date): string {
  const offset = -now.getTimezoneOffset();
  const two = (value: number) => String(value).padStart(2, "0");
  const utc = `UTC${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `(Now: ${now.toLocaleDateString("en", { weekday: "long" })} ${localStamp(now)}, ${zone ? `${zone}, ` : ""}${utc}.)`;
}

/** Parse optional `:start[-end]` or `#Lstart[-Lend]` line-range suffix from an inspect file path. */
export function parseFileAndRange(raw: string): { file: string; range?: { start: number; end: number } } {
  const trimmed = raw.trim();
  const hashMatch = /^(.+?)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (hashMatch) {
    const start = Math.max(1, Number(hashMatch[2]));
    const end = Math.max(start, Number(hashMatch[3] ?? hashMatch[2]));
    return { file: hashMatch[1].trim(), range: { start, end: Math.min(end, start + 240) } };
  }
  const colonMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (colonMatch) {
    const start = Math.max(1, Number(colonMatch[2]));
    const end = Math.max(start, Number(colonMatch[3] ?? colonMatch[2]));
    return { file: colonMatch[1].trim(), range: { start, end: Math.min(end, start + 240) } };
  }
  return { file: trimmed };
}

const SENSITIVE_INSPECT_DIRS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".docker"]);
const SAFE_ENV_SAMPLES = /^\.env\.(?:example|sample|template)$/i;

export function isSensitiveInspectPath(rel: string): boolean {
  const parts = rel.split("/").filter(Boolean);
  if (parts.some((part) => SENSITIVE_INSPECT_DIRS.has(part))) return true;
  const base = (parts.at(-1) ?? "").toLowerCase();
  if (!base) return false;
  if (/^\.env(?:\..+)?$/.test(base) && !SAFE_ENV_SAMPLES.test(base)) return true;
  if (/^\.(?:npmrc|netrc|pypirc|git-credentials|dockercfg)$/.test(base)) return true;
  if (/\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/.test(base)) return true;
  return /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|authorized_keys|known_hosts|credentials(?:\.json)?)$/.test(base);
}

/** The start of a text file, as far as `most` bytes, or why it isn't shown. */
async function readStart(fullPath: string, most: number): Promise<{ text: string } | { reason: string } | null> {
  let handle: fs.promises.FileHandle;
  try {
    // Not waiting for whoever writes to it: opening a named pipe would otherwise never come back.
    handle = await fs.promises.open(fullPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const cap = Math.min(stat.size, most);
    const buf = Buffer.allocUnsafe(cap);
    let offset = 0;
    while (offset < cap) {
      const { bytesRead } = await handle.read(buf, offset, cap - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    return slice.includes(0) ? { reason: "binary file" } : { text: slice.toString("utf8") };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The start of a text file, or some of its lines with their numbers. `clean` gets the text before
 * anything is cut off or numbered, so it can find what goes over several lines or past the end.
 */
export async function readBoundedInspectText(
  fullPath: string,
  range?: { start: number; end: number },
  clean: (text: string) => string = (text) => text,
): Promise<{ text: string } | { reason: string } | null> {
  const read = await readStart(fullPath, range ? 1024 * 1024 : 16 * 1024);
  if (!read || "reason" in read) return read;
  const text = clean(read.text);
  if (!range) return { text: text.slice(0, 8000) };
  const lines = text.split(/\r?\n/);
  // Something over several lines was blanked: from there on the numbers would be wrong.
  const shifted = lines.length !== read.text.split(/\r?\n/).length;
  const start = Math.max(1, range.start);
  const end = Math.min(lines.length, range.end);
  if (start > lines.length) return { text: `(File has ${lines.length} lines; requested line ${start}.)` };
  const numbered = lines
    .slice(start - 1, end)
    .map((line, i) => (shifted ? line : `L${start + i}: ${line}`))
    .join("\n");
  return { text: numbered.slice(0, 8000) };
}

/**
 * Every line of a text file's first `most` bytes, each as `clean` leaves it: also one that only the
 * others give away, as a line of a key. Null when there are none to show.
 */
export async function readCleanLines(fullPath: string, most: number, clean: (text: string) => string): Promise<string[] | null> {
  const read = await readStart(fullPath, most);
  if (!read || "reason" in read) return null;
  const kept = new Set(clean(read.text).split(/\r?\n/));
  return read.text.split(/\r?\n/).map((line) => {
    if (kept.has(line)) return line;
    const alone = clean(line);
    return alone === line ? REDACTED : alone;
  });
}

function cleanStepError(raw: string): string {
  return raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").split(/\r?\n\s+at\s+/)[0].trim();
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** Concise human-readable description of a single plan step for outcome summaries (never raw internal ids). */
export function describeStepBrief(step: OrchestratorStep): string {
  const target = step.name || step.asked || "";
  switch (step.kind) {
    case "memory": {
      const act = (step.action || "append").toLowerCase();
      if (act === "clear") return "cleared Viby memory";
      if (act === "set") return "updated Viby memory";
      return "saved to Viby memory";
    }
    case "tell":
      return target ? `messaged ${target}` : "messaged CLI";
    case "watch": {
      const act = (step.action || "start").toLowerCase();
      if (act === "stop") return "stopping Watch";
      if (act === "change") return "updating Watch";
      return "starting Watch";
    }
    case "start":
      return target ? `started ${target}` : "started CLI";
    case "stop":
      return target ? `stopped ${target}` : "stopped CLI";
    case "reminder":
      return target ? `reminder (${oneLine(target, 50)})` : "reminder";
    case "settings":
      return target ? `settings (${oneLine(target, 50)})` : "settings";
    case "command":
      return humanizeCommandLabel(step.prompt || step.asked || step.target);
    case "inspect":
      return target ? `checked ${oneLine(target, 50)}` : "inspection";
    case "lookup":
      return target ? `looked up ${oneLine(target, 50)}` : "lookup";
    case "web":
      return target ? `web (${oneLine(target, 50)})` : "web check";
    case "verify":
      return target ? `verified ${oneLine(target, 50)}` : "verification";
    case "show":
      return target ? `opened ${oneLine(target, 50)}` : "navigation";
    default:
      return target ? oneLine(target, 60) : step.kind;
  }
}

/**
 * Plain-language summary when a multi-step plan has partial or total failures.
 * Single-step failures with nothing else completed return the clean error directly;
 * partial failures explicitly report what succeeded alongside what failed and why.
 */
export function summarizePlanOutcome(steps: readonly OrchestratorStep[], opts: { fixFirst: string }): string {
  const done: OrchestratorStep[] = [];
  const failed: OrchestratorStep[] = [];
  const skipped: OrchestratorStep[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.state === "done") {
      // Omit conditional fallback steps that were no-ops ("Skipped (previous step...)").
      if (!step.result?.startsWith("Skipped (")) done.push(step);
      continue;
    }
    if (step.state === "failed") {
      const next = steps[i + 1];
      if (next && stepCondition(next.options) === "failed" && next.state === "done") continue;
      failed.push(step);
      continue;
    }
    if (step.state === "skipped") skipped.push(step);
  }
  if (!failed.length && !skipped.length) return "";
  if (!done.length && failed.length === 1) {
    return cleanStepError(failed[0].error || "") || opts.fixFirst;
  }
  const parts: string[] = [];
  if (done.length) {
    parts.push(`Done: ${joinList(done.map(describeStepBrief))}.`);
  }
  if (failed.length) {
    const failedParts = failed.map((step) => {
      const err = cleanStepError(step.error || "") || opts.fixFirst;
      return `${describeStepBrief(step)} — ${err}`;
    });
    parts.push(`Failed: ${failedParts.join("; ")}${failedParts[failedParts.length - 1]?.endsWith(".") ? "" : "."}`);
  }
  if (skipped.length) {
    const skipNote = skipped.length === 1 && skipped[0].error ? `${describeStepBrief(skipped[0])} (${cleanStepError(skipped[0].error)})` : joinList(skipped.map(describeStepBrief));
    parts.push(`Skipped: ${skipNote}.`);
  }
  return parts.join(" ");
}

/** Plain-language summary when read/command/data steps completed with an empty `turn.text`. */
export function summarizeCompletedSteps(steps: readonly OrchestratorStep[]): string {
  const meaningful = steps.filter(
    (step) =>
      step.state === "done" &&
      !step.result?.startsWith("Skipped (") &&
      ["inspect", "lookup", "web", "command", "verify", "memory", "reminder", "watch", "settings"].includes(step.kind),
  );
  if (!meaningful.length) return "";
  return meaningful
    .map((step) => {
      const label = describeStepBrief(step);
      const res = step.result ? oneLine(step.result, 140) : "";
      if (!res) return `${label[0].toUpperCase()}${label.slice(1)}.`;
      if (step.kind === "memory" || step.kind === "reminder" || step.kind === "settings") return res;
      return `${label[0].toUpperCase()}${label.slice(1)}: ${res}`;
    })
    .join(" ");
}

/**
 * Plain-language fallback when the observe-then-synthesize loop cannot complete a follow-up turn
 * (timeout, sign-in, planner error, empty follow-up reply, or inspection round cap).
 */
export function summarizeInterruptedChecks(
  checks: readonly OrchestratorCheck[],
  executed: readonly OrchestratorStep[],
  reason: string,
): string {
  const ran: string[] = [];
  for (const step of executed) {
    if (step.state === "done" && !step.result?.startsWith("Skipped (")) {
      const label = describeStepBrief(step);
      ran.push(step.result ? `${label} (${oneLine(step.result, 80)})` : label);
    }
  }
  for (const check of checks) {
    const label = check.kind === "command" ? humanizeCommandLabel(check.label) : check.label;
    const summary = check.summary ? oneLine(check.summary, 90) : "";
    ran.push(summary ? `${label} (${summary})` : label);
  }
  const cleanReason = reason.trim().replace(/[.]+$/, "");
  if (!ran.length) {
    return cleanReason ? `I couldn't finish the answer because ${cleanReason}.` : "I couldn't finish the answer.";
  }
  const shown = ran.slice(0, 4);
  const more = ran.length > 4 ? ` and ${ran.length - 4} more` : "";
  return `I ran ${joinList(shown)}${more}, but stopped before finishing the answer because ${cleanReason}. Open a chip below to see the full output.`;
}
