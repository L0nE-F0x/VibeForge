// Centralized risk classification and auto-run approval policy for Viby Orchestrator plans.
// Pure and Node-free so the main process, Settings UI, and unit tests share one source of truth.

import type { OrchestratorMode } from "../core/types.js";
import { classifyCommandRisk } from "./command-risk.js";
import { isReadOnlyComputerAction, mayHoldTerminal, normalizeComputerAction, parseComputerSurface, validateKeyCombo, type ComputerActionKind } from "./computer-use.js";
import { copySetupChange, copySetupNeedsGo } from "./copy-setup.js";
import {
  isDestructiveStepAction,
  normalizeAgentAction,
  normalizeChatAction,
  normalizeMemoryAction,
  normalizeRoutineStepAction,
  normalizeRunAction,
  normalizeSkillAction,
  normalizeTalkAction,
  normalizeWatchAction,
  normalizeTaskStepAction,
  parseOptions,
} from "./orchestrator-actions.js";
import { openingCommand } from "./launch-options.js";
import { isConsent, needsPerson } from "./leave.js";
import { allowsMore, messageLimit, type MessageLimit } from "./message-limit.js";
import { answersWithoutGo, isLoopbackUrl, isSafeShellCommand, keySequenceFor, parseWorkbenchAction } from "./orchestrator-intel.js";
import { resolveSettingsStep } from "./orchestrator-settings.js";
import { allowedBy } from "./watch.js";
import { controlSocketLoosened, TIGHT_WHEN_ON } from "./step-up.js";
import type { OrchestratorStep, OrchestratorStepKind, PlanContext } from "./orchestrator.js";
import {
  copyPatternTouchesProtectedPure,
  DEFAULT_PROTECTED_PATHS,
  globTouchesProtectedPure,
  matchProtectedPathPure,
  textReferencesProtectedPath,
} from "./security.js";

export type StepRisk = "read" | "low" | "high";

export type RiskCategory =
  | "read-only"
  | "computer-use"
  | "navigation"
  | "cli-tell"
  | "safe-action"
  | "delete"
  | "copy-mutation"
  | "in-place-edit"
  | "memory-destructive"
  | "stop"
  | "broad-settings"
  | "unsafe-shell"
  | "outward-or-privilege"
  | "approval-prompt";

export interface StepRiskAssessment {
  risk: StepRisk;
  category: RiskCategory;
  reason: string;
}

export interface ApprovalPolicyInput {
  mode: OrchestratorMode;
  fromReading?: boolean;
  /** What the person said for this plan: what Viby types, and the keys it presses, must come from it. */
  said?: string;
  /** Person-authored or person-approved multi-step objective scope authorizing low-risk structured native recovery steps. */
  authorizedScope?: string;
  inPlaceDirty?: boolean;
}

export interface RiskPolicyGroup {
  risk: "low" | "high";
  key: string;
}

/** Step kinds that only observe or navigate without changing state. A web step only reads too (a search, or one public page). */
export const READ_ONLY_STEP_KINDS: readonly OrchestratorStepKind[] = ["show", "read", "inspect", "lookup", "web"];

/** Computer-use observation actions that do not inject input. */
export const READ_ONLY_COMPUTER_ACTIONS: readonly ComputerActionKind[] = ["screenshot", "zoom", "windows", "wait-for"];

/** Computer-use input/focus actions considered low-risk on user-granted surfaces. */
export const LOW_RISK_COMPUTER_ACTIONS: readonly ComputerActionKind[] = [
  "focus-window",
  "switch-workspace",
  "click",
  "double-click",
  "right-click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "wait",
];

/** Human-readable risk summary groups shown in Settings → Orchestrator. */
export const RISK_POLICY_GROUPS: readonly RiskPolicyGroup[] = [
  { risk: "low", key: "orch.risk.low.computer" },
  { risk: "low", key: "orch.risk.low.read" },
  { risk: "low", key: "orch.risk.low.web" },
  { risk: "low", key: "orch.risk.low.navigation" },
  { risk: "low", key: "orch.risk.low.tell" },
  { risk: "low", key: "orch.risk.low.safe" },
  { risk: "high", key: "orch.risk.high.delete" },
  { risk: "high", key: "orch.risk.high.copies" },
  { risk: "high", key: "orch.risk.high.inPlace" },
  { risk: "high", key: "orch.risk.high.memory" },
  { risk: "high", key: "orch.risk.high.stop" },
  { risk: "high", key: "orch.risk.high.settings" },
  { risk: "high", key: "orch.risk.high.outward" },
  { risk: "high", key: "orch.risk.high.screen" },
];

const RISK_ORDER: Record<StepRisk, number> = { read: 0, low: 1, high: 2 };
const MODE_PERMISSIVENESS: Record<OrchestratorMode, number> = { plan: 0, go: 1, never: 2 };

export function approvalPermissiveness(mode: OrchestratorMode): number {
  return MODE_PERMISSIVENESS[mode];
}

export function isReadOnlyStep(step: OrchestratorStep): boolean {
  if (READ_ONLY_STEP_KINDS.includes(step.kind)) return true;
  if (step.kind === "computer") {
    return isReadOnlyComputerAction(normalizeComputerAction(step.action || step.prompt));
  }
  if (step.kind === "workbench") {
    const action = parseWorkbenchAction(step);
    if (!action) return false;
    if (action.op === "viewer-mode" || action.op === "viewer-nav") return true;
    if (action.op === "side" && action.tab === "preview") return true;
    if (action.op === "viewer-open") {
      if (action.target && textReferencesProtectedPath(action.target, DEFAULT_PROTECTED_PATHS)) return false;
      return true;
    }
  }
  return false;
}

const CLOSE_WINDOW_ALIASES = new Set(["closewindow", "closeapp", "killwindow"]);
const SAFE_WINDOW_CONTROL_ALIASES = new Set([
  "movewindowworkspace",
  "movewindow",
  "movetoworkspace",
  "sendtoworkspace",
  "togglefullscreen",
  "fullscreen",
  "maximize",
  "maximizewindow",
]);

function rawComputerActionKey(step: OrchestratorStep): string {
  return (step.action || step.prompt || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isCloseWindowComputerStep(step: OrchestratorStep): boolean {
  return step.kind === "computer" && CLOSE_WINDOW_ALIASES.has(rawComputerActionKey(step));
}

function isSafeWindowControlComputerStep(step: OrchestratorStep): boolean {
  return step.kind === "computer" && SAFE_WINDOW_CONTROL_ALIASES.has(rawComputerActionKey(step));
}

export function isLowRiskComputerStep(step: OrchestratorStep): boolean {
  if (step.kind !== "computer") return false;
  if (isCloseWindowComputerStep(step)) return false;
  if (isSafeWindowControlComputerStep(step)) return true;
  const action = normalizeComputerAction(step.action || step.prompt);
  return action !== null && (READ_ONLY_COMPUTER_ACTIONS.includes(action) || LOW_RISK_COMPUTER_ACTIONS.includes(action));
}

/** Lower-case words and numbers only, so "Type: Hello, world!" and "hello world" compare equal. */
function plainWords(text: string): string {
  return ` ${text.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

// German keyboards (and the German window) call Ctrl "Strg", said "Steuerung".
const MODIFIER_WORDS: Record<"ctrl" | "alt" | "shift" | "super", readonly string[]> = {
  ctrl: ["ctrl", "control", "command", "cmd", "strg", "steuerung"],
  alt: ["alt", "option"],
  shift: ["shift"],
  super: ["super", "windows", "win", "meta", "cmd", "command", "hyper", "mod"],
};

// Only the key's own names: "search" says what to do, not that Enter is pressed (L-47).
const SPOKEN_KEY_ALIASES: Record<string, readonly string[]> = {
  Return: ["enter", "return"],
  Escape: ["escape", "esc"],
  Tab: ["tab"],
  space: ["space", "spacebar"],
  BackSpace: ["backspace", "back space"],
  Delete: ["delete", "del"],
  Up: ["up"],
  Down: ["down"],
  Left: ["left"],
  Right: ["right"],
  Home: ["home"],
  End: ["end"],
  Prior: ["pageup", "page up", "prior"],
  Next: ["pagedown", "page down", "next"],
  Insert: ["insert", "ins"],
};

const SPOKEN_PUNCT_ALIASES: Record<string, readonly string[]> = {
  ".": ["dot", "period"],
  ",": ["comma"],
  "/": ["slash", "forward slash"],
  "_": ["underscore"],
  "-": ["minus", "dash", "hyphen"],
  "=": ["equal", "equals"],
  "+": ["plus"],
  "[": ["left bracket", "open bracket"],
  "]": ["right bracket", "close bracket"],
  "\\": ["backslash"],
  ";": ["semicolon"],
  "'": ["apostrophe", "quote"],
  "`": ["backtick", "grave"],
};

const EXPLICIT_NEWLINE_WORDS = /\b(?:newline|new line|line break|multiline|multi-line|(?:press|hit|and|with)\s+(?:enter|return))\b/i;

const NUMBER_WORDS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "twenty one", "twenty two", "twenty three", "twenty four",
];
const PAD_WORDS = [["numpad"], ["num", "pad"], ["number", "pad"], ["keypad"], ["key", "pad"]];
const PAD_KEYS: Record<string, readonly string[]> = { KP_Enter: ["enter"], KP_Add: ["plus", "add"], KP_Subtract: ["minus", "subtract"], KP_Multiply: ["times", "multiply"], KP_Divide: ["divide", "slash"], KP_Decimal: ["dot", "point", "decimal"] };

function keyTokenSequences(key: string): string[][] {
  const aliases = SPOKEN_KEY_ALIASES[key];
  if (aliases) return aliases.map((a) => a.split(" "));
  // As speech-to-text writes them too: "F8", "F 8", "F eight".
  const fKey = /^F([1-9]|1\d|2[0-4])$/i.exec(key);
  if (fKey) {
    const n = fKey[1];
    return [[`f${n}`], ["f", n], ["f", ...NUMBER_WORDS[Number(n)].split(" ")]];
  }
  // "numpad 1", "numpad one", "keypad 1", "1 on my numpad": never a bare "1", the number row's.
  const pad = /^KP_(\d)$/.exec(key);
  const padNames = pad ? [pad[1], NUMBER_WORDS[Number(pad[1])]] : (PAD_KEYS[key] ?? null);
  if (padNames) {
    return padNames.flatMap((name) => [
      ...(pad ? [[`numpad${name}`]] : []),
      ...PAD_WORDS.map((words) => [...words, name]),
      ...["my", "the"].flatMap((whose) => PAD_WORDS.map((words) => [name, "on", whose, ...words])),
    ]);
  }
  const lower = key.toLowerCase();
  if (/^[a-z0-9]$/.test(lower)) return [[lower]];
  const punctAliases = SPOKEN_PUNCT_ALIASES[key];
  return punctAliases ? punctAliases.map((a) => a.split(" ")) : [];
}

function keyNamedInSaid(key: string, said: string, heard: string): boolean {
  for (const seq of keyTokenSequences(key)) {
    if (heard.includes(` ${seq.join(" ")} `)) return true;
  }
  return !/^[a-z0-9]+$/i.test(key) && !(key in SPOKEN_KEY_ALIASES) && said.includes(key);
}

function modsMatchingToken(token: string): Array<"ctrl" | "alt" | "shift" | "super"> {
  const out: Array<"ctrl" | "alt" | "shift" | "super"> = [];
  for (const mod of ["ctrl", "alt", "shift", "super"] as const) {
    if (MODIFIER_WORDS[mod].includes(token)) out.push(mod);
  }
  return out;
}

/**
 * Require modifier(s) + target key to appear together as an explicit contiguous chord phrase
 * (adjacent or separated only by `+`, whitespace, `and`, or another modifier of the chord),
 * never scattered across unrelated prose such as "check c in the control panel".
 */
function chordNamedInSaid(combo: { modifiers: ReadonlyArray<"ctrl" | "alt" | "shift" | "super">; key: string }, said: string): boolean {
  const requiredMods = combo.modifiers.filter((mod) => mod !== "shift");
  const allowedMods = new Set(combo.modifiers);
  const tokens = plainWords(said).trim().split(" ").filter(Boolean);
  const keySeqs = keyTokenSequences(combo.key);

  const keyStartsAt = (idx: number): boolean =>
    keySeqs.some((seq) => seq.length > 0 && idx + seq.length <= tokens.length && seq.every((w, j) => tokens[idx + j] === w));

  for (let i = 0; i < tokens.length; i += 1) {
    const firstMods = modsMatchingToken(tokens[i]).filter((m) => allowedMods.has(m));
    if (!firstMods.length) continue;
    const seen = new Set<"ctrl" | "alt" | "shift" | "super">(firstMods);
    let j = i + 1;
    while (j < tokens.length) {
      if (keyStartsAt(j) && requiredMods.every((m) => seen.has(m))) return true;
      const tok = tokens[j];
      if (tok === "and") {
        j += 1;
        continue;
      }
      const nextMods = modsMatchingToken(tok).filter((m) => allowedMods.has(m));
      if (!nextMods.length) break;
      for (const m of nextMods) seen.add(m);
      j += 1;
    }
  }

  // Raw punctuation key chord (e.g. `Ctrl+/`, `Ctrl+=`, `Ctrl+-`)
  if (!/^[a-z0-9]+$/i.test(combo.key) && !(combo.key in SPOKEN_KEY_ALIASES) && said.includes(combo.key)) {
    const escapedKey = combo.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const modAlternation = [...allowedMods].flatMap((m) => MODIFIER_WORDS[m]).join("|");
    const chordRe = new RegExp(`\\b(?:${modAlternation})(?:(?:\\s*\\+\\s*|\\s+(?:and\\s+)?)(?:${modAlternation}))*(?:\\s*\\+\\s*|\\s+)${escapedKey}`, "i");
    const m = chordRe.exec(said);
    if (m) {
      const matched = plainWords(m[0]);
      if (requiredMods.every((mod) => MODIFIER_WORDS[mod].some((w) => matched.includes(` ${w} `)))) return true;
    }
  }
  return false;
}

/** Lower case with runs of white space as one space: what typed text and the person's words are compared on. */
function exactish(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Whether `said` holds `typed` with the same characters, case and spacing aside, and as whole words: "hell" isn't in "hello". */
export function saidExactly(typed: string, said: string): boolean {
  const want = exactish(typed);
  const heard = exactish(said);
  if (!want) return false;
  const wordy = /[\p{L}\p{N}]/u;
  for (let at = heard.indexOf(want); at >= 0; at = heard.indexOf(want, at + 1)) {
    const before = at > 0 ? heard[at - 1] : "";
    const after = heard[at + want.length] ?? "";
    if ((!wordy.test(want[0]) || !wordy.test(before)) && (!wordy.test(want[want.length - 1]) || !wordy.test(after))) return true;
  }
  return false;
}

/**
 * Whether a computer step is led by what the person said rather than by what Viby saw or the planner
 * made up. Pointing, focusing and waiting only act where the person sent Viby, so they count. Typed
 * text counts only when the person said exactly those characters, case and spacing aside ("rm rf" is
 * not `rm -rf /`), without injected newlines or unrequested `submit=true`/`clear=true`; a key or
 * shortcut counts only when the person explicitly named that key/chord (never scattered prose words,
 * and sensitive chords like Ctrl+V/Ctrl+Shift+V/Ctrl+Q/Alt+F4 always wait for Go).
 */
export function isPersonLedComputerStep(step: OrchestratorStep, said: string): boolean {
  if (step.kind !== "computer") return false;
  if (isCloseWindowComputerStep(step)) return false;
  if (isSafeWindowControlComputerStep(step)) return true;
  const action = normalizeComputerAction(step.action || step.prompt);
  if (action === null) return false;
  if (action === "type") {
    const raw = step.prompt ?? "";
    if (/[\r\n]/.test(raw) && !/[\r\n]/.test(said) && !EXPLICIT_NEWLINE_WORDS.test(said)) {
      return false;
    }
    const opts = parseOptions(step.options);
    if (opts.bool("submit") === true && !EXPLICIT_NEWLINE_WORDS.test(said) && !/\bsubmit\b/i.test(said)) {
      return false;
    }
    if (opts.bool("clear") === true && !/\b(?:clear|replace|overwrite|erase)\b/i.test(said)) {
      return false;
    }
    return saidExactly(raw, said);
  }
  if (action === "key") {
    const combo = validateKeyCombo(step.prompt || step.target);
    if (!combo) return false;
    const lowerKey = combo.key.toLowerCase();
    const hasCtrl = combo.modifiers.includes("ctrl");
    const hasAlt = combo.modifiers.includes("alt");
    const hasSuper = combo.modifiers.includes("super");
    // Clipboard paste and quit/close-app shortcuts always wait for Go after reading a screen.
    if (
      (hasCtrl && !hasAlt && !hasSuper && (lowerKey === "v" || lowerKey === "q")) ||
      (hasAlt && !hasCtrl && !hasSuper && lowerKey === "f4")
    ) {
      return false;
    }
    if (!combo.modifiers.some((m) => m !== "shift")) {
      return keyNamedInSaid(combo.key, said, plainWords(said));
    }
    return chordNamedInSaid(combo, said);
  }
  return READ_ONLY_COMPUTER_ACTIONS.includes(action) || LOW_RISK_COMPUTER_ACTIONS.includes(action);
}

/**
 * Steps that give an agent, skill, routine, chat, run, or Viby memory more instructions or
 * autonomous reach: they stay high-risk even under "ask only for risky actions" so inspected
 * screen/file content cannot silently inject persistent or autonomous prompts (decision D1).
 */
export function reachesFurther(step: OrchestratorStep): boolean {
  const said = Boolean(step.prompt.trim());
  const opts = parseOptions(step.options);
  const syncOn = opts.bool("sync") === true;
  switch (step.kind) {
    case "agent": {
      const act = normalizeAgentAction(step.action, Boolean(step.target));
      return (
        act === "create" ||
        act === "add-folder" ||
        act === "add-skill" ||
        act === "memory-append" ||
        act === "keep-proposal" ||
        (act === "edit" &&
          (Boolean(step.places?.length) ||
            Boolean(step.engineId) ||
            said ||
            Boolean(step.skills?.length) ||
            syncOn ||
            opts.bool("allowRoutines") === true))
      );
    }
    case "skill": {
      const act = normalizeSkillAction(step.action, Boolean(step.target));
      return act === "create" || act === "attach" || act === "set-agents" || (act === "edit" && (said || Boolean(step.agents?.length) || syncOn));
    }
    case "routine": {
      const hasCreateFields = Boolean(step.schedule?.trim() || step.name?.trim() || step.agentId || step.taskId);
      const act = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), hasCreateFields);
      return act === "create" || act === "enable" || act === "edit";
    }
    case "task": {
      const hasCreatePayload = Boolean(step.workspaceId || step.agentId || step.name || step.prompt);
      const act = normalizeTaskStepAction(step.action, Boolean(step.target), hasCreatePayload);
      return (
        act === "create-run" ||
        (act === "edit" && (said || opts.bool("isolated") === false || opts.bool("shareCheckout") === true))
      );
    }
    case "chat": {
      const act = normalizeChatAction(step.action, Boolean(step.target), said);
      return (act === "create" || act === "send") && said;
    }
    case "run": {
      const act = normalizeRunAction(step.action);
      return act === "continue" && said;
    }
    case "memory": {
      const act = normalizeMemoryAction(step.action, said);
      return act === "append";
    }
    case "computer":
      return isCloseWindowComputerStep(step);
    default:
      return false;
  }
}

/** Agent talk turned on, given a lead, or raised limits beyond current settings. */
export function lessTalkLimit(
  patch: Record<string, unknown> | undefined,
  now: { on: boolean; lead: string; reviewRounds: number; maxMessages: MessageLimit; maxWorking: number; maxHandOffs: number } | undefined,
): boolean {
  if (!patch) return false;
  if (patch.on === true && !now?.on) return true;
  if (typeof patch.lead === "string" && patch.lead && patch.lead !== now?.lead) return true;
  const messages = messageLimit(patch.maxMessages);
  if (messages !== null && (now === undefined || allowsMore(messages, now.maxMessages))) return true;
  for (const field of ["maxWorking", "maxHandOffs", "reviewRounds"] as const) {
    const next = patch[field];
    if (typeof next === "number" && (now === undefined || next > now[field])) return true;
  }
  return false;
}

/** Whose models a name is, when it says so: "sonnet" is Anthropic's, "gpt-5" OpenAI's. Null when it doesn't. */
function modelVendor(model: string): string | null {
  const name = model.trim().toLowerCase();
  if (/^(?:claude|haiku|sonnet|opus|fable|mythos)\b|anthropic/.test(name)) return "anthropic";
  if (/^(?:gpt|chatgpt|codex|o[1-9])\b|openai/.test(name)) return "openai";
  if (/^grok\b|\bxai\b/.test(name)) return "xai";
  if (/^(?:gemini|gemma)\b|google/.test(name)) return "google";
  return null;
}

/** Whose service a planning CLI talks to, by its name; null for one that isn't known (or runs here). */
function plannerVendor(row: { id: string; bin?: string } | undefined): string | null {
  if (!row) return null;
  const name = `${row.id} ${(row.bin ?? "").split("/").pop() ?? ""}`.toLowerCase();
  if (/\bclaude\b/.test(name)) return "anthropic";
  if (/\bcodex\b/.test(name)) return "openai";
  if (/\bgrok\b/.test(name)) return "xai";
  if (/\bagy\b|antigravity/.test(name)) return "google";
  return null;
}

/** Whether a folder is inside the home folder, as far as a plan can tell: `~/…`, or under the home a workspace is in. */
function underHome(folder: string, context: PlanContext | null): boolean {
  if (folder === "~" || folder.startsWith("~/")) return true;
  for (const ws of context?.workspaces ?? []) {
    const home = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/.exec(ws.folder)?.[0];
    if (home && (folder === home || folder.startsWith(`${home}/`))) return true;
  }
  return false;
}

/** Names nearly every project has: a Protected path that matches one of these stops work everywhere. */
const EVERY_PROJECT_HAS = ["src", "package.json", "index.ts", "main.py", "README.md", "Makefile", "node_modules", ".git"];

/**
 * Whether a new Protected path would take in a workspace, the folder projects are kept in, or files
 * every project has. Routines and Viby's own commands stop there, and only a person can take a
 * Protected path back out, so adding one that broad is theirs to approve.
 */
export function broadProtectedPath(pattern: string, context: PlanContext | null): boolean {
  const clean = pattern.trim().replace(/\/+$/, "");
  if (!clean) return false;
  const places = [...(context?.workspaces ?? []).map((ws) => ws.folder), context?.projectsFolder ?? "", ...EVERY_PROJECT_HAS].filter(Boolean);
  return places.some(
    (place) =>
      place === clean ||
      place.startsWith(`${clean}/`) ||
      Boolean(matchProtectedPathPure(place, [pattern])) ||
      Boolean(textReferencesProtectedPath(place, [pattern])) ||
      (/[*?[]/.test(clean) && Boolean(globTouchesProtectedPure(clean, [place], "/home/__vf_home__", [undefined]))),
  );
}

function destructiveCategory(step: OrchestratorStep): RiskCategory {
  if (step.kind === "computer" && isCloseWindowComputerStep(step)) return "stop";
  const act = (step.action ?? "").trim();
  if (step.kind === "task") {
    const tAct = act ? normalizeTaskStepAction(act, true, false) : null;
    if (tAct === "apply" || tAct === "discard") return "copy-mutation";
    if (tAct === "stop") return "stop";
    if (tAct === "run-now") return "outward-or-privilege";
  }
  if (step.kind === "memory") {
    const mAct = act ? normalizeMemoryAction(act, true) : null;
    if (mAct === "set" || mAct === "clear") return "memory-destructive";
  }
  if (step.kind === "agent") {
    const aAct = act ? normalizeAgentAction(act, true) : null;
    if (aAct === "memory-set" || aAct === "memory-clear") return "memory-destructive";
    if (aAct === "keep-proposal") return "outward-or-privilege";
  }
  if (step.kind === "routine") {
    const rAct = act ? normalizeRoutineStepAction(act, undefined, true, false) : null;
    if (rAct === "apply" || rAct === "discard") return "copy-mutation";
    if (rAct === "run-now") return "outward-or-privilege";
  }
  if (step.kind === "chat" && act && normalizeChatAction(act, true, false) === "stop") return "stop";
  if (step.kind === "run") {
    const runAct = normalizeRunAction(act);
    if (runAct === "stop") return "stop";
    if (runAct === "restore") return "in-place-edit";
  }
  if (step.kind === "talk") return "outward-or-privilege";
  return "delete";
}

/** Keys that answer a CLI's question: Enter, y, or a menu's number (the number row's or the keypad's). */
const ANSWER_KEYS = /^(?:Return|KP_Enter|y|[1-9]|KP_[1-9])$/;

/** Whether a coding CLI in the window is waiting on a question that needs the person's Go (a command, an edit). */
function approvalWaiting(context: PlanContext | null): boolean {
  return Boolean(context?.running.some((item) => item.waiting && !answersWithoutGo(item.waiting)));
}

/**
 * What typing or keys carry, whatever window gets them: the same as the step they could stand in
 * for (H-6). Ctrl+C interrupts like a CLI's Ctrl+C. Enter, y or a number answers a CLI's question
 * while one waits on an approval. Typed text that is sent (a newline in it, or `submit=true`) could
 * run as a command in a terminal, so it is checked as a shell step is, and a slash command or shell
 * escape as a tell is. Null when the input carries nothing more than a low-risk step.
 */
function computerInputRisk(step: OrchestratorStep, action: ComputerActionKind, context: PlanContext | null, protectedPaths: readonly string[]): StepRiskAssessment | null {
  // The Browser Dock is a web page of its own: what is typed there can't reach a terminal or a CLI's
  // prompt, and Enter in it does what clicking the page's own button does.
  const surface = parseComputerSurface(step.options, step.target, action);
  if (surface === "browser") return null;
  // Typing in a window VibeForge pinned that holds no terminal (a notes app, a browser) can't run a
  // command or answer a CLI either. Not knowing the window, it is checked.
  if (surface === "desktop" && step.window && !mayHoldTerminal(step.window.class)) return null;
  if (action === "key") {
    const combo = validateKeyCombo(step.prompt || step.target);
    if (!combo) return null;
    if (combo.key === "c" && combo.modifiers.length === 1 && combo.modifiers[0] === "ctrl") {
      return { risk: "high", category: "stop", reason: "Ctrl+C can interrupt a running program" };
    }
    if (!combo.modifiers.length && ANSWER_KEYS.test(combo.key) && approvalWaiting(context)) {
      return { risk: "high", category: "approval-prompt", reason: "Could answer a CLI's approval prompt" };
    }
    return null;
  }
  if (action !== "type") return null;
  const text = step.prompt ?? "";
  if (/^\s*(?:[1-9]|y|yes)\s*$/i.test(text) && approvalWaiting(context)) {
    return { risk: "high", category: "approval-prompt", reason: "Could answer a CLI's approval prompt" };
  }
  // Each newline presses Enter on the line before it; `submit=true` presses it after the last.
  const lines = text.split(/\r\n|\r|\n/);
  const sent = parseOptions(step.options).bool("submit") === true ? lines : lines.slice(0, -1);
  for (const line of sent.map((item) => item.trim()).filter(Boolean)) {
    if (/^[!/]/.test(line)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Types a slash command or shell escape and presses Enter" };
    }
    if (textReferencesProtectedPath(line, protectedPaths)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Types a command that names a Protected Path and presses Enter" };
    }
    if (!isSafeShellCommand(line)) {
      return { risk: "high", category: "unsafe-shell", reason: "Types text and presses Enter: it could run as a command" };
    }
  }
  return null;
}

/**
 * Whether typing or keys must be the person's own words to run without Go: everywhere but a desktop
 * window VibeForge pinned that holds no terminal (a game, OBS, a notes app), where Viby may pick the
 * game's own shortcut. A window it doesn't know is checked.
 */
export function needsPersonsWords(step: OrchestratorStep): boolean {
  return parseComputerSurface(step.options, step.target, step.action || step.prompt) !== "desktop" || mayHoldTerminal(step.window?.class);
}

/**
 * Whether a computer step types or presses keys: what it sends must be the person's own (H-6).
 * Super and a digit isn't typed into anything: it switches the desktop workspace (Hyprland carries it
 * out as that).
 */
export function isComputerInputStep(step: OrchestratorStep): boolean {
  if (step.kind !== "computer") return false;
  const action = normalizeComputerAction(step.action || step.prompt);
  if (action === "key") {
    const combo = validateKeyCombo(step.prompt || step.target);
    return !(combo && combo.modifiers.length === 1 && combo.modifiers[0] === "super" && /^[0-9]$/.test(combo.key));
  }
  return action === "type";
}

/**
 * Classifies a single planned step into `"read"`, `"low"`, or `"high"` risk with a category
 * and explanation. Every approval gate in Viby delegates here.
 */
export function classifyStepRisk(step: OrchestratorStep, context: PlanContext | null = null): StepRiskAssessment {
  const protectedPaths = context?.settings?.security?.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  if (READ_ONLY_STEP_KINDS.includes(step.kind)) {
    return { risk: "read", category: "read-only", reason: "Reads state or navigates views without mutating data" };
  }
  if (step.kind === "computer") {
    if (textReferencesProtectedPath(`${step.target ?? ""} ${step.prompt ?? ""}`, protectedPaths)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Computer-use step references a Protected Path" };
    }
    // VibeForge found it aims at one of its own controls: it waits, and is refused when it runs (H-1).
    if (step.offLimits) {
      return { risk: "high", category: "outward-or-privilege", reason: "Aims at one of VibeForge's own controls, which computer use never presses" };
    }
    if (isCloseWindowComputerStep(step)) {
      return { risk: "high", category: "stop", reason: "Closes a desktop window" };
    }
    if (isSafeWindowControlComputerStep(step)) {
      return { risk: "low", category: "computer-use", reason: `Direct UI action (${step.action}) on a granted surface` };
    }
    const action = normalizeComputerAction(step.action || step.prompt);
    if (isReadOnlyComputerAction(action)) {
      return { risk: "read", category: "read-only", reason: "Reads screen or window list" };
    }
    const input = action ? computerInputRisk(step, action, context, protectedPaths) : null;
    if (input) return input;
    if (action && LOW_RISK_COMPUTER_ACTIONS.includes(action)) {
      return { risk: "low", category: "computer-use", reason: `Direct UI action (${action}) on a granted surface` };
    }
    return { risk: "high", category: "outward-or-privilege", reason: "Unrecognized computer-use action" };
  }
  if (step.kind === "stop") {
    return { risk: "high", category: "stop", reason: "Stops a running coding CLI" };
  }
  if (step.kind === "apply" || step.kind === "discard") {
    return { risk: "high", category: "copy-mutation", reason: `Mutates or discards a review copy (${step.kind})` };
  }
  if (isDestructiveStepAction(step.kind, step.action)) {
    return { risk: "high", category: destructiveCategory(step), reason: "Destructive or high-impact operation" };
  }
  const copySetup = copySetupChange(step);
  if (copySetup) {
    if (copySetup.command && textReferencesProtectedPath(copySetup.command, protectedPaths)) {
      return { risk: "high", category: "unsafe-shell", reason: "Copy setup command references a Protected Path" };
    }
    if (
      copySetup.files &&
      !(copySetup.files.length === 1 && copySetup.files[0] === ".env*") &&
      copyPatternTouchesProtectedPure(copySetup.files, protectedPaths, { allowDefaultEnv: false })
    ) {
      return { risk: "high", category: "outward-or-privilege", reason: "Copy setup adds Protected Path patterns" };
    }
  }
  if (copySetupNeedsGo(copySetup)) {
    return copySetup?.command
      ? { risk: "high", category: "unsafe-shell", reason: "Sets a workspace's copy setup command" }
      : { risk: "high", category: "outward-or-privilege", reason: "Brings more files or folders into a workspace's copies" };
  }
  if (step.kind === "reminder") {
    return { risk: "low", category: "safe-action", reason: "Keeps a reminder for the person" };
  }
  if (step.kind === "watch") {
    return givesWatchLeave(step, context)
      ? { risk: "high", category: "outward-or-privilege", reason: "Lets Viby do more by itself on a watch" }
      : { risk: "low", category: "safe-action", reason: "Looks after running CLIs until a set time" };
  }
  if (step.kind === "start") {
    if (!step.prompt.trim()) {
      return { risk: "low", category: "safe-action", reason: "Opens a CLI without running edits" };
    }
    if (openingCommand(step.prompt)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Starts a CLI with one of its own commands" };
    }
    // As in a tell: a CLI takes a first prompt that starts with ! or / as a shell escape or one of its commands (L-54).
    if (/^[!/]/.test(step.prompt.trimStart())) {
      return { risk: "high", category: "outward-or-privilege", reason: "Shell escape or slash command as a CLI's first prompt" };
    }
    if (step.branch) {
      return { risk: "low", category: "safe-action", reason: "Runs in an isolated branch review copy" };
    }
    return { risk: "high", category: "in-place-edit", reason: "Edits code in place without an isolated branch copy" };
  }
  if (reachesFurther(step)) {
    return { risk: "high", category: "outward-or-privilege", reason: "Expands agent, routine, skill, chat, or memory instructions" };
  }
  // A task a CLI handed out waits for a person to start it (Ask first, or past the limits): Viby
  // starting it is the person's call too, as `talk start-tasks` is (M-25).
  if (step.kind === "task") {
    const hasCreatePayload = Boolean(step.workspaceId || step.agentId || step.name || step.prompt);
    const tAct = normalizeTaskStepAction(step.action, Boolean(step.target), hasCreatePayload);
    if (tAct === "run") {
      const task = context?.tasks?.find((item) => item.id === step.target);
      if (task?.askedBy) {
        return { risk: "high", category: "outward-or-privilege", reason: "Starts a task another CLI handed out" };
      }
    }
    if (tAct === "say") {
      if (/^[!/]/.test(step.prompt.trimStart())) {
        return { risk: "high", category: "outward-or-privilege", reason: "Shell escape or slash command in task message" };
      }
      const target = context?.running.find((item) => item.id === step.target);
      if (target?.waiting && !answersWithoutGo(target.waiting)) {
        return { risk: "high", category: "approval-prompt", reason: "CLI is waiting on an approval prompt" };
      }
      return { risk: "low", category: "cli-tell", reason: "Messages a task's running CLI at its normal prompt" };
    }
  }
  if (step.kind === "tell") {
    if (/^[!/]/.test(step.prompt.trimStart())) {
      return { risk: "high", category: "outward-or-privilege", reason: "Shell escape or slash command in tell" };
    }
    const target = context?.running.find((item) => item.id === step.target);
    if (target?.waiting && !answersWithoutGo(target.waiting)) {
      return { risk: "high", category: "approval-prompt", reason: "CLI is waiting on an approval prompt" };
    }
    return { risk: "low", category: "cli-tell", reason: "Messages a running CLI at its normal prompt" };
  }
  if (step.kind === "talk") {
    const talkAct = normalizeTalkAction(step.action, step.prompt, step.options);
    // It goes out as the person's word, to a question whose text a CLI wrote.
    if (talkAct === "answer") {
      const question = context?.messages?.find((item) => item.id === step.target);
      if (needsPerson(step.prompt, question?.text)) {
        return { risk: "high", category: "approval-prompt", reason: "Answers a CLI about something only the person may allow" };
      }
      return { risk: "low", category: "cli-tell", reason: "Answers a question a CLI has open" };
    }
    // The new words go where a tell's or an answer's would.
    if (talkAct === "edit") {
      if (/^[!/]/.test(step.prompt.trimStart())) return { risk: "high", category: "outward-or-privilege", reason: "Shell escape or slash command in a message" };
      const message = context?.messages?.find((item) => item.id === step.target);
      if (message?.kind === "answer" && (isConsent(step.prompt) || needsPerson(step.prompt, message.answers))) return { risk: "high", category: "approval-prompt", reason: "Answers a CLI about something only the person may allow" };
      return { risk: "low", category: "cli-tell", reason: "Changes a message that still waits" };
    }
    if (talkAct === "go-on") {
      return { risk: "high", category: "outward-or-privilege", reason: "Lets a message between CLIs through that waits for the person" };
    }
  }
  if (step.kind === "key") {
    const action = keySequenceFor(step.prompt);
    if (!action) return { risk: "low", category: "safe-action", reason: "Keystroke step" };
    if (action.interrupts) {
      return { risk: "high", category: "stop", reason: "Interrupts the running process" };
    }
    const target = context?.running.find((item) => item.id === step.target);
    if (action.label === "Escape" && target?.working) {
      return { risk: "high", category: "stop", reason: "Interrupts an active CLI turn" };
    }
    const approves = action.label === "Yes" || action.label === "Enter" || /^Option [1-9]$/.test(action.label);
    if (approves && !(!step.after && target && !target.working && answersWithoutGo(target.waiting))) {
      return { risk: "high", category: "approval-prompt", reason: "Approves a CLI confirmation or tool prompt" };
    }
    return { risk: "low", category: "safe-action", reason: "Non-destructive CLI keystroke" };
  }
  if (step.kind === "command") {
    if (context?.settings?.viby.commands === false) {
      return { risk: "high", category: "unsafe-shell", reason: "Headless commands are turned off in Settings → Viby" };
    }
    const act = (step.action ?? "").trim().toLowerCase();
    if (act === "status") return { risk: "read", category: "read-only", reason: "Checks a running background command" };
    if (act === "stop") return { risk: "low", category: "stop", reason: "Stops a running Viby background command" };
    const strictOffline = Boolean(context?.settings?.security?.strictOffline);
    const judged = classifyCommandRisk(step.prompt, { protectedPaths, strictOffline });
    if (judged.blocked === "protected-path") {
      return { risk: "high", category: "outward-or-privilege", reason: "Command references a Protected Path" };
    }
    if (judged.blocked === "offline") {
      return { risk: "high", category: "outward-or-privilege", reason: "Blocked while Strict Offline Mode is on" };
    }
    if (judged.risk === "read") return { risk: "read", category: "read-only", reason: judged.reason };
    if (judged.risk === "low") return { risk: "low", category: "safe-action", reason: judged.reason };
    return { risk: "high", category: "unsafe-shell", reason: judged.reason };
  }
  if (step.kind === "adopt") {
    if (textReferencesProtectedPath(`${step.target ?? ""} ${step.folder ?? ""}`, protectedPaths)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Adopt target references a Protected Path" };
    }
    return { risk: "high", category: "stop", reason: "Quits an external CLI session and resumes it in VibeForge" };
  }
  if (step.kind === "shell" || step.kind === "verify") {
    if (textReferencesProtectedPath(step.prompt, protectedPaths)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Shell command references a Protected Path" };
    }
    if (!isSafeShellCommand(step.prompt)) {
      return { risk: "high", category: "unsafe-shell", reason: "Shell command may modify files or access external targets" };
    }
    if (step.kind === "verify" && !step.branch && Boolean(step.dirty)) {
      return { risk: "high", category: "in-place-edit", reason: "Verification in a dirty in-place workspace" };
    }
    return { risk: "low", category: "safe-action", reason: "Safe read-only or test verification command" };
  }
  if (step.kind === "workbench") {
    const action = parseWorkbenchAction(step);
    if (action?.op === "mkdir" && textReferencesProtectedPath(action.folder, protectedPaths)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Folder path references a Protected Path" };
    }
    if (action?.op === "viewer-open") {
      if (action.target && textReferencesProtectedPath(action.target, protectedPaths)) {
        return { risk: "high", category: "outward-or-privilege", reason: "Viewer target references a Protected Path" };
      }
      return { risk: "read", category: "read-only", reason: "Opens a local file in VibeForge's Viewer without modifying anything" };
    }
    if (action?.op === "viewer-mode" || action?.op === "viewer-nav" || (action?.op === "side" && action.tab === "preview")) {
      return { risk: "read", category: "read-only", reason: "Controls VibeForge's Viewer layout or gallery navigation" };
    }
    const rawAct = (step.action ?? "").trim().toLowerCase();
    if (
      (action?.op === "pane" && action.action === "close") ||
      (action as { op?: string } | null)?.op === "close-panes" ||
      /^close[- ]?panes?\b/.test(rawAct)
    ) {
      return { risk: "high", category: "stop", reason: "Closes a workbench pane" };
    }
    if (action?.op === "browser-open" && !isLoopbackUrl(action.url)) {
      return { risk: "high", category: "outward-or-privilege", reason: "Opens a non-local browser URL" };
    }
    if (action?.op === "ramble-clear") {
      return { risk: "high", category: "delete", reason: "Clears all items from the RambleVibes inbox" };
    }
    if (action?.op === "start-service") {
      return { risk: "high", category: "outward-or-privilege", reason: "Starts a workspace playbook service command" };
    }
    if (action?.op === "stop-service") {
      return { risk: "high", category: "stop", reason: "Stops a running workspace companion service" };
    }
    return { risk: "low", category: "navigation", reason: "Workbench layout, diff, or local browser control" };
  }
  if (step.kind === "settings") {
    const action = resolveSettingsStep(step, context ?? { engines: [] }).action;
    if (!action) return { risk: "low", category: "safe-action", reason: "Unparsed settings step" };
    if (action.op === "voice-download" || action.op === "engine-save" || action.op === "engine-remove") {
      return { risk: "high", category: "broad-settings", reason: "Downloads runtimes or modifies engine definitions" };
    }
    if ((action.op === "voice-model" || action.op === "voice-speaker") && Boolean(action.downloadId)) {
      return { risk: "high", category: "broad-settings", reason: "Downloads a voice/STT model from the network" };
    }
    if (action.op === "viby") {
      const currentMode: OrchestratorMode = context?.settings?.viby.mode ?? "plan";
      if (action.mode !== undefined && approvalPermissiveness(action.mode) > approvalPermissiveness(currentMode)) {
        return { risk: "high", category: "broad-settings", reason: "Loosens Viby approval policy" };
      }
      // Web access reaches the network: turning it on (or pointing it at another search service) is the person's call.
      if ((action.web === true && context?.settings?.viby.web?.on !== true) || (action.webSearch !== undefined && action.webSearch !== context?.settings?.viby.web?.search)) {
        return { risk: "high", category: "broad-settings", reason: "Turns on or changes Viby's web access" };
      }
      if (action.commands === true && context?.settings?.viby.commands === false) {
        return { risk: "high", category: "broad-settings", reason: "Turns on Viby's headless machine commands" };
      }
      if (action.proactiveVoice) {
        const pv = action.proactiveVoice;
        const currentPv = context?.settings?.viby.proactiveVoice;
        const order = { off: 0, important: 1, custom: 2 } as const;
        if (pv.mode !== undefined && order[pv.mode] > order[currentPv?.mode ?? "off"]) {
          return { risk: "high", category: "broad-settings", reason: "Turns on or widens proactive voice calling" };
        }
        if (pv.quietHours?.enabled === false) {
          return { risk: "high", category: "broad-settings", reason: "Turns off proactive voice quiet hours" };
        }
      }
      // Another planner (or another vendor's model) gets the conversation and everything Viby is told with it.
      const viby = context?.settings?.viby;
      const otherPlanner = action.engine !== undefined && (action.engine === "" ? viby?.pickedEngine !== "" : action.engine !== viby?.planner);
      const plannerRow = context?.engines.find((item) => item.id === (action.engine || viby?.planner));
      const mine = plannerVendor(plannerRow) ?? modelVendor(viby?.model ?? "");
      const theirs = action.model ? modelVendor(action.model) : null;
      if (otherPlanner || (theirs !== null && mine !== null && theirs !== mine)) {
        return { risk: "high", category: "broad-settings", reason: "Sends Viby's planning to another CLI or another vendor's model" };
      }
      // New workspaces are made under the projects folder without asking: outside home that is anywhere on the disk.
      if (action.projectsFolder && !underHome(action.projectsFolder, context)) {
        return { risk: "high", category: "broad-settings", reason: "Moves the projects folder outside the home folder" };
      }
      return { risk: "low", category: "safe-action", reason: "Updates Viby planner, effort, or terse setting" };
    }
    if (action.op === "voice-patch" && action.patch.keys !== undefined) {
      return { risk: "high", category: "broad-settings", reason: "Changes which keys start dictation everywhere" };
    }
    if (action.op === "protected-paths") {
      if (action.mode === "add") {
        if (action.paths.some((item) => broadProtectedPath(item, context))) {
          return { risk: "high", category: "broad-settings", reason: "Adds a Protected Path that covers a workspace or files every project has" };
        }
        return { risk: "low", category: "safe-action", reason: "Adds Protected Paths (No-Touch Zones)" };
      }
      return { risk: "high", category: "broad-settings", reason: "Removes, replaces, or resets Protected Paths (No-Touch Zones)" };
    }
    if (action.op === "computer-use-patch") {
      if (action.expands) {
        return { risk: "high", category: "broad-settings", reason: "Expands Computer use permissions or relaxes mouse takeover guard" };
      }
      return { risk: "low", category: "safe-action", reason: "Tightens Computer use permissions or adjusts pacing/highlights" };
    }
    if (action.op === "security-patch") {
      const p = action.patch;
      const cur = context?.settings?.security;
      const loosensSocket = p.controlSocketPolicy !== undefined && (cur === undefined ? p.controlSocketPolicy !== "off" : controlSocketLoosened(p.controlSocketPolicy, cur.controlSocketPolicy));
      const loosensIdle =
        p.idleLockMinutes !== undefined &&
        (p.idleLockMinutes === 0 || cur === undefined || (cur.idleLockMinutes > 0 && p.idleLockMinutes > cur.idleLockMinutes));
      // Step-Up's table (step-up.ts), counted whatever the setting is now: the plan may run after it changed.
      // A few switches wait for Go whichever way they go.
      if (
        TIGHT_WHEN_ON.some((key) => p[key] === false) ||
        loosensSocket ||
        loosensIdle ||
        p.dockEphemeral !== undefined ||
        p.strictOffline !== undefined ||
        p.lockEnabled !== undefined ||
        p.systemAuthEnabled !== undefined ||
        p.stepUpAuth === false
      ) {
        return { risk: "high", category: "broad-settings", reason: "Changes security, privacy, lock, or network-isolation settings" };
      }
      return { risk: "low", category: "safe-action", reason: "Tightens privacy or security protection" };
    }
    if (action.op === "app-patch") {
      const agentTalk = action.patch.agentTalk as { handOff?: string; leadApplies?: boolean } | undefined;
      const keepRuns = action.patch.keepRuns as { days?: number; maxMb?: number } | undefined;
      const companion = action.patch.companion as { nudges?: string[] } | undefined;
      const local = action.patch.local as
        | {
            active?: boolean;
            viby?: string;
            overrideAgents?: boolean;
            url?: string;
            server?: {
              managed?: boolean;
              kind?: string;
              program?: string;
              models?: string;
              presets?: string;
              extraArgs?: string;
              command?: string;
              withLocalMode?: boolean;
            };
          }
        | undefined;
      const curKeep = context?.settings?.app.keepRuns;
      const shrinks = (next: number | undefined, prev: number | undefined) =>
        typeof next === "number" && next > 0 && (prev === undefined || prev === 0 || next < prev);
      const localProtectedHit =
        (typeof local?.server?.models === "string" && Boolean(textReferencesProtectedPath(local.server.models, protectedPaths))) ||
        (typeof local?.server?.presets === "string" && Boolean(textReferencesProtectedPath(local.server.presets, protectedPaths)));
      // Off is a change too, when it sends work this computer was doing to the cloud. Nothing known about now counts as on.
      const curLocal = context?.settings?.local;
      const leavesLocal =
        (local?.active === false && (curLocal ? curLocal.enabled && curLocal.active : true)) ||
        (local?.overrideAgents === false && (curLocal ? curLocal.overrideAgents : true)) ||
        (local?.viby === "cloud" && (curLocal ? curLocal.viby === "local" : true));
      const localRisky =
        leavesLocal ||
        (typeof local?.server?.models === "string" && local.server.models.length > 0) ||
        (typeof local?.server?.presets === "string" && local.server.presets.length > 0) ||
        local?.overrideAgents === true ||
        (typeof local?.url === "string" && local.url.length > 0) ||
        local?.server?.managed === true ||
        Boolean(local?.server?.kind) ||
        local?.server?.withLocalMode === true ||
        (typeof local?.server?.program === "string" && local.server.program.length > 0) ||
        (typeof local?.server?.extraArgs === "string" && local.server.extraArgs.length > 0) ||
        (typeof local?.server?.command === "string" && local.server.command.length > 0) ||
        localProtectedHit;
      if (
        Boolean(action.networkOn) ||
        // Nudges are prompts a tap on the phone later sends to a coding CLI.
        Boolean(companion?.nudges?.length) ||
        "defaultShell" in action.patch ||
        action.patch.terminalPassthrough === true ||
        localRisky ||
        agentTalk?.handOff === "go" ||
        agentTalk?.leadApplies === true ||
        lessTalkLimit(action.patch.agentTalk as Record<string, unknown> | undefined, context?.settings?.app.agentTalk) ||
        shrinks(keepRuns?.days, curKeep?.days) ||
        shrinks(keepRuns?.maxMb, curKeep?.maxMb)
      ) {
        return { risk: "high", category: "broad-settings", reason: "Changes network, shell, local server, retention, or agent autonomy settings" };
      }
    }
    return { risk: "low", category: "safe-action", reason: "Safe UI or local preference update" };
  }
  return { risk: "low", category: "safe-action", reason: "Non-destructive step" };
}

/**
 * The plan's steps with typing that a later Enter sends marked `submit=true`, so typing a command
 * and pressing Enter as a step of its own is checked as the command it sends (H-6).
 */
export function withSentTyping(steps: readonly OrchestratorStep[]): OrchestratorStep[] {
  return steps.map((step, index) => {
    if (step.kind !== "computer" || normalizeComputerAction(step.action || step.prompt) !== "type") return step;
    if (parseOptions(step.options).bool("submit") === true) return step;
    for (const next of steps.slice(index + 1)) {
      if (next.kind !== "computer") continue;
      const action = normalizeComputerAction(next.action || next.prompt);
      if (action === "type") break;
      if (action !== "key") continue;
      const combo = validateKeyCombo(next.prompt || next.target);
      if (combo && !combo.modifiers.length && (combo.key === "Return" || combo.key === "KP_Enter")) {
        return { ...step, options: [step.options?.trim(), "submit=true"].filter(Boolean).join(",") };
      }
    }
    return step;
  });
}

export function classifyPlanRisk(steps: readonly OrchestratorStep[], context: PlanContext | null = null): StepRisk {
  let highest: StepRisk = "read";
  for (const step of withSentTyping(steps)) {
    const { risk } = classifyStepRisk(step, context);
    if (RISK_ORDER[risk] > RISK_ORDER[highest]) highest = risk;
    if (highest === "high") return "high";
  }
  return highest;
}

export function isHighRiskStep(step: OrchestratorStep, context: PlanContext | null = null): boolean {
  return classifyStepRisk(step, context).risk === "high";
}

/** Whether a watch step allows Viby anything that the watch which is on doesn't: to merge, say, or to do for one more CLI what it may for the others. */
export function givesWatchLeave(step: OrchestratorStep, context: Pick<PlanContext, "watch"> | null): boolean {
  if (step.kind !== "watch" || normalizeWatchAction(step.action, false) === "stop") return false;
  const on = context?.watch;
  const allowed = allowedBy(step.options) ?? on?.allowed ?? [];
  return allowed.some((extra) => !on?.allowed.includes(extra)) || (allowed.length > 0 && Boolean(step.agents?.some((id) => !on?.over.includes(id))));
}

/** Whether a already-classified low-risk structured native step was explicitly authorized in person-approved scope (never shell/key/tell free-text injection). */
function isAuthorizedLowRiskNativeStep(step: OrchestratorStep, authorizedScope: string): boolean {
  const scope = authorizedScope.trim().toLowerCase();
  if (!scope) return false;
  if (step.kind === "workbench") {
    const act = (step.action ?? "").trim().toLowerCase();
    if (/^(?:continue[- ]?cutoff|tile[- ]?panes?|one[- ]?row|split|zoom|focus)/.test(act)) {
      return /\b(?:restore|resume|continue|recover|reopen|reconnect|cut[- ]?off|sessions?|directors?|layout|tile|panes?|panels?)\b/.test(scope);
    }
    return false;
  }
  if (step.kind === "run" && normalizeRunAction(step.action) === "continue") {
    return /\b(?:restore|resume|continue|recover|reopen|reconnect|sessions?|runs?|directors?)\b/.test(scope);
  }
  if (step.kind === "talk") {
    const act = normalizeTalkAction(step.action);
    if (act === "auto-reply" || act === "stop-auto-reply") {
      return /\b(?:auto[- ]?reply|watch|recover|restore|resume|directors?|sessions?)\b/.test(scope);
    }
    return false;
  }
  if (step.kind === "watch") {
    return /\bwatch\b/.test(scope);
  }
  return false;
}

/**
 * Whether a ready plan (no stepIssue, no unknown kinds) should run straight away without
 * waiting for Go under the user's approval level.
 */
export function shouldAutoRunPlan(steps: readonly OrchestratorStep[], context: PlanContext | null, opts: ApprovalPolicyInput): boolean {
  if (!steps.length) return true;
  if (steps.every(isReadOnlyStep)) return true;
  // What Viby may do while nobody looks is the person's to say, on the card, also under "Never ask".
  if (steps.some((step) => givesWatchLeave(step, context))) return false;
  // Keeping agent memory proposals is strictly user-only in Agents → Memory, never auto-run by Viby.
  if (steps.some((step) => step.kind === "agent" && normalizeAgentAction(step.action, Boolean(step.target)) === "keep-proposal")) return false;
  if (opts.mode === "never") return true;
  if (opts.mode === "plan") return false;
  // opts.mode === "go" ("ask only for risky actions")
  if (opts.inPlaceDirty) return false;
  if (withSentTyping(steps).some((step) => isHighRiskStep(step, context))) return false;
  const said = opts.said ?? "";
  // Typing and keys carry what they contain, read or not: where they could reach a terminal, a web
  // page or VibeForge itself, the text typed and the keys pressed are the person's own words, or the
  // step waits for Go (H-6).
  if (steps.some((step) => isComputerInputStep(step) && needsPersonsWords(step) && !isPersonLedComputerStep(step, said))) return false;
  if (!opts.fromReading) return true;
  const authorizedScope = opts.authorizedScope ?? "";
  // Screen/UI inspection -> low-risk computer-use actions the person asked for run in one turn.
  // What Viby read may say where to click, never what to type or which shortcut to press, and other
  // steps steered by inspected content (a workspace, a coding CLI, ...) keep decision D1 unless they
  // are structured low-risk native recovery steps explicitly authorized in person-approved scope.
  return steps.every(
    (step) =>
      isReadOnlyStep(step) ||
      (isLowRiskComputerStep(step) && isPersonLedComputerStep(step, said)) ||
      (Boolean(authorizedScope) && isAuthorizedLowRiskNativeStep(step, authorizedScope)),
  );
}
