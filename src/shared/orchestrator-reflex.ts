// Deterministic 0ms local reflex parser for crisp, unambiguous single-intent Viby commands
// (slash commands, Go/Cancel on a waiting plan, Undo, Mark reviewed, Remember, and deep-link navigation).
// Pure and Node-free so desktop, voice calls, and phone companion share identical reflex logic.

import { validateKeyCombo } from "./computer-use.js";
import { discussionOnly, exactItem, namedWorker, requestBody } from "./orchestrator-intent.js";
import { planAnswer } from "./plan-answer.js";
import { cleanQuery, fuzzyMatchName } from "./orchestrator-fuzzy.js";
import type { Looking, OrchestratorStepKind, PlanContext } from "./orchestrator.js";

export interface ReflexRawStep {
  kind: OrchestratorStepKind;
  action?: string;
  target?: string;
  workspace?: string;
  agent?: string;
  engine?: string;
  name?: string;
  task?: string;
  prompt?: string;
  status?: string;
  options?: string;
}

export type LocalReflex =
  | { kind: "plan-go" }
  | { kind: "plan-cancel" }
  | { kind: "new-thread" }
  | { kind: "answer"; text: string }
  | {
      kind: "steps";
      tag: "show" | "undo" | "reviewed" | "remember" | "stop-all" | "diagnostics" | "trust" | "routine-pause" | "theme" | "start" | "task" | "computer" | "windows";
      label: string;
      rawSteps: ReflexRawStep[];
    };

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

const SETTINGS_SECTIONS = new Set([
  "appearance",
  "security",
  "rail",
  "defaults",
  "together",
  "orchestrator",
  "local",
  "computer-use",
  "voice",
  "notifications",
  "phone",
  "sync",
  "tray",
  "sounds",
  "usage",
  "engines",
  "computer",
  "files",
  "storage",
  "updates",
  "help",
]);

const AGENT_TABS = new Set(["chats", "brief", "memory", "skills", "folders", "runs", "settings"]);

const VIEW_ALIASES: Record<string, string> = {
  home: "home",
  agents: "agents",
  agent: "agents",
  teammates: "agents",
  code: "code",
  terminals: "code",
  terminal: "code",
  chat: "chat",
  chats: "chat",
  tasks: "tasks",
  task: "tasks",
  board: "tasks",
  routines: "routines",
  routine: "routines",
  skills: "skills",
  skill: "skills",
  runs: "runs",
  run: "runs",
  history: "runs",
  viby: "orchestrator",
  vibey: "orchestrator",
  orchestrator: "orchestrator",
  settings: "settings",
  setting: "settings",
};

function findMatch<T>(query: string, items: readonly T[], nameOf: (item: T) => string[], byWord = false): T | null {
  const cleaned = cleanQuery(query);
  const wanted = squash(cleaned);
  if (!wanted) return null;
  const exact = items.filter((item) => nameOf(item).some((n) => n && squash(n) === wanted));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const starts = items.filter((item) => nameOf(item).some((n) => n && squash(n).startsWith(wanted)));
  if (starts.length === 1) return starts[0];
  if (starts.length > 1) return null;
  if (wanted.length >= 3) {
    const contains = items.filter((item) => nameOf(item).some((n) => n && squash(n).includes(wanted)));
    if (contains.length === 1) return contains[0];
  }
  return fuzzyMatchName(cleaned, items, nameOf, byWord);
}

function buildShowStep(rawTarget: string, context: PlanContext, looking?: Looking | null): { step: ReflexRawStep; label: string } | null {
  const cleaned = rawTarget
    .replace(/^(?:the|my)\s+/i, "")
    .replace(/\s+(?:workspace|view|panel|page|tab|section|settings)$/i, (m) => (m.toLowerCase().includes("settings") ? " settings" : ""))
    .trim();
  if (!cleaned) return null;

  // "this workspace" / "here"
  if (/^(?:this|here|this workspace)$/i.test(cleaned) && looking?.workspaceId) {
    const ws = context.workspaces.find((w) => w.id === looking.workspaceId);
    if (ws) return { step: { kind: "show", workspace: ws.id }, label: ws.name };
  }

  // "<section> settings" or "settings <section>"
  const settingsMatch = /^(?:settings\s+(.+)|(.+?)\s+settings)$/i.exec(cleaned);
  if (settingsMatch) {
    const rawSec = (settingsMatch[1] || settingsMatch[2] || "").trim().toLowerCase().replace(/\s+/g, "-");
    const sec =
      rawSec === "viby"
        ? "orchestrator"
        : rawSec === "agenttalk" || rawSec === "agent-talk" || rawSec === "agents-together"
          ? "together"
          : rawSec === "privacy" || rawSec === "streamer" || rawSec === "streamer-mode" || rawSec === "security-privacy"
            ? "security"
            : rawSec === "local-ai"
              ? "local"
              : rawSec === "computeruse"
                ? "computer-use"
                : rawSec;
    if (SETTINGS_SECTIONS.has(sec)) {
      return {
        step: { kind: "show", target: "settings", options: `section=${sec}` },
        label: `Settings · ${sec}`,
      };
    }
  }

  // "<agent>'s <tab>" or "<agent> <tab>"
  const agentTabMatch = /^(.+?)(?:'s|’s)?\s+(chats|brief|memory|skills|folders|runs|settings)$/i.exec(cleaned);
  if (agentTabMatch && !VIEW_ALIASES[squash(cleaned)]) {
    const agent = findMatch(agentTabMatch[1], context.agents ?? [], (a) => [a.id, a.name]);
    const tab = agentTabMatch[2].toLowerCase();
    if (agent && AGENT_TABS.has(tab)) {
      return {
        step: { kind: "show", target: "agents", agent: agent.id, options: `tab=${tab}` },
        label: `${agent.name} · ${tab}`,
      };
    }
  }

  // Exact or unambiguous view name
  const viewKey = squash(cleaned);
  if (VIEW_ALIASES[viewKey]) {
    const label = cleaned[0].toUpperCase() + cleaned.slice(1);
    return { step: { kind: "show", target: VIEW_ALIASES[viewKey] }, label };
  }

  // Workspace / Live CLI / Agent / Task / Routine / Skill / Chat / Copy
  const ws = findMatch(cleaned, context.workspaces, (w) => [w.id, w.name]);
  if (ws) return { step: { kind: "show", workspace: ws.id }, label: ws.name };

  const cli = findMatch(cleaned, context.running, (r) => [r.id, r.engine, `${r.engine} ${r.workspace}`, `${r.engine} in ${r.workspace}`]);
  if (cli) return { step: { kind: "show", target: cli.id }, label: `${cli.engine} · ${cli.workspace}` };

  const agent = findMatch(cleaned, context.agents ?? [], (a) => [a.id, a.name]);
  if (agent) return { step: { kind: "show", target: agent.id, agent: agent.id }, label: agent.name };

  const task = findMatch(cleaned, context.tasks ?? [], (t) => [t.id, t.title]);
  if (task) return { step: { kind: "show", target: task.id, task: task.id }, label: task.title };

  const routine = findMatch(cleaned, context.routines ?? [], (r) => [r.id, r.name]);
  if (routine) return { step: { kind: "show", target: routine.id }, label: routine.name };

  const skill = findMatch(cleaned, context.skills ?? [], (s) => [s.id, s.name]);
  if (skill) return { step: { kind: "show", target: skill.id }, label: skill.name };

  const copy = findMatch(cleaned, context.copies ?? [], (c) => [c.id, c.name, c.branch]);
  if (copy) return { step: { kind: "show", target: copy.id }, label: copy.name };

  return null;
}

export function inventoryQuestion(text: string): string | undefined {
  const question = requestBody(text).toLowerCase().replace(/[?!.]+$/, "").trim();
  if (/^(?:what(?:'s|’s| is) running(?: right now)?|(?:list|show) (?:my |the )?(?:running|active) clis)$/.test(question)) return "running";
  return /^(?:(?:list|name) (?:my |the |all )?|what )(workspaces|agents|routines|clis|skills|tasks)(?: do i have| are available)?$/.exec(question)?.[1];
}

/** Only short, self-contained questions. Do not send terminal content or task bodies to speech. */
function inventory(body: string, context: PlanContext): string | null {
  const list = (what: string, names: string[]) =>
    names.length ? `${what} (${names.length}): ${names.slice(0, 12).join(", ")}${names.length > 12 ? ` and ${names.length - 12} more` : ""}.` : `No ${what.toLowerCase()}.`;
  if (context.unreadable?.length) return null;
  switch (inventoryQuestion(body)) {
    case "running": return list("Open CLIs", context.running.map(r => `${r.engine} in ${r.workspace} (${r.working ? "working" : r.waiting ? "waiting for input" : "quiet"})`));
    case "clis": return list("Available CLIs", context.engines.filter(e => e.available).map(e => e.label));
    case "workspaces": return list("Workspaces", context.workspaces.map(w => w.name));
    case "agents": return list("Agents", (context.agents ?? []).map(a => `${a.name} (${a.engine})`));
    case "tasks": return list("Tasks", (context.tasks ?? []).map(t => `${t.title} (${t.status})`));
    case "skills": return list("Skills", (context.skills ?? []).map(s => s.name));
    case "routines": return list("Routines", (context.routines ?? []).map(r => `${r.name} (${r.enabled ? "on" : "paused"})`));
    default: return null;
  }
}

/** "The" and "workspace" can be part of the name. Remove as few words as possible and never break a tie. */
function launchWorkspace(target: string, workspaces: PlanContext["workspaces"]) {
  const full = target.trim().toLowerCase();
  const withoutArticle = full.replace(/^the\s+/, "");
  const withoutSuffix = full.replace(/\s+workspace$/, "");
  for (const names of [[full], [withoutArticle, withoutSuffix], [withoutArticle.replace(/\s+workspace$/, "")]]) {
    const keys = names.map(name => name.replace(/^@/, ""));
    const matches = workspaces.filter(w => keys.includes(w.id.toLowerCase()) || keys.includes(w.name.toLowerCase()));
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  }
}

/** Only explicit, single actions. Rich instructions, implicit targets and ambiguous names need planning. */
function directAction(body: string, context: PlanContext, looking?: Looking | null): LocalReflex | null {
  if (/[;?!\n]|\b(?:and|then|also|unless|if|or|except|instead|without|but)\b/i.test(body)) return null;
  const start = /^(?:start|launch|open)\s+(.+?)\s+(?:in (.+)|here)$/i.exec(body);
  if (start) {
    const worker = namedWorker(start[1], context);
    const workspace = start[2] && !/^(?:this workspace|here)$/i.test(start[2])
      ? launchWorkspace(start[2], context.workspaces)
      : context.workspaces.find(w => w.id === looking?.workspaceId);
    if (!worker || !workspace) return null;
    if (!context.engines.some(e => e.id === worker.engineId && e.available)) {
      return { kind: "answer", text: `${worker.label} is unavailable. Which CLI should I use?` };
    }
    return {
      kind: "steps", tag: "start", label: `${worker.label} in ${workspace.name}`,
      rawSteps: [{ kind: "start", engine: worker.engineId, agent: worker.agentId, workspace: workspace.id }],
    };
  }
  const task = /^(?:add|create) (?:a )?task (?:called|named) ["“]?([^"”]{1,120})["”]?$/i.exec(body);
  if (task && !/\b(?:in|under|for|assign|using|with|run|start)\b/i.test(task[1])) {
    return { kind: "steps", tag: "task", label: task[1], rawSteps: [{ kind: "task", action: "create", name: task[1] }] };
  }
  const move = /^(?:mark|move) (?:the )?task (.+?) (?:as |to )?(done|to do|todo|review)$/i.exec(body);
  if (move) {
    const item = exactItem(move[1], context.tasks ?? [], t => [t.id, t.title]);
    if (item) return { kind: "steps", tag: "task", label: item.title, rawSteps: [{ kind: "task", action: "status", target: item.id, status: move[2] }] };
  }
  return directComputerAction(body);
}

function directComputerAction(body: string): LocalReflex | null {
  const focus = /^(?:focus|switch to) (?:the )?(?:window (?:named )?(.+)|(.+?) window)$/i.exec(body);
  if (focus) {
    const target = focus[1] || focus[2];
    return { kind: "steps", tag: "computer", label: target, rawSteps: [{ kind: "computer", action: "focus-window", target, options: "surface=desktop" }] };
  }
  const workspace = /^(?:switch|go) to (?:the )?(?:omarchy|omachi|oh marchy|hyprland|hyperland|desktop) workspace (?:number )?(10|[1-9]|[a-z]+)$/i.exec(body);
  if (workspace) {
    const digit = Number(workspace[1]) || ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].indexOf(workspace[1].toLowerCase()) + 1;
    if (!digit) return null;
    return { kind: "steps", tag: "computer", label: `workspace ${digit}`, rawSteps: [
      { kind: "computer", action: "key", prompt: `Super+${digit % 10}`, options: "surface=desktop,hyprWorkspace=true" },
    ] };
  }
  // Require a named surface. Never infer that a VibeForge project is a desktop window.
  const scoped = /^(.+?) (?:on|in) (?:the )?(desktop|browser dock|vibe ?forge|[\p{L}\p{N} ._+-]{1,60} window)$/iu.exec(body);
  if (scoped) {
    const place = scoped[2].toLowerCase();
    const surface = place === "browser dock" ? "browser" : /^vibe ?forge$/.test(place) ? "app" : "desktop";
    const window = place.endsWith(" window") ? scoped[2].slice(0, -7).trim() : "";
    const act = (step: Omit<ReflexRawStep, "kind">, label: string): LocalReflex => {
      const rawSteps: ReflexRawStep[] = [];
      if (window) rawSteps.push({ kind: "computer", action: "focus-window", target: window, options: "surface=desktop" });
      rawSteps.push({ ...step, kind: "computer", options: `surface=${surface}` });
      return { kind: "steps", tag: "computer", rawSteps, label };
    };
    const click = /^(click|double[ -]click|right[ -]click) (?:on )?(?:["“]([^"”]{1,100})["”]|([\p{L}\p{N}][\p{L}\p{N} _-]{0,59}))$/iu.exec(scoped[1]);
    if (click) {
      const label = click[2] || click[3];
      if (!click[2] && /\b(?:in|on|at|after|before|when|please|while)\b/i.test(label)) return null;
      return act({ action: click[1].toLowerCase().replace(" ", "-"), target: `label:${label}` }, label);
    }
    const key = /^press (.+)$/i.exec(scoped[1]);
    if (key && validateKeyCombo(key[1])) return act({ action: "key", prompt: key[1] }, key[1]);
    const type = /^type ["“]([^"”\r\n]{1,2000})["”]$/i.exec(scoped[1]);
    if (type) return act({ action: "type", prompt: type[1] }, scoped[2]);
    const scroll = /^scroll (up|down|left|right)(?: ([1-9]|1\d|20))?$/i.exec(scoped[1]);
    if (scroll) {
      const prompt = [scroll[1], scroll[2]].filter(Boolean).join(" ");
      return act({ action: "scroll", prompt }, prompt);
    }
    return null;
  }
  return null;
}

/** A correction only changes the CLI on a single pending start. No additional instructions. */
export function replacementCli(text: string): string | undefined {
  const words = requestBody(text).replace(/[.!]+$/, "");
  return /^(?:(?:actually|no|instead|i meant|i said)[, ]+)?(?:use |switch to )?([\w@-]+(?: [\w-]+){0,2}) instead$/i.exec(words)?.[1] ??
    /^(?:actually|no|i meant|i said)[, ]+(?:use |switch to )?([\w@-]+(?: [\w-]+){0,2})$/i.exec(words)?.[1];
}

const WINDOWS = /^(?:(?:what|which) (?:desktop )?windows are open|(?:list|show me) (?:the |my )?(?:open |desktop )windows)[?!.]*$/i;
const PRESENCE = /^(?:are you (?:still )?there|can you hear me|hello viby|hi viby)[?!.]*$/i;

/** Reject obvious planner requests before doing any asynchronous context work. */
export function mayTryLocal(text: string): boolean {
  const body = requestBody(text);
  if (body.startsWith("/") || planAnswer(text) || replacementCli(text) || PRESENCE.test(body) || WINDOWS.test(body)) return true;
  if (discussionOnly(text) || /\b(?:and|then|also)\b/i.test(body) && !/^(?:remember|note)\b/i.test(body)) return false;
  if (/^(?:focus|scroll|press|type|click|double[ -]click|right[ -]click)\b/i.test(body)) {
    return Boolean(directComputerAction(body.replace(/[.!]+$/, "").trim()));
  }
  return /^(?:what(?:'s|’s)?|list|name|open|show|switch|go to|remember|note|undo|restore|put|mark|clear|pause|disable|turn off|change|set|start|launch|add|create|move)\b/i.test(body);
}

/**
 * Resolves crisp, unambiguous single-intent commands locally in 0ms without calling a planning CLI.
 * Returns `null` when the request is conversational, compound, uncertain, or requires LLM reasoning.
 */
export function resolveLocalReflex(
  said: string,
  context: PlanContext,
  looking?: Looking | null,
  hasWaitingPlan = false,
): LocalReflex | null {
  const trimmed = said.trim();
  if (!trimmed) return null;

  // 1. Explicit slash commands (always deterministic)
  if (trimmed.startsWith("/")) {
    const match = /^\/([a-z-]+)(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (!match) return null;
    const cmd = match[1].toLowerCase();
    const arg = (match[2] ?? "").trim();
    if (cmd === "go" && !arg) return hasWaitingPlan ? { kind: "plan-go" } : null;
    if (cmd === "cancel" && !arg) return hasWaitingPlan ? { kind: "plan-cancel" } : null;
    if ((cmd === "new" || cmd === "clear") && !arg) return { kind: "new-thread" };
    if (cmd === "undo" && !arg) {
      return { kind: "steps", tag: "undo", label: "Undo", rawSteps: [{ kind: "workbench", prompt: "undo" }] };
    }
    if ((cmd === "review" || cmd === "mark-reviewed") && !arg) {
      return { kind: "steps", tag: "reviewed", label: "Mark all runs reviewed", rawSteps: [{ kind: "workbench", prompt: "mark-reviewed" }] };
    }
    if ((cmd === "memory" || cmd === "remember") && arg) {
      return {
        kind: "steps",
        tag: "remember",
        label: arg,
        rawSteps: [{ kind: "memory", action: "append", prompt: arg }],
      };
    }
    if (cmd === "stop-all" && !arg) {
      const own = context.running.filter((r) => r.orchestrated);
      if (!own.length) return null;
      return {
        kind: "steps",
        tag: "stop-all",
        label: `${own.length}`,
        rawSteps: own.map((r) => ({ kind: "stop", target: r.id })),
      };
    }
    if ((cmd === "diagnostics" || cmd === "status") && !arg) {
      return {
        kind: "steps",
        tag: "diagnostics",
        label: "Diagnostics",
        rawSteps: [{ kind: "inspect", action: "diagnostics", prompt: "viby diagnostics" }],
      };
    }
    if (cmd === "trust" && !arg) {
      // The question of the CLI in front when it asks one, else of the only one asking. A CLI that
      // asks nothing would take the Enter as sending what is typed in its prompt.
      const waitingClis = context.running.filter((r) => Boolean(r.waiting));
      const inFront = looking?.ptyId ? context.running.find((r) => r.id === looking.ptyId) : undefined;
      const cli =
        (inFront?.waiting ? inFront : undefined) ??
        (waitingClis.length === 1 ? waitingClis[0] : undefined) ??
        // None shows a question it was recognised by: the one in front, or the only one running.
        (waitingClis.length === 0 ? (inFront ?? (context.running.length === 1 ? context.running[0] : undefined)) : undefined);
      if (cli) {
        return {
          kind: "steps",
          tag: "trust",
          label: `${cli.engine} · ${cli.workspace}`,
          // Yes on the row that says it: Claude Code's question starts on "No, exit", where Enter closes it.
          rawSteps: [{ kind: "key", target: cli.id, prompt: "trust" }],
        };
      }
      return null;
    }
    if ((cmd === "open" || cmd === "show") && arg) {
      const nav = buildShowStep(arg, context, looking);
      if (nav) return { kind: "steps", tag: "show", label: nav.label, rawSteps: [nav.step] };
    }
    return null;
  }

  const body = requestBody(trimmed);
  if (WINDOWS.test(body)) return { kind: "steps", tag: "windows", label: "Open windows", rawSteps: [{ kind: "inspect", action: "windows" }] };
  if (PRESENCE.test(body)) return { kind: "answer", text: "I’m here." };
  const answer = inventory(body, context);
  if (answer) return { kind: "answer", text: answer };
  if (trimmed.includes("?") || discussionOnly(trimmed)) return null;
  const stripped = body.replace(/[.!]+$/, "").trim();
  if (!stripped) return null;
  const lower = stripped.toLowerCase();

  // Remember reflex (can hold natural clauses like "because ...", so check before compound filter)
  const rememberMatch = /^(?:remember(?:\s+that)?[:,\s]+|note(?:\s+that)?[:,\s]+)(.+)$/i.exec(stripped);
  if (rememberMatch) {
    const note = rememberMatch[1].trim();
    if (note.length >= 3 && note.length <= 500) {
      return {
        kind: "steps",
        tag: "remember",
        label: note,
        rawSteps: [{ kind: "memory", action: "append", prompt: note }],
      };
    }
  }

  // Waiting-plan reflexes
  if (hasWaitingPlan) {
    // The same answers a call hears: "go", "go, go, go", "I said go", "never mind" (plan-answer.ts).
    const answer = planAnswer(trimmed);
    if (answer === "go") return { kind: "plan-go" };
    if (answer === "cancel") return { kind: "plan-cancel" };
  }

  // Single-intent undo & mark-reviewed reflexes
  if (/^(?:undo|undo that|undo last delete|undo the last delete|restore that|put that back)$/.test(lower)) {
    return { kind: "steps", tag: "undo", label: "Undo", rawSteps: [{ kind: "workbench", prompt: "undo" }] };
  }
  if (/^(?:mark all(?: runs)? reviewed|clear review inbox|mark everything reviewed)$/.test(lower)) {
    return { kind: "steps", tag: "reviewed", label: "Mark all runs reviewed", rawSteps: [{ kind: "workbench", prompt: "mark-reviewed" }] };
  }

  const direct = directAction(stripped, context, looking);
  if (direct) return direct;

  // Deterministic routine pause & theme switch reflexes when unambiguous and non-compound
  if (!/\b(?:and|then|also)\b/i.test(stripped)) {
    const pauseRoutine = /^(?:pause|disable|turn off)\s+(?:the\s+)?routine\s+(.+)$/i.exec(stripped);
    if (pauseRoutine) {
      const rt = exactItem(pauseRoutine[1], context.routines ?? [], (r) => [r.id, r.name]);
      if (rt) {
        return { kind: "steps", tag: "routine-pause", label: rt.name, rawSteps: [{ kind: "routine", action: "disable", target: rt.id }] };
      }
    }
    const themeSwitch = /^(?:switch|change|set)(?:\s+the)?\s+theme\s+(?:to\s+)?(.+)$/i.exec(stripped);
    if (themeSwitch) {
      const rawTheme = themeSwitch[1].trim();
      if (/^(?:omarchy|auto|system|desktop)$/i.test(rawTheme)) {
        return { kind: "steps", tag: "theme", label: "omarchy", rawSteps: [{ kind: "settings", target: "theme", prompt: "omarchy" }] };
      }
      const themes = context.settings?.app.availableThemes ?? [];
      const matched = findMatch(rawTheme, themes, (id) => [id, id.replace(/[-_]+/g, " ")]);
      if (matched) {
        return { kind: "steps", tag: "theme", label: matched, rawSteps: [{ kind: "settings", target: "theme", prompt: matched }] };
      }
    }
  }

  // Never hijack compound sentences for navigation
  if (/\b(?:and|then|also|start|tell|ask|run|make|create|new|stop|close|kill|apply|discard|check|inspect|search|find|why|how|what)\b/i.test(stripped)) {
    return null;
  }

  // Crisp navigation reflexes
  const showMatch = /^(?:switch to|open up|open|show me|show|go to)\s+(.+?)(?:,?\s+please)?$/i.exec(stripped);
  if (showMatch && !/\b(?:in|with|for|on|if|but|instead)\b/i.test(showMatch[1])) {
    const nav = buildShowStep(showMatch[1], context, looking);
    if (nav) return { kind: "steps", tag: "show", label: nav.label, rawSteps: [nav.step] };
  }

  return null;
}
