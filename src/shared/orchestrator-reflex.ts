// Deterministic 0ms local reflex parser for crisp, unambiguous single-intent Viby commands
// (slash commands, Go/Cancel on a waiting plan, Undo, Mark reviewed, Remember, deep-link navigation,
// workbench actions, instant settings toggles, diagnostics/inventory, and scoped Computer Use).
// Pure and Node-free so desktop, voice calls, and phone companion share identical reflex logic.

import { parseComputerCoordinates, validateKeyCombo } from "./computer-use.js";
import { cleanQuery, fuzzyMatchName, numbersMatch, squashName } from "./orchestrator-fuzzy.js";
import { discussionOnly, exactItem, namedWorker, requestBody } from "./orchestrator-intent.js";
import { normalizeSettingsSection } from "./orchestrator-settings.js";
import { planAnswer } from "./plan-answer.js";
import { parseRemindMe } from "./reminders.js";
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
  schedule?: string;
  options?: string;
}

export type LocalReflex =
  | { kind: "plan-go" }
  | { kind: "plan-cancel" }
  | { kind: "new-thread" }
  | { kind: "answer"; text: string }
  | {
      kind: "steps";
      tag:
        | "show"
        | "undo"
        | "reviewed"
        | "remember"
        | "remind"
        | "stop-all"
        | "diagnostics"
        | "trust"
        | "routine-pause"
        | "routine"
        | "theme"
        | "settings"
        | "workbench"
        | "read"
        | "stop"
        | "start"
        | "task"
        | "computer"
        | "windows";
      label: string;
      rawSteps: ReflexRawStep[];
    };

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
  browser: "browser",
  web: "browser",
  webbrowser: "browser",
  settings: "settings",
  setting: "settings",
};

const POLITE_PREFIX = /^(?:(?:can|could|would|will)\s+you)(?:\s+please)?\s+/i;
const TEMPORAL_OR_CONDITIONAL = /\b(?:when|after|before|until|once|later|tomorrow|unless|if|or|except|instead|without|but)\b/i;

function stripPolitePrefix(body: string): { body: string; polite: boolean } {
  const m = POLITE_PREFIX.exec(body);
  if (!m) return { body, polite: false };
  return { body: body.slice(m[0].length).trim(), polite: true };
}

function findMatch<T>(query: string, items: readonly T[], nameOf: (item: T) => string[]): T | null {
  if (!items.length) return null;
  const cleaned = cleanQuery(query);
  const wanted = squashName(cleaned);
  if (!wanted) return null;
  const numbered = /\p{Nd}/u.test(cleaned);
  // Rank each item once, even when several aliases of the same CLI match. Never let
  // an incomplete number ("stop pty-2" vs "pty-20") or a single initial pick a target.
  let best = 0;
  let match: T | null = null;
  for (const item of items) {
    let rank = 0;
    for (const raw of nameOf(item)) {
      if (!raw || (numbered && !numbersMatch(cleaned, cleanQuery(raw)))) continue;
      const name = squashName(raw);
      if (name === wanted) {
        rank = 3;
        break;
      }
      if (wanted.length >= 3 && name.includes(wanted)) rank = Math.max(rank, name.startsWith(wanted) ? 2 : 1);
    }
    if (rank > best) {
      best = rank;
      match = item;
    } else if (rank === best) {
      if (best === 3) return null;
      match = null;
    }
  }
  return best ? match : fuzzyMatchName(cleaned, items, nameOf);
}

function runningNamesForReflex(r: PlanContext["running"][number]): string[] {
  return [
    r.id,
    ...(r.handle ? [r.handle] : []),
    ...(r.agentName ? [r.agentName, `${r.agentName} ${r.workspace}`, `${r.agentName} in ${r.workspace}`] : []),
    ...(r.instance ? [`${r.engine} #${r.instance}`, ...(r.agentName ? [`${r.agentName} #${r.instance}`] : [])] : []),
    r.engine,
    `${r.engine} ${r.workspace}`,
    `${r.engine} in ${r.workspace}`,
  ];
}

function buildShowStep(rawTarget: string, context: PlanContext, looking?: Looking | null): { step: ReflexRawStep; label: string } | null {
  const cleaned = rawTarget
    .replace(/^(?:the|my|die|der|das|los|las|les|os|as)\s+/i, "")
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
    const sec = normalizeSettingsSection(settingsMatch[1] || settingsMatch[2] || "");
    if (sec) {
      return {
        step: { kind: "show", target: "settings", options: `section=${sec}` },
        label: `Settings · ${sec}`,
      };
    }
  }

  // "<agent>'s <tab>" or "<agent> <tab>"
  const agentTabMatch = /^(.+?)(?:'s|’s)?\s+(chats|brief|memory|skills|folders|runs|settings)$/i.exec(cleaned);
  if (agentTabMatch && !VIEW_ALIASES[squashName(cleaned)]) {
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
  const viewKey = squashName(cleaned);
  if (Object.hasOwn(VIEW_ALIASES, viewKey)) {
    const label = cleaned[0].toUpperCase() + cleaned.slice(1);
    return { step: { kind: "show", target: VIEW_ALIASES[viewKey] }, label };
  }

  // Workspace / Live CLI / Agent / Task / Routine / Skill / Chat / Copy
  const ws = findMatch(cleaned, context.workspaces, (w) => [w.id, w.name]);
  if (ws) return { step: { kind: "show", workspace: ws.id }, label: ws.name };

  const cli = findMatch(cleaned, context.running, runningNamesForReflex);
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

const MULTILINGUAL_RUNNING =
  /^(?:was läuft|was laeuft|qué está corriendo|que esta corriendo|qué está en ejecución|que esta en ejecucion|qu['’]est-ce qui tourne|qu['’]est-ce qui est en cours|o que está rodando|o que esta rodando|何が動いてる|何が実行中|什么在运行|正在运行什么)(?:\s*(?:gerade|ahora|maintenant|agora))?$/i;

const WHO_IS_WORKING = /^(?:who(?:'s|’s| is) working(?: right now)?|which clis are working(?: right now)?)$/i;
const COPIES_OR_CHATS_Q = /^(?:(?:list|show|name) (?:my |the |all )?|what |how many )(copies|chats)(?: do i have| are available| are there)?$/i;

export function inventoryQuestion(text: string): string | undefined {
  return inventoryKind(stripPolitePrefix(requestBody(text)).body.toLowerCase().replace(/[?!.。？]+$/u, "").trim());
}

function inventoryKind(question: string): string | undefined {
  if (
    /^(?:what(?:'s|’s| is) running(?: right now)?|(?:list|show) (?:my |the )?(?:running|active) clis)$/.test(question) ||
    WHO_IS_WORKING.test(question) ||
    MULTILINGUAL_RUNNING.test(question)
  ) {
    return "running";
  }
  return /^(?:(?:list|name) (?:my |the |all )?|what |how many )(workspaces|agents|routines|clis|skills|tasks)(?: do i have| are available| are there)?$/.exec(question)?.[1];
}

/** Only short, self-contained questions. Do not send terminal content or task bodies to speech. */
function inventory(question: string, context: PlanContext): string | null {
  const list = (what: string, names: string[]) =>
    names.length ? `${what} (${names.length}): ${names.slice(0, 12).join(", ")}${names.length > 12 ? ` and ${names.length - 12} more` : ""}.` : `No ${what.toLowerCase()}.`;
  if (context.unreadable?.length) return null;
  if (WHO_IS_WORKING.test(question)) {
    return list("Working CLIs", context.running.filter((r) => r.working).map((r) => `${r.engine} in ${r.workspace}`));
  }
  const extraMatch = COPIES_OR_CHATS_Q.exec(question);
  if (extraMatch) {
    if (extraMatch[1] === "copies" && context.copies !== undefined) {
      return list("Copies", context.copies.map((c) => `${c.name} (${c.workspace})`));
    }
    if (extraMatch[1] === "chats" && context.chats !== undefined) {
      return list("Chats", context.chats.map((c) => `${c.title} (${c.engine})`));
    }
    return null;
  }
  switch (inventoryKind(question)) {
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

const ORDINAL_MAP: Record<string, string> = {
  first: "1",
  "1st": "1",
  second: "2",
  "2nd": "2",
  third: "3",
  "3rd": "3",
  fourth: "4",
  "4th": "4",
  fifth: "5",
  "5th": "5",
  last: "last",
};

const WORKSPACE_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function parseWorkspaceNumber(raw: string): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return n;
  const idx = WORKSPACE_WORDS.indexOf(raw.toLowerCase());
  return idx >= 0 ? idx + 1 : 0;
}

const NUMBER_WORDS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
];

function spokenNumber(raw: string): number | null {
  const text = raw.trim().toLowerCase();
  if (/^\d{1,2}$/.test(text)) return Number(text);
  const twenty = /^twenty[ -](one|two|three|four)$/.exec(text);
  if (twenty) return 20 + NUMBER_WORDS.indexOf(twenty[1]);
  const at = NUMBER_WORDS.indexOf(text);
  return at >= 0 ? at : null;
}

/**
 * A key as people say it: "F8", "F eight", "the F8 key", "numpad one", "1 on my numpad", "Ctrl+S".
 * Speech-to-text writes F-keys and the keypad in words. Null for anything else.
 */
export function spokenKey(raw: string): string | null {
  const text = raw.trim().replace(/^the\s+/i, "").replace(/\s+(?:key|button)$/i, "").trim();
  const pad =
    /^(?:num(?:ber)?\s*pad|key\s*pad|kp)[\s_-]*(\w+)$/i.exec(text) ??
    /^(?:(?:the\s+)?(?:number|key|digit)\s+)?(\w+)\s+on\s+(?:my|the)\s+(?:num(?:ber)?\s*pad|key\s*pad)$/i.exec(text);
  if (pad) {
    const digit = spokenNumber(pad[1]);
    return digit !== null && digit <= 9 ? `KP_${digit}` : null;
  }
  const fn = /^f[\s-]?(\d{1,2}|[a-z]+(?:[ -][a-z]+)?)$/i.exec(text);
  if (fn) {
    const n = spokenNumber(fn[1]);
    return n !== null && n >= 1 && n <= 24 ? `F${n}` : null;
  }
  return validateKeyCombo(text) ? text : null;
}

/**
 * Desktop requests said plainly, as in the founder's session of 2026-12-18 ("go to workspace four",
 * "press F8", "workspace 4, press F8 to mute the audio"): run at once, without the planner. A
 * numbered workspace is the desktop's unless a VibeForge workspace has that number in its name. Only
 * an F-key or a keypad key goes at once, to the window in front: "press ctrl+Q" or "press Escape"
 * could close whatever that is, and wait for the planner. Why a key is pressed ("to mute the
 * audio") is the person's, not the key's.
 */
function plainDesktopAction(body: string, context: PlanContext): LocalReflex | null {
  const text = body
    .replace(/^(?:(?:okay|ok|alright|all right|right|now|so|yeah|yes|please|and|then|hey viby|viby)[,.!]?\s+)+/i, "")
    .replace(/(?:\s+(?:now|again|please|for me|once))+$/i, "")
    .trim();
  const workspaceClause = /^(?:(?:go|switch|move|jump|take me|bring me|head)\s+(?:back\s+)?to\s+)?(?:the\s+)?(?:desktop\s+)?workspace\s+(?:number\s+)?(\w+)/i;
  const pressClause = /^(?:press|hit|tap|push)\s+(.+?)(?:\s+(?:to|so|so that|in order to|which|that will)\s+.+)?$/i;
  const desktopWorkspace = (raw: string): number | null => {
    const n = spokenNumber(raw);
    if (n === null || n < 1 || n > 10) return null;
    const named = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${n}|${NUMBER_WORDS[n]})(?:$|[^\\p{L}\\p{N}])`, "iu");
    const taken = context.workspaces.some((w) => named.test(w.name));
    return taken ? null : n;
  };
  const switchStep = (n: number) => ({ kind: "computer" as const, action: "key", prompt: `Super+${n % 10}`, options: "surface=desktop,hyprWorkspace=true" });
  const harmless = (key: string | null) => (key && /^(?:F(?:[1-9]|1\d|2[0-4])|KP_\w+)$/.test(key) ? key : null);
  const keyStep = (key: string) => ({ kind: "computer" as const, action: "key", prompt: key, options: "surface=desktop" });

  const ws = workspaceClause.exec(text);
  if (ws) {
    const n = desktopWorkspace(ws[1]);
    if (!n) return null;
    const rest = text.slice(ws[0].length).replace(/^(?:\s*,\s*|\s+)(?:and\s+)?(?:then\s+)?/i, "").trim();
    // Said only "go to workspace 4": "workspace 4" alone could be a question about it.
    if (!rest) return /^(?:go|switch|move|jump|take me|bring me|head)\b/i.test(text) ? { kind: "steps", tag: "computer", label: `workspace ${n}`, rawSteps: [switchStep(n)] } : null;
    const press = pressClause.exec(rest);
    const key = harmless(press ? spokenKey(press[1]) : null);
    if (!key) return null;
    return { kind: "steps", tag: "computer", label: key, rawSteps: [switchStep(n), keyStep(key)] };
  }
  const press = pressClause.exec(text);
  const key = harmless(press ? spokenKey(press[1]) : null);
  return key ? { kind: "steps", tag: "computer", label: key, rawSteps: [keyStep(key)] } : null;
}

const VAGUE_TYPE_WORD = /^(?:this|that|it|something|anything|here|there|my|the)$/i;
const COMPUTER_PREFIX = /^(?:focus|switch to|scroll|press|type|click|double[ -]click|right[ -]click|move|maximize|maximise|fullscreen|unfullscreen|toggle fullscreen|close)\b/i;

/** Only quoted text and labels are literals. Everything else still goes through the single-command guards. */
function computerSyntax(body: string): string {
  if (!/^(?:press|scroll|type|click|double[ -]click|right[ -]click) /i.test(body)) return body;
  return body.replace(/"[^"“”\r\n]*"|“[^"“”\r\n]*”/g, match => "_".repeat(match.length));
}

function namedWindow(name: string): boolean {
  return /[\p{L}\p{N}]/u.test(name) && !VAGUE_TYPE_WORD.test(name) &&
    !/^(?:current|active|focused|other|next|previous|last|any|all|a|an|window)$/i.test(name);
}

function controlLabel(raw: string): string | null {
  const quoted = /^["“]([^"“”\x00-\x1f]{1,100})["”]$/.exec(raw);
  if (quoted) {
    const label = quoted[1].trim();
    // A hash suffix is reserved by parseComputerLabel. A quoted literal must not select another control.
    return label && !/\S#(?:[1-9]\d{0,2}|last)$/i.test(label) ? label : null;
  }
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _./+:'&-]{0,59}$/u.test(raw) || VAGUE_TYPE_WORD.test(raw) || parseComputerCoordinates(raw)) return null;
  if (/\b(?:in|on|into|near|at|please|while)\b/i.test(raw) && !/^(?:(?:sign|log) in|turn on)$/i.test(raw)) return null;
  return raw;
}

/** Share the same explicit selectors between a click and click-to-focus before typing. */
function controlTarget(input: string): { label: string; option: string } | null {
  const raw = input.trim();
  const selector = /^(?:(?:the )?(first|second|third|fourth|fifth|last|1st|2nd|3rd|4th|5th)|the (top|bottom|leftmost|rightmost)) (.+)$/i.exec(raw);
  if (selector) {
    const label = controlLabel(selector[3]);
    const option = selector[1] ? "nth=" + ORDINAL_MAP[selector[1].toLowerCase()] : "pos=" + selector[2].toLowerCase().replace(/most$/, "");
    return label ? { label, option } : null;
  }
  const name = raw.replace(/^the /i, "");
  const near = /^("[^"]+"|“[^”]+”|[^"“”]+?) near (.+)$/i.exec(name);
  const label = controlLabel(near ? near[1].trim() : name);
  if (!label) return null;
  if (!near) return { label, option: "" };
  const anchor = controlLabel(near[2].trim());
  // parseOptions splits at commas and semicolons and removes surrounding quotes.
  return anchor && !/[,;]|^'|'$/.test(anchor) ? { label, option: "near=" + anchor } : null;
}

const COMPUTER_SCOPE = /^(.+) (?:on|in) (?:the )?(desktop|browser(?: dock)?|vibe ?forge|[\p{L}\p{N} ._+-]{1,60} window)$/iu;
const SUBMIT_SUFFIX = /\s+and\s+(?:(?:press|hit)\s+(?:enter|return)|submit)$/i;

function directComputerAction(body: string): LocalReflex | null {
  if (!COMPUTER_PREFIX.test(body)) return null;
  if (!/\bthen\b/i.test(body)) return singleComputerAction(body);

  // Only split outside quoted text. All commands must share one explicit destination.
  const parts: string[] = [];
  let offset = 0;
  for (const match of computerSyntax(body).matchAll(/,? +(?:and +)?then +/gi)) {
    if (parts.length === 3) return null;
    parts.push(body.slice(offset, match.index));
    offset = match.index + match[0].length;
  }
  if (!parts.length) return singleComputerAction(body);
  const last = body.slice(offset);
  const submit = SUBMIT_SUFFIX.exec(last)?.[0] ?? "";
  const scoped = COMPUTER_SCOPE.exec(last.slice(0, last.length - submit.length));
  if (!scoped || /^desktop$/i.test(scoped[2])) return null;
  parts.push(scoped[1]);

  const rawSteps: ReflexRawStep[] = [];
  let label = "";
  for (const [index, part] of parts.entries()) {
    // A literal is mandatory here. Never turn an unquoted dictation containing
    // "then" into a sequence, or let an extra scope override the destination.
    if (!/^(?:click |double[ -]click |right[ -]click |press |scroll |type ["“])/i.test(part)) return null;
    const suffix = index === parts.length - 1 ? submit : "";
    const action = singleComputerAction(part + " in " + scoped[2] + suffix);
    if (action?.kind !== "steps" || action.tag !== "computer") return null;
    const step = action.rawSteps.at(-1)!;
    if (step.action === "key") {
      const combo = validateKeyCombo(step.prompt)!;
      // Compositor shortcuts can leave the selected window or switch workspaces.
      if (combo.modifiers.includes("super") || combo.modifiers.includes("alt")) return null;
    }
    if (index === 0 && action.rawSteps.length === 2) rawSteps.push(action.rawSteps[0]);
    rawSteps.push(step);
    label = action.label;
  }
  return { kind: "steps", tag: "computer", label, rawSteps };
}

function singleComputerAction(body: string): LocalReflex | null {
  // Handle trailing `and press enter` / `and hit enter` / `and submit` ONLY for `type` commands.
  let submit = false;
  let core = body;
  if (/^type\s+/i.test(body)) {
    const subMatch = SUBMIT_SUFFIX.exec(body);
    if (subMatch) {
      core = body.slice(0, subMatch.index).trim();
      submit = true;
    }
  }
  const scrollUntil = /^scroll (up|down|left|right) (?:to|until) (.+)$/i.exec(core);
  if (scrollUntil) {
    const restSyntax = computerSyntax(scrollUntil[2]);
    if (!/[,;?!"“”\r\n]|\b(?:and|then|also|while|not|never|don['’]?t)\b/i.test(restSyntax) && !TEMPORAL_OR_CONDITIONAL.test(restSyntax)) {
      const dir = scrollUntil[1].toLowerCase();
      const target = controlLabel(scrollUntil[2].trim());
      if (target) {
        return {
          kind: "steps",
          tag: "computer",
          label: `scroll ${dir} to ${target}`,
          rawSteps: [{ kind: "computer", action: "scroll", prompt: `${dir} 3`, options: `surface=desktop,until=label:${JSON.stringify(target)}` }],
        };
      }
    }
  }
  const syntax = computerSyntax(core);
  if (/[,;?!"“”\r\n]|\b(?:and|then|also|while|not|never|don['’]?t)\b/i.test(syntax) || TEMPORAL_OR_CONDITIONAL.test(syntax)) return null;

  const focus = /^(?:focus|switch to) (?:the )?(?:window (?:named )?(.+)|(.+?) window)$/i.exec(core);
  if (focus) {
    const target = (focus[1] || focus[2]).trim();
    if (!namedWindow(target)) return null;
    return { kind: "steps", tag: "computer", label: target, rawSteps: [{ kind: "computer", action: "focus-window", target, options: "surface=desktop" }] };
  }

  const moveWs = /^move (?:the )?(.+?)(?: window)? to (?:(?:omarchy|omachi|omarki|ohmarchy|hyprland|desktop)\s+)?workspace (?:number )?(10|[1-9]|[a-z]+)$/i.exec(core);
  if (moveWs) {
    const digit = parseWorkspaceNumber(moveWs[2]);
    if (!digit) return null;
    const win = moveWs[1].trim();
    if (!namedWindow(win)) return null;
    return {
      kind: "steps",
      tag: "computer",
      label: `${win} → workspace ${digit}`,
      rawSteps: [{ kind: "computer", action: "move-window-workspace", target: win, prompt: String(digit), options: "surface=desktop" }],
    };
  }

  const fullscreen = /^(?:maximize|maximise|fullscreen|unfullscreen|toggle fullscreen(?: on)?)\s+(?:the )?(.+?) window$/i.exec(core);
  if (fullscreen) {
    const win = fullscreen[1].trim();
    if (!namedWindow(win)) return null;
    return {
      kind: "steps",
      tag: "computer",
      label: win,
      rawSteps: [{ kind: "computer", action: "toggle-fullscreen", target: win, options: "surface=desktop" }],
    };
  }

  const closeWin = /^close (?:the )?(.+?) window$/i.exec(core);
  if (closeWin) {
    const win = closeWin[1].trim();
    if (!namedWindow(win)) return null;
    return {
      kind: "steps",
      tag: "computer",
      label: win,
      rawSteps: [{ kind: "computer", action: "close-window", target: win, options: "surface=desktop" }],
    };
  }

  const workspace = /^(?:switch|go) to (?:the )?(?:omarchy|omachi|omarki|ohmarchy|oh marchy|hyprland|hyperland|desktop) workspace (?:number )?(10|[1-9]|[a-z]+)$/i.exec(core);
  if (workspace) {
    const digit = parseWorkspaceNumber(workspace[1]);
    if (!digit) return null;
    return {
      kind: "steps",
      tag: "computer",
      label: `workspace ${digit}`,
      rawSteps: [{ kind: "computer", action: "key", prompt: `Super+${digit % 10}`, options: "surface=desktop,hyprWorkspace=true" }],
    };
  }

  // Resolve the trailing scope first so "click on Sign in in Notes window" targets Notes.
  const scoped = COMPUTER_SCOPE.exec(core);
  if (scoped) {
    const place = scoped[2].toLowerCase();
    const surface = place === "browser" || place === "browser dock" ? "browser" : /^vibe ?forge$/.test(place) ? "app" : "desktop";
    const window = place.endsWith(" window") ? scoped[2].slice(0, -7).trim() : "";
    if (place.endsWith(" window") && !namedWindow(window)) return null;
    const act = (step: Omit<ReflexRawStep, "kind">, label: string, extraOpts = ""): LocalReflex => {
      const rawSteps: ReflexRawStep[] = [];
      if (window) rawSteps.push({ kind: "computer", action: "focus-window", target: window, options: "surface=desktop" });
      rawSteps.push({ ...step, kind: "computer", options: extraOpts ? `surface=${surface},${extraOpts}` : `surface=${surface}` });
      return { kind: "steps", tag: "computer", rawSteps, label };
    };

    const click = /^(click|double[ -]click|right[ -]click) (?:on )?(.+)$/i.exec(scoped[1]);
    if (click) {
      const target = controlTarget(click[2]);
      if (!target) return null;
      return act(
        { action: click[1].toLowerCase().replace(" ", "-"), target: `label:${target.label}` },
        target.label,
        target.option,
      );
    }

    const key = /^press (.+)$/i.exec(scoped[1]);
    if (key && !submit && validateKeyCombo(key[1])) return act({ action: "key", prompt: key[1] }, key[1]);

    const type = /^type (?:["“]([^"“”\r\n]{1,2000})["”]|([^"“”\r\n]{1,200}?))(?: into (.+))?$/i.exec(scoped[1]);
    if (type) {
      const text = type[1] ?? type[2].trim();
      if (/[\x00-\x1f;]/.test(text)) return null;
      if (!type[1] && (!text || VAGUE_TYPE_WORD.test(text) || /\b(?:in|on|into)\b/i.test(text))) return null;
      const submitOption = submit ? "submit=true" : "";
      if (!type[3]) return act({ action: "type", prompt: text }, scoped[2], submitOption);
      const target = controlTarget(type[3]);
      if (!target) return null;
      return act(
        { action: "type", target: `label:${target.label}`, prompt: text },
        target.label,
        [target.option, submitOption].filter(Boolean).join(","),
      );
    }

    const scroll = /^scroll (up|down|left|right)(?: ([1-9]|1\d|20))?$/i.exec(scoped[1]);
    if (scroll && !submit) {
      const prompt = [scroll[1], scroll[2]].filter(Boolean).join(" ");
      return act({ action: "scroll", prompt }, prompt);
    }
    return null;
  }
  return null;
}

/** Only explicit actions. Rich instructions, implicit targets and ambiguous names need planning. */
function directAction(body: string, context: PlanContext, looking?: Looking | null): LocalReflex | null {
  // Computer commands have their own grammar for quoted text, sequences and submission.
  const comp = directComputerAction(body);
  if (comp) return comp;

  if (/[;?!\n]|\b(?:and|then|also)\b/i.test(body) || TEMPORAL_OR_CONDITIONAL.test(body)) return null;

  const start = /^(?:start|launch|open)\s+(.+?)\s+(?:in (.+)|here)$/i.exec(body);
  if (start) {
    if (/\b(?:to\s+\S+|orchestrator|planner|executor)\b/i.test(start[1]) || (start[2] && /\b(?:to\s+\S+|orchestrator|planner|executor)\b/i.test(start[2]))) return null;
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
  return null;
}

function workbenchReflex(lower: string, looking?: Looking | null): LocalReflex | null {
  if (/^(?:open|show) (?:the )?(?:files|file tree|files panel)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Files", rawSteps: [{ kind: "workbench", prompt: "open-files" }] };
  }
  if (/^(?:open|show) (?:the )?(?:browser dock|preview)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Preview", rawSteps: [{ kind: "workbench", prompt: "open-preview" }] };
  }
  if (/^(?:open|show) (?:the )?(?:viewer|file viewer|viewing (?:area|panel))$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Viewer", rawSteps: [{ kind: "workbench", prompt: "open-viewer", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  if (/^(?:expand|maximize|enlarge) (?:the )?(?:viewer|file viewer|viewing (?:area|panel))$/.test(lower) || /^(?:make (?:the )?(?:viewer|viewing (?:area|panel)) (?:bigger|larger|full interior|expanded))$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Expand Viewer", rawSteps: [{ kind: "workbench", prompt: "viewer-expand", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  if (/^(?:full[- ]?screen (?:the )?(?:viewer|file viewer)|put (?:the )?(?:viewer|file viewer) in full[- ]?screen|viewer full[- ]?screen)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Viewer fullscreen", rawSteps: [{ kind: "workbench", prompt: "viewer-fullscreen", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  if (/^(?:restore|dock|shrink|unexpand|minimize) (?:the )?(?:viewer|file viewer|viewing (?:area|panel))$/.test(lower) || /^exit (?:the )?viewer full[- ]?screen$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Restore Viewer", rawSteps: [{ kind: "workbench", prompt: "viewer-restore", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  if (/^(?:next (?:image|file|photo|picture|artifact|slide)(?: in (?:the )?viewer)?|viewer next)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Next file", rawSteps: [{ kind: "workbench", prompt: "viewer-next", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  if (/^(?:(?:prev|previous) (?:image|file|photo|picture|artifact|slide)(?: in (?:the )?viewer)?|viewer (?:prev|previous))$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Previous file", rawSteps: [{ kind: "workbench", prompt: "viewer-prev", ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }] };
  }
  // Conversational & explicit viewer requests: "show that in the viewer", "show the latest image in the viewer", "show output.png in viewer", "show that in the viewer expanded"
  const inViewer = /^(?:please\s+)?(?:show|open|display|view|pull up|bring up|put)\s+(.+?)\s+in\s+(?:the\s+)?(?:file\s+)?(?:viewer|viewing\s+(?:area|panel))(?:\s+(expanded|full[- ]?screen))?$/i.exec(lower);
  if (inViewer) {
    const rawWhat = inViewer[1].trim();
    const rawMode = inViewer[2]?.toLowerCase().replace(/[^a-z]/g, "");
    const modeOpt = rawMode === "fullscreen" ? "mode=fullscreen" : rawMode === "expanded" ? "mode=expanded" : "";
    const kindMatch = /^(?:that|this|it|the\s+(?:last|latest|newest|recent)?|my\s+(?:last|latest|newest|recent)?)?\s*(image|img|photo|picture|screenshot|render|diagram|logo|mockup|svg|video|clip|audio|song|track|pdf|document|markdown|3d\s*model|model|mesh|html|file|output|artifact)$/i.exec(rawWhat);
    const pronounOnly = /^(?:that|this|it|that\s+one|the\s+(?:last|latest|newest|recent)\s*(?:one|file|output|artifact)?)$/i.test(rawWhat);
    const kindWord = kindMatch?.[1]?.toLowerCase().replace(/\s+/g, "");
    const kindOpt = kindWord && !/^(?:file|output|artifact)$/.test(kindWord) ? `kind=${kindWord === "3dmodel" ? "model3d" : kindWord}` : "";
    const explicitTarget = !pronounOnly && !kindMatch ? rawWhat.replace(/^["'`]|["'`]$/g, "").trim() : "";
    const options = [kindOpt, modeOpt].filter(Boolean).join(", ");
    return {
      kind: "steps",
      tag: "workbench",
      label: explicitTarget ? `Show ${explicitTarget} in Viewer` : "Show in Viewer",
      rawSteps: [
        {
          kind: "workbench",
          prompt: "viewer",
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(options ? { options } : {}),
          ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}),
        },
      ],
    };
  }
  if (/^(?:open|show) (?:the )?browser$/.test(lower)) {
    return { kind: "steps", tag: "show", label: "Browser", rawSteps: [{ kind: "show", target: "browser" }] };
  }
  if (/^(?:close|hide) (?:the )?(?:side panel|side|browser dock|files panel|viewer|file viewer|viewing (?:area|panel))$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Close side panel", rawSteps: [{ kind: "workbench", prompt: "close-side" }] };
  }
  if (/^(?:reload|refresh) (?:the )?(?:browser dock|preview)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Reload preview", rawSteps: [{ kind: "workbench", prompt: "reload-preview" }] };
  }
  if (/^(?:reload|refresh) (?:the )?browser$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Reload browser", rawSteps: [{ kind: "workbench", prompt: "reload-browser" }] };
  }
  if (/^split(?: (?:the )?pane)? right$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Split right", rawSteps: [{ kind: "workbench", prompt: "split-right" }] };
  }
  if (/^split(?: (?:the )?pane)? down$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Split down", rawSteps: [{ kind: "workbench", prompt: "split-down" }] };
  }
  if (/^(?:zoom|unzoom|toggle zoom)(?: (?:the )?pane)?$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Zoom pane", rawSteps: [{ kind: "workbench", prompt: "zoom" }] };
  }
  if (/^(?:focus )?next (?:pane|terminal)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Next pane", rawSteps: [{ kind: "workbench", prompt: "next-pane" }] };
  }
  if (/^(?:focus )?(?:prev|previous) (?:pane|terminal)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Previous pane", rawSteps: [{ kind: "workbench", prompt: "prev-pane" }] };
  }
  if (/^tile (?:the )?(?:panes|terminals)$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Tile panes", rawSteps: [{ kind: "workbench", prompt: "tile-panes" }] };
  }
  if (/^(?:put panes in )?one row$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "One row", rawSteps: [{ kind: "workbench", prompt: "one-row" }] };
  }
  if (/^single pane$/.test(lower)) {
    return { kind: "steps", tag: "workbench", label: "Single pane", rawSteps: [{ kind: "workbench", prompt: "single-pane" }] };
  }
  if (/^(?:open|reveal) (?:this |the )?folder$/.test(lower) && looking?.workspaceId) {
    return { kind: "steps", tag: "workbench", label: "Open folder", rawSteps: [{ kind: "workbench", prompt: "open-folder", workspace: looking.workspaceId }] };
  }
  return null;
}

const TOGGLE_SETTINGS_MAP: Record<string, { target: string; label: string }> = {
  "streamer mode": { target: "streamerMode", label: "Streamer Mode" },
  "privacy mode": { target: "privacyMode", label: "Privacy Mode" },
  "zerg mode": { target: "zergMode", label: "ZERG MODE" },
  sounds: { target: "sounds", label: "Sounds" },
  sound: { target: "sounds", label: "Sounds" },
  notifications: { target: "notifications", label: "Notifications" },
  notification: { target: "notifications", label: "Notifications" },
  "strict offline": { target: "strictOffline", label: "Strict Offline" },
  "strict offline mode": { target: "strictOffline", label: "Strict Offline" },
  "local mode": { target: "local", label: "Local mode" },
  "local ai mode": { target: "local", label: "Local mode" },
};

function settingsToggleReflex(lower: string): LocalReflex | null {
  if (/^(?:switch to|use|enable|turn on) cloud mode$/.test(lower)) {
    return { kind: "steps", tag: "settings", label: "Cloud mode", rawSteps: [{ kind: "settings", target: "local", prompt: "off" }] };
  }
  if (/^(?:switch to|use) local(?: ai)? mode$/.test(lower)) {
    return { kind: "steps", tag: "settings", label: "Local mode", rawSteps: [{ kind: "settings", target: "local", prompt: "on" }] };
  }
  const m1 = /^(turn on|turn off|enable|disable)\s+(?:the\s+)?(streamer mode|privacy mode|zerg mode|sounds?|notifications?|strict offline(?: mode)?|local(?: ai)? mode)$/.exec(lower);
  if (m1) {
    const spec = TOGGLE_SETTINGS_MAP[m1[2]];
    const flag = m1[1] === "turn on" || m1[1] === "enable" ? "on" : "off";
    return { kind: "steps", tag: "settings", label: `${spec.label} ${flag}`, rawSteps: [{ kind: "settings", target: spec.target, prompt: flag }] };
  }
  const m2 = /^(?:(?:turn|switch|set)\s+(?:the\s+)?)?(streamer mode|privacy mode|zerg mode|sounds?|notifications?|strict offline(?: mode)?|local(?: ai)? mode)\s+(on|off)$/.exec(lower);
  if (m2) {
    const spec = TOGGLE_SETTINGS_MAP[m2[1]];
    const flag = m2[2];
    return { kind: "steps", tag: "settings", label: `${spec.label} ${flag}`, rawSteps: [{ kind: "settings", target: spec.target, prompt: flag }] };
  }
  return null;
}

function diagnosticsReflex(lower: string): LocalReflex | null {
  if (/^(?:check |show )?(?:my |the )?(?:plan limits?|quotas?|token usage)$/.test(lower)) {
    return { kind: "steps", tag: "diagnostics", label: "Plan limits", rawSteps: [{ kind: "inspect", prompt: "plan limits" }] };
  }
  if (/^(?:how much storage(?: am i using| is used)?|(?:check |show )?(?:my |the )?(?:run )?storage(?: usage)?)$/.test(lower)) {
    return { kind: "steps", tag: "diagnostics", label: "Storage", rawSteps: [{ kind: "inspect", action: "storage", prompt: "storage" }] };
  }
  if (/^(?:any problems|any issues|check (?:for )?(?:problems|issues|diagnostics)|show diagnostics)$/.test(lower)) {
    return { kind: "steps", tag: "diagnostics", label: "Problems", rawSteps: [{ kind: "inspect", action: "problems", prompt: "problems" }] };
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

const MULTILINGUAL_UNDO =
  /^(?:undo|undo that|undo last delete|undo the last delete|restore that|put that back|rückgängig|rueckgaengig|mach das rückgängig|deshacer|deshaz eso|annuler|annule ça|annule ca|desfazer|desfaz isso|元に戻して|元に戻す|取り消して|撤销|撤回)$/i;

const MULTILINGUAL_SHOW_PREFIX = /^(?:switch to|open up|open|show me|show|go to|öffne|oeffne|zeige|zeig|abre|abra|muestra|ouvre|affiche|montre|mostra|mostre)\s+(.+?)(?:,?\s+(?:please|bitte|por favor|s['’]il te plaît|s['’]il vous plaît))?$/i;
const CJK_SHOW = /^(?:(?:打开|显示)\s*(.+)|(.+?)\s*(?:を開いて|を表示))$/;

const REMEMBER_INTERROGATIVE = /^(?:when|what|where|why|how|who|which|if|whether)\b/i;
const REMEMBER_COMPOUND_IMPERATIVE = /(?:,|;|\band\b)\s*(?:then\s+)?(?:start|launch|open|run|tell|ask|fix|stop|create|delete|switch|show|check)\b/i;

/** Multi-clause reasoning or multi-sentence instructions should go to the full planner with thread history. */
function isConversationalOrCompound(text: string): boolean {
  const safe = computerSyntax(text);
  return /\b(?:because|since|while|although|instead of|rather than|make sure|so that)\b/i.test(safe) || /[.!]\s+[A-Za-z]/.test(safe);
}

/** "Remind me in 20 minutes to check the build": one thing at one plain time, about the workspace in front. */
function remindReflex(text: string, context: PlanContext, looking?: Looking | null): LocalReflex | null {
  const found = parseRemindMe(text, new Date(context.now ?? Date.now()));
  if (!found) return null;
  return {
    kind: "steps",
    tag: "remind",
    label: found.text,
    rawSteps: [{ kind: "reminder", action: "create", prompt: found.text, schedule: found.due.toISOString(), ...(looking?.workspaceId ? { workspace: looking.workspaceId } : {}) }],
  };
}

/** Reject obvious planner requests before doing any asynchronous context work. */
export function mayTryLocal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const rawBody = requestBody(trimmed);
  if (rawBody.startsWith("/") || planAnswer(trimmed) || replacementCli(trimmed) || PRESENCE.test(rawBody)) return true;
  if (discussionOnly(trimmed)) return false;

  const { body, polite } = stripPolitePrefix(rawBody);
  const clean = body.replace(/[?!.。？]+$/u, "").trim();
  if (!clean) return false;

  // Inventory & diagnostics/storage/problems questions allow `?`
  const lower = clean.toLowerCase();
  if (WINDOWS.test(body) || inventoryKind(lower) || COPIES_OR_CHATS_Q.test(lower) || diagnosticsReflex(lower)) return true;

  // Non-polite `?` questions never hit local reflexes
  if (!polite && /[?？]/.test(body) && /[?？]/.test(computerSyntax(body))) return false;

  // Natural remember / note (guarded against interrogatives and compound imperatives)
  if (/^(?:remember(?:\s+that)?[:,\s]+|note(?:\s+that[:,\s]+|:\s*))/i.test(clean)) {
    const rest = clean.replace(/^(?:remember(?:\s+that)?[:,\s]+|note(?:\s+that[:,\s]+|:\s*))/i, "").trim();
    return Boolean(rest) && !REMEMBER_INTERROGATIVE.test(rest) && !REMEMBER_COMPOUND_IMPERATIVE.test(rest);
  }

  if (/^remind\s+me\b/i.test(clean)) return parseRemindMe(clean, new Date()) !== null;
  if (isConversationalOrCompound(clean)) return false;

  // Scoped computer use (may include `and press enter` for `type`)
  if (directComputerAction(clean)) return true;
  // The workspaces' names are checked when it runs.
  if (plainDesktopAction(clean, { workspaces: [] } as unknown as PlanContext)) return true;

  if (/\b(?:and|then|also)\b/i.test(clean)) return false;
  if (/^(?:start|launch)\b.+\bto\s+\S+/i.test(clean)) return false;

  if (MULTILINGUAL_UNDO.test(clean) || MULTILINGUAL_SHOW_PREFIX.test(clean) || CJK_SHOW.test(clean)) return true;
  if (workbenchReflex(lower, { view: "code", workspaceId: "_" }) || settingsToggleReflex(lower)) return true;
  if (
    /^read\b/i.test(clean) &&
    /^read(?:\s+all(?:\s+of)?)?\s+(?!the\s+(?:first|second|third|fourth|fifth|next|last|other|same|page|article|link|file|doc|result)\b)(?!(?:this|that|it|one|file|folder|doc|docs|readme|page|url|http)\b)/i.test(
      clean,
    )
  ) {
    return true;
  }

  return /^(?:what(?:'s|’s)?|who(?:'s|’s| is)|how many|list|name|open|show|switch|go to|undo|restore|put|mark|clear|pause|resume|unpause|enable|disable|turn on|turn off|change|set|start|launch|add|create|move|run|trigger|stop|split|zoom|unzoom|toggle|reload|refresh|next|prev|previous|close|hide|check|any)\b/i.test(
    clean,
  );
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
    if (cmd === "remind" && arg) return remindReflex(`remind me ${arg.replace(/^me\s+/i, "")}`, context, looking);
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
      const waitingClis = context.running.filter((r) => Boolean(r.waiting));
      const inFront = looking?.ptyId ? context.running.find((r) => r.id === looking.ptyId) : undefined;
      const cli =
        (inFront?.waiting ? inFront : undefined) ??
        (waitingClis.length === 1 ? waitingClis[0] : undefined) ??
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

  const rawBody = requestBody(trimmed);
  const { body, polite } = stripPolitePrefix(rawBody);
  if (WINDOWS.test(body)) return { kind: "steps", tag: "windows", label: "Open windows", rawSteps: [{ kind: "inspect", action: "windows" }] };
  if (PRESENCE.test(rawBody)) return { kind: "answer", text: "I’m here." };
  const stripped = body.replace(/[?!.。？]+$/u, "").trim();
  const lower = stripped.toLowerCase();
  const answer = inventory(lower, context);
  if (answer) return { kind: "answer", text: answer };

  if (discussionOnly(trimmed)) return null;

  // Check waiting-plan confirmation BEFORE stripping `"Ok."`/`"Okay."`/`"Viby, okay."` to `""`.
  if (hasWaitingPlan && !/[?？]/.test(trimmed)) {
    const waitingAns = planAnswer(trimmed);
    if (waitingAns === "go") return { kind: "plan-go" };
    if (waitingAns === "cancel") return { kind: "plan-cancel" };
  }

  const diag = diagnosticsReflex(lower);
  if (diag) return diag;

  if (!stripped) return null;
  if (!polite && /[?？]/.test(body) && /[?？]/.test(computerSyntax(body))) return null;

  // Remember reflex (tightened against interrogatives, compound imperatives, and bare "note ...")
  const rememberMatch = /^(?:remember(?:\s+that)?[:,\s]+|note(?:\s+that[:,\s]+|:\s*))(.+)$/i.exec(stripped);
  if (rememberMatch) {
    const note = rememberMatch[1].trim();
    if (
      note.length >= 3 &&
      note.length <= 500 &&
      !REMEMBER_INTERROGATIVE.test(note) &&
      !REMEMBER_COMPOUND_IMPERATIVE.test(note)
    ) {
      return {
        kind: "steps",
        tag: "remember",
        label: note,
        rawSteps: [{ kind: "memory", action: "append", prompt: note }],
      };
    }
    return null;
  }

  if (/^remind\s+me\b/i.test(stripped)) return remindReflex(stripped, context, looking);
  if (isConversationalOrCompound(stripped)) return null;

  // Single-intent undo & mark-reviewed reflexes (including multilingual undo)
  if (MULTILINGUAL_UNDO.test(stripped)) {
    return { kind: "steps", tag: "undo", label: "Undo", rawSteps: [{ kind: "workbench", prompt: "undo" }] };
  }
  if (/^(?:mark all(?: runs)? reviewed|clear review inbox|mark everything reviewed)$/.test(lower)) {
    return { kind: "steps", tag: "reviewed", label: "Mark all runs reviewed", rawSteps: [{ kind: "workbench", prompt: "mark-reviewed" }] };
  }

  const plain = plainDesktopAction(stripped, context);
  if (plain) return plain;

  const direct = directAction(stripped, context, looking);
  if (direct) return direct;

  // Deterministic non-compound workbench, settings toggle, routine, read/stop, and theme reflexes
  if (!/\b(?:and|then|also)\b/i.test(stripped) && !TEMPORAL_OR_CONDITIONAL.test(stripped)) {
    const wb = workbenchReflex(lower, looking);
    if (wb) return wb;

    const settingToggle = settingsToggleReflex(lower);
    if (settingToggle) return settingToggle;

    const pauseRoutine = /^(?:pause|disable|turn off)\s+(?:the\s+)?routine\s+(.+)$/i.exec(stripped);
    if (pauseRoutine) {
      const rt = exactItem(pauseRoutine[1], context.routines ?? [], (r) => [r.id, r.name]) ?? findMatch(pauseRoutine[1], context.routines ?? [], (r) => [r.id, r.name]);
      if (rt) {
        return { kind: "steps", tag: "routine-pause", label: rt.name, rawSteps: [{ kind: "routine", action: "disable", target: rt.id }] };
      }
    }
    const enableRoutine = /^(?:enable|resume|unpause|turn on)\s+(?:the\s+)?routine\s+(.+)$/i.exec(stripped);
    if (enableRoutine) {
      const rt = exactItem(enableRoutine[1], context.routines ?? [], (r) => [r.id, r.name]) ?? findMatch(enableRoutine[1], context.routines ?? [], (r) => [r.id, r.name]);
      if (rt) {
        return { kind: "steps", tag: "routine", label: rt.name, rawSteps: [{ kind: "routine", action: "enable", target: rt.id }] };
      }
    }
    const runRoutine = /^(?:run|trigger|start)\s+(?:the\s+)?routine\s+(.+)$/i.exec(stripped);
    if (runRoutine) {
      const rt = exactItem(runRoutine[1], context.routines ?? [], (r) => [r.id, r.name]) ?? findMatch(runRoutine[1], context.routines ?? [], (r) => [r.id, r.name]);
      if (rt) {
        return { kind: "steps", tag: "routine", label: rt.name, rawSteps: [{ kind: "routine", action: "run", target: rt.id }] };
      }
    }

    const readCli = /^read(?:\s+(all)(?:\s+of)?)?\s+(?:the\s+)?(.+?)(?:(?:'s|’s)\s+(?:last\s+)?(?:reply|answer|output))?$/i.exec(stripped);
    if (readCli && !/\b(?:file|folder|doc|docs|readme|page|url|http)\b/i.test(readCli[2])) {
      const cli = findMatch(readCli[2], context.running, runningNamesForReflex);
      if (cli) {
        return {
          kind: "steps",
          tag: "read",
          label: `${cli.engine} · ${cli.workspace}`,
          rawSteps: [{ kind: "read", target: cli.id, ...(readCli[1] ? { prompt: "all" } : {}) }],
        };
      }
    }

    const stopCli = /^stop\s+(?:the\s+)?(.+)$/i.exec(stripped);
    if (stopCli && !/^(?:thinking|all|talking|listening|download)$/i.test(stopCli[1].trim())) {
      const cli = findMatch(stopCli[1], context.running, runningNamesForReflex);
      if (cli) {
        return {
          kind: "steps",
          tag: "stop",
          label: `${cli.engine} · ${cli.workspace}`,
          rawSteps: [{ kind: "stop", target: cli.id }],
        };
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

  // Crisp navigation reflexes (including multilingual open/show verbs)
  const showMatch = MULTILINGUAL_SHOW_PREFIX.exec(stripped);
  if (showMatch && !/\b(?:in|with|for|on|if|but|instead)\b/i.test(showMatch[1])) {
    const nav = buildShowStep(showMatch[1], context, looking);
    if (nav) return { kind: "steps", tag: "show", label: nav.label, rawSteps: [nav.step] };
  }
  const cjkShow = CJK_SHOW.exec(stripped);
  if (cjkShow) {
    const target = (cjkShow[1] || cjkShow[2] || "").trim();
    if (target) {
      const nav = buildShowStep(target, context, looking);
      if (nav) return { kind: "steps", tag: "show", label: nav.label, rawSteps: [nav.step] };
    }
  }

  return null;
}
