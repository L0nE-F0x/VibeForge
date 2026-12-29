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

function capitalizeFirst(text: string): string {
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : "";
}

function ensureSentenceEnd(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const UI_CAPTURE_TARGETS = new Set(["app-ui", "browser-ui", "screen", "desktop", "zoom", "screenshot", "capture", "window"]);
const RAW_CAPTURE_RECEIPT_RE =
  /^(?:checked\s+(?:app-ui|browser-ui|screen|desktop|zoom|window)\s*:\s*)?(?:captured\s+(?:app|window|browser|desktop|screen|region|zoom)(?:\s*(?:\([^)]*\)|#\d+))?\.?|screenshot\s+captured(?:\s*\([^)]*\))?\.?|surface:\s*(?:app|browser|desktop)\b.*)$/i;
const INLINE_CAPTURE_NOISE_RE =
  /(?:checked\s+(?:app-ui|browser-ui|screen|desktop|zoom|window)\s*:\s*)?captured\s+(?:app|window|browser|desktop|screen|region|zoom)(?:\s*(?:\([^)]*\)|#\d+))?\.?/gi;

/** Whether a string is purely a raw UI screenshot/capture receipt rather than a user-facing finding. */
export function isRawCaptureReceipt(text: string | null | undefined): boolean {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return false;
  if (RAW_CAPTURE_RECEIPT_RE.test(trimmed)) return true;
  return trimmed.replace(INLINE_CAPTURE_NOISE_RE, "").replace(/[\s·,:;-]+/g, "").length === 0;
}

/** Remove raw UI capture receipt fragments ("Checked app-ui: Captured app (1568x855)") from prose. */
export function stripCaptureNoise(text: string): string {
  return text
    .replace(INLINE_CAPTURE_NOISE_RE, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^\s*[,;:·-]+\s*/, "")
    .trim();
}

/** Whether an inspect step is a raw UI screenshot/capture rather than a textual data inspection. */
export function isUiCaptureStep(step: OrchestratorStep): boolean {
  if (step.kind !== "inspect") return false;
  const fields = [step.action, step.target, step.asked].map((v) => (v ?? "").trim().toLowerCase());
  if (fields.some((v) => UI_CAPTURE_TARGETS.has(v))) return true;
  return Boolean(step.result && isRawCaptureReceipt(step.result));
}

/** Whether an inspect check chip is purely a raw UI screenshot/capture receipt. */
export function isUiCaptureCheck(check: OrchestratorCheck): boolean {
  if (check.kind !== "inspect") return false;
  const label = check.label.trim().toLowerCase();
  if (UI_CAPTURE_TARGETS.has(label) && (!check.summary.trim() || isRawCaptureReceipt(check.summary))) return true;
  return isRawCaptureReceipt(check.summary);
}

/** Whether a step launches asynchronous ongoing work ("started and working") rather than a synchronous completion. */
export function isAsyncLaunchStep(step: OrchestratorStep): boolean {
  if (step.kind === "start" || step.kind === "adopt" || step.kind === "shell") return true;
  const act = (step.action || "").trim().toLowerCase();
  if (step.kind === "run") return act === "continue";
  if (step.kind === "workbench") return /^continue[- ]?cutoff$/.test(act);
  if (step.kind === "chat") return act === "send" || act === "continue" || act === "create-with-prompt";
  if (step.kind === "task") return act === "run" || act === "create-run" || act === "run-now" || act === "continue";
  if (step.kind === "routine") return act === "run";
  if (step.kind === "command") return /\bbackground\s*=\s*(?:true|1|yes)\b/i.test(step.options ?? "");
  return false;
}

const INTERNAL_ID_TOKEN_RE = /^(?:pty-[a-z0-9_-]+|new:[a-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function cleanHumanTarget(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || INTERNAL_ID_TOKEN_RE.test(trimmed)) return "";
  return oneLine(trimmed, 50);
}

/** Concise human-readable description of a single plan step for outcome summaries (never raw internal ids). */
export function describeStepBrief(step: OrchestratorStep): string {
  const target = cleanHumanTarget(step.name || step.asked);
  const act = (step.action || "").trim().toLowerCase();
  switch (step.kind) {
    case "memory": {
      const mode = act || "append";
      if (mode === "clear") return "cleared Viby memory";
      if (mode === "set") return "updated Viby memory";
      return "saved to Viby memory";
    }
    case "tell":
      return target ? `messaged ${target}` : "messaged CLI";
    case "watch": {
      const mode = act || "start";
      if (mode === "stop") return "stopping Watch";
      if (mode === "change") return "updating Watch";
      return "starting Watch";
    }
    case "start":
      return target ? `started ${target}` : "started CLI";
    case "stop":
      return target ? `stopped ${target}` : "stopped CLI";
    case "adopt":
      return target ? `moved ${target}` : "moved session";
    case "talk": {
      if (act === "auto-reply") return target ? `enabled auto-reply for ${target}` : "enabled auto-reply";
      if (act === "stop-auto-reply") return target ? `stopped auto-reply for ${target}` : "stopped auto-reply";
      if (act === "draft") return target ? `drafted reply for ${target}` : "drafted reply";
      if (act === "dismiss") return target ? `dismissed question for ${target}` : "dismissed question";
      if (act === "answer") return target ? `answered ${target}` : "answered question";
      if (act === "edit") return "edited waiting message";
      if (act === "withdraw") return "withdrew waiting message";
      if (act === "go-on") return "released waiting message";
      if (act === "stop") return target ? `stopped talk for ${target}` : "stopped talk";
      return target ? `coordinated ${target}` : "agent talk";
    }
    case "workspace": {
      const mode = act || "create";
      if (mode === "create") return target ? `created workspace ${target}` : "created workspace";
      if (mode === "rename") return target ? `renamed workspace ${target}` : "renamed workspace";
      if (mode === "remove") return target ? `removed workspace ${target}` : "removed workspace";
      if (mode === "move") return target ? `moved workspace ${target}` : "moved workspace";
      if (mode === "copy-setup") return target ? `updated copy setup for ${target}` : "updated copy setup";
      if (mode === "mute") return target ? `muted workspace ${target}` : "muted workspace";
      if (mode === "unmute") return target ? `unmuted workspace ${target}` : "unmuted workspace";
      if (mode === "select") return target ? `selected workspace ${target}` : "selected workspace";
      if (mode === "open-branch") return target ? `opened branch ${target}` : "opened branch";
      if (mode === "category-create") return target ? `created category ${target}` : "created category";
      if (mode === "category-rename") return target ? `renamed category ${target}` : "renamed category";
      if (mode === "category-move") return target ? `moved category ${target}` : "moved category";
      if (mode === "category-delete") return target ? `deleted category ${target}` : "deleted category";
      if (mode === "category-assign") return target ? `assigned category for ${target}` : "assigned workspace category";
      if (mode === "category-unassign") return target ? `unassigned category for ${target}` : "unassigned workspace category";
      return target ? `workspace ${target}` : "workspace";
    }
    case "agent": {
      if (act === "create") return target ? `created agent ${target}` : "created agent";
      if (act === "edit") return target ? `updated agent ${target}` : "updated agent";
      if (act === "delete") return target ? `deleted agent ${target}` : "deleted agent";
      if (act === "drop-proposal") return target ? `dropped memory proposal for ${target}` : "dropped memory proposal";
      if (act === "keep-proposal") return target ? `keeping memory proposal for ${target}` : "keeping memory proposal";
      if (act.startsWith("memory-")) return target ? `updated memory for ${target}` : "updated agent memory";
      return target ? oneLine(target, 60) : "agent";
    }
    case "skill": {
      if (act === "create") return target ? `created skill ${target}` : "created skill";
      if (act === "edit") return target ? `updated skill ${target}` : "updated skill";
      if (act === "delete") return target ? `deleted skill ${target}` : "deleted skill";
      return target ? oneLine(target, 60) : "skill";
    }
    case "routine": {
      if (act === "apply") return target ? `applied routine changes (${target})` : "applied routine changes";
      if (act === "discard") return target ? `discarded routine copy (${target})` : "discarded routine copy";
      if (act === "create") return target ? `created routine ${target}` : "created routine";
      if (act === "edit") return target ? `updated routine ${target}` : "updated routine";
      if (act === "delete") return target ? `deleted routine ${target}` : "deleted routine";
      if (act === "enable") return target ? `enabled routine ${target}` : "enabled routine";
      if (act === "disable") return target ? `disabled routine ${target}` : "disabled routine";
      if (act === "run") return target ? `started routine ${target}` : "started routine";
      return target ? oneLine(target, 60) : "routine";
    }
    case "run": {
      if (act === "restore") return target ? `restored snapshot (${target})` : "restored snapshot";
      if (act === "tidy") return "tidied run storage";
      if (act === "continue") return target ? `continued run ${target}` : "continued run";
      if (act === "stop") return target ? `stopped run ${target}` : "stopped run";
      return target ? oneLine(target, 60) : "run";
    }
    case "task": {
      if (act === "say") return target ? `messaged task ${target}` : "messaged task";
      if (act === "create") return target ? `created task ${target}` : "created task";
      if (act === "create-run") return target ? `created and started task ${target}` : "created and started task";
      if (act === "run") return target ? `started task ${target}` : "started task";
      if (act === "apply") return target ? `applied task changes (${target})` : "applied task changes";
      if (act === "discard") return target ? `discarded task copy (${target})` : "discarded task copy";
      if (act === "delete") return target ? `deleted task ${target}` : "deleted task";
      if (act === "edit") return target ? `updated task ${target}` : "updated task";
      if (act === "stop") return target ? `stopped task ${target}` : "stopped task";
      if (act === "continue") return target ? `continued task ${target}` : "continued task";
      return target ? oneLine(target, 60) : "task";
    }
    case "reminder":
      return target ? `reminder (${target})` : "reminder";
    case "settings":
      return target ? `settings (${target})` : "settings";
    case "command":
      return humanizeCommandLabel(step.prompt || step.asked || step.target);
    case "inspect":
      return target ? `checked ${target}` : "inspection";
    case "lookup":
      return target ? `looked up ${target}` : "lookup";
    case "web":
      return target ? `web (${target})` : "web check";
    case "verify":
      return target ? `verified ${target}` : "verification";
    case "workbench": {
      if (/^continue[- ]?cutoff$/.test(act)) return target ? `continued cut-off sessions in ${target}` : "continued cut-off sessions";
      if (/^close[- ]?panes?$/.test(act)) return target ? `closed panels in ${target}` : "closed panels";
      if (/^tile[- ]?panes?$/.test(act)) return target ? `tiled panels in ${target}` : "tiled panels";
      if (/^one[- ]?row$/.test(act)) return target ? `arranged panels in ${target}` : "arranged panels";
      if (/^(?:viewer[- ]?expand|expand[- ]?viewer)$/.test(act)) return "expanded Viewer";
      if (/^(?:viewer[- ]?full[- ]?screen|full[- ]?screen[- ]?viewer)$/.test(act)) return "opened Viewer in fullscreen";
      if (/^(?:viewer[- ]?restore|restore[- ]?viewer|viewer[- ]?dock)$/.test(act)) return "restored Viewer";
      if (/^viewer[- ]?next$/.test(act)) return "next file in Viewer";
      if (/^viewer[- ]?prev(?:ious)?$/.test(act)) return "previous file in Viewer";
      if (/^(?:viewer|open[- ]?viewer|show[- ]?viewer|view[- ]?file)\b/.test(act)) {
        return target ? `opened ${target} in Viewer` : "opened Viewer";
      }
      if (/^(?:start|run)[- ]?service$/.test(act)) return target ? `started service ${target}` : "started service";
      if (/^(?:stop|kill)[- ]?service$/.test(act)) return target ? `stopped service ${target}` : "stopped service";
      return target ? `workbench (${target})` : act || "workbench";
    }
    case "chat": {
      if (act === "create" || act === "create-with-prompt") return target ? `started chat ${target}` : "started chat";
      if (act === "send" || act === "continue") return target ? `messaged chat ${target}` : "messaged chat";
      if (act === "delete") return target ? `deleted chat ${target}` : "deleted chat";
      return target ? `chat ${target}` : "chat";
    }
    case "show":
      return target ? `opened ${target}` : "navigation";
    default:
      return target ? oneLine(target, 60) : step.kind;
  }
}

/** Add a target/schedule qualifier when multiple steps in one plan share the same brief label. */
export function qualifyStepBrief(step: OrchestratorStep, base: string): string {
  const lower = base.toLowerCase();
  const candidates = [
    cleanHumanTarget(step.asked),
    cleanHumanTarget(step.name),
    step.branch ? oneLine(step.branch.replace(/^vibeforge\//, ""), 40) : "",
    step.schedule ? oneLine(step.schedule, 32) : "",
    step.agents?.length ? `${step.agents.length} session${step.agents.length === 1 ? "" : "s"}` : "",
  ];
  for (const detail of candidates) {
    if (detail && !lower.includes(detail.toLowerCase())) {
      return `${base} (${detail})`;
    }
  }
  return base;
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Plain-language summary when a multi-step plan has partial or total failures.
 * Single-step failures with nothing else completed return the clean error directly;
 * partial failures explicitly separate verified completions from started sessions, qualify
 * colliding labels by sub-target, and state why failed or skipped items did not run.
 */
export function summarizePlanOutcome(steps: readonly OrchestratorStep[], opts: { fixFirst: string }): string {
  const done: OrchestratorStep[] = [];
  const started: OrchestratorStep[] = [];
  const failed: OrchestratorStep[] = [];
  const skipped: OrchestratorStep[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.state === "done") {
      // Omit conditional fallback steps that were no-ops ("Skipped (previous step...)") and raw UI captures.
      if (step.result?.startsWith("Skipped (") || isUiCaptureStep(step)) continue;
      if (isAsyncLaunchStep(step)) started.push(step);
      else done.push(step);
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
  if (!done.length && !started.length && failed.length === 1) {
    return cleanStepError(failed[0].error || "") || opts.fixFirst;
  }

  // Detect colliding base labels across buckets so no action appears identically in Done and Skipped.
  const bucketCounts = new Map<string, number>();
  for (const bucket of [done, started, failed, skipped]) {
    const bucketKeys = new Set(bucket.map((step) => describeStepBrief(step).toLowerCase()));
    for (const key of bucketKeys) bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + 1);
  }
  const labelFor = (step: OrchestratorStep): string => {
    const base = describeStepBrief(step);
    return (bucketCounts.get(base.toLowerCase()) ?? 0) > 1 ? qualifyStepBrief(step, base) : base;
  };

  const parts: string[] = [];
  const succeededLabels = new Set<string>();

  if (done.length) {
    const labels = dedupeStrings(done.map(labelFor));
    for (const l of labels) succeededLabels.add(l.toLowerCase());
    if (labels.length) parts.push(`Done: ${joinList(labels)}.`);
  }
  if (started.length) {
    const labels = dedupeStrings(
      started.map((step) => labelFor(step).replace(/^started\s+/i, "")),
    );
    for (const l of labels) succeededLabels.add(l.toLowerCase());
    if (labels.length) parts.push(`Started and working: ${joinList(labels)}.`);
  }
  if (failed.length) {
    const failedParts = dedupeStrings(
      failed.map((step) => {
        const label = labelFor(step);
        const err = cleanStepError(step.error || "") || opts.fixFirst;
        return `${label} — ${err}`;
      }),
    );
    if (failedParts.length) {
      parts.push(`Failed: ${failedParts.join("; ")}${failedParts[failedParts.length - 1]?.endsWith(".") ? "" : "."}`);
    }
  }
  if (skipped.length) {
    const skipParts = dedupeStrings(
      skipped.map((step) => {
        let label = labelFor(step);
        const reason = cleanStepError(step.error || "");
        if (succeededLabels.has(label.toLowerCase())) {
          label = `additional ${label}`;
          return `${label} (${reason || "target unavailable or prerequisite did not complete"})`;
        }
        return reason ? `${label} (${reason})` : `${label} (target unavailable or prerequisite did not complete)`;
      }),
    );
    if (skipParts.length) {
      parts.push(`Skipped: ${skipParts.join("; ")}.`);
    }
  }
  return parts.join(" ");
}

/** Plain-language summary when read/command/data/watch/talk steps completed with an empty `turn.text`. */
export function summarizeCompletedSteps(steps: readonly OrchestratorStep[]): string {
  const meaningful = steps.filter(
    (step) =>
      step.state === "done" &&
      !step.result?.startsWith("Skipped (") &&
      !isUiCaptureStep(step) &&
      ["inspect", "lookup", "web", "command", "verify", "memory", "reminder", "watch", "settings", "talk"].includes(step.kind),
  );
  if (!meaningful.length) return "";
  const items: string[] = [];
  for (const step of meaningful) {
    const label = describeStepBrief(step);
    const rawRes = step.result ? stripCaptureNoise(oneLine(step.result, 160)) : "";
    if (step.kind === "inspect" && !rawRes && step.result) continue;
    if (!rawRes) {
      items.push(ensureSentenceEnd(capitalizeFirst(label)));
      continue;
    }
    if (step.kind === "memory" || step.kind === "reminder" || step.kind === "settings") {
      items.push(rawRes);
      continue;
    }
    if (step.kind === "watch" && /\bwatch\b/i.test(rawRes)) {
      items.push(ensureSentenceEnd(rawRes));
      continue;
    }
    if (step.kind === "talk" && /\b(?:auto-reply|reply|question|draft|dismiss|talk|session)/i.test(rawRes)) {
      items.push(ensureSentenceEnd(rawRes));
      continue;
    }
    items.push(`${capitalizeFirst(label)}: ${rawRes}`);
  }
  return dedupeStrings(items).join(" ");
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
    if (step.state === "done" && !step.result?.startsWith("Skipped (") && !isUiCaptureStep(step)) {
      const label = describeStepBrief(step);
      const res = step.result ? stripCaptureNoise(oneLine(step.result, 80)) : "";
      ran.push(res ? `${label} (${res})` : label);
    }
  }
  for (const check of checks) {
    if (isUiCaptureCheck(check)) continue;
    const label = check.kind === "command" ? humanizeCommandLabel(check.label) : check.label;
    const summary = check.summary ? stripCaptureNoise(oneLine(check.summary, 90)) : "";
    ran.push(summary ? `${label} (${summary})` : label);
  }
  const uniqueRan = dedupeStrings(ran);
  const cleanReason = stripCaptureNoise(reason).trim().replace(/[.]+$/, "");
  if (!uniqueRan.length) {
    return cleanReason ? `I couldn't finish the answer because ${cleanReason}.` : "I couldn't finish the answer.";
  }
  const shown = uniqueRan.slice(0, 4);
  const more = uniqueRan.length > 4 ? ` and ${uniqueRan.length - 4} more` : "";
  return `I ran ${joinList(shown)}${more}, but stopped before finishing the answer because ${cleanReason}. Open a chip below to see the full output.`;
}
