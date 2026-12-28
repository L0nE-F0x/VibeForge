import { inferEngineKindForModel, launchKind } from "./launch-options.js";
import type { OrchestratorStep, PlanContext } from "./orchestrator.js";
import { canonicalizeName, squashName } from "./orchestrator-fuzzy.js";

/** Keep the original payload (including case, punctuation and paths) out of name normalization. */
export function requestBody(text: string): string {
  return text.trim().replace(/^(?:(?:hey|ok|okay|alright|all right|please|viby|vibey|vibe|maestro)[,:.\s]+)+/i, "").trim();
}

/** A question about doing something is different from a polite imperative ("can you open…?"). */
export function discussionOnly(text: string): boolean {
  const body = requestBody(text);
  const discussion = /^(?:(?:let['’]?s|can we|could we|can you|could you|i want to|i['’]?d like to)\s+)?(?:just\s+)?(?:brainstorm|discuss|talk (?:about|through)|think (?:about|through|out loud)|explain|imagine|suppose|walk me through)\b/i;
  const question = /^(?:what (?:if|would|happens)|how (?:would|could|should|can i|do i|do we)|should (?:i|we)|why (?:did|would|should|are|is)|is it possible)\b/i;
  const wait = /\b(?:just (?:thinking|talking|discussing|brainstorming|asking)|(?:don['’]?t|do not) (?:do (?:it|anything|that)|act|execute|make (?:any )?changes)|no (?:changes|actions?|execution) (?:yet|please)|discussion only)\b/i;
  // Multilingual negation/discussion guards across all 7 UI languages (de, es, fr, pt, ja, zh).
  const multilingualLatin =
    /\b(?:mach nichts|tu nichts|nicht ausführen|nicht ausfuehren|nichts ändern|nichts aendern|nur besprechen|lass uns besprechen|was wäre wenn|no hagas nada|no ejecutes|sin cambios|solo hablar|hablemos de|qué pasaría si|que pasaria si|ne fais rien|n['’]exécute pas|n['’]execute pas|pas de changements?|juste discuter|discutons de|não faça nada|nao faca nada|não execute|nao execute|sem mudanças|sem mudancas|só conversar|so conversar|vamos discutir)\b/i;
  const multilingualCjk = /(?:何もしないで|実行しないで|変更しないで|相談だけ|話したい|不要执行|别执行|什么都别做|不要修改|不要改|只讨论|先讨论)/;
  return (
    discussion.test(body) ||
    question.test(body) ||
    wait.test(body) ||
    multilingualLatin.test(body) ||
    multilingualCjk.test(body) ||
    /^(?:hold (?:on|off)|wait(?: a (?:minute|moment|second))?(?=[,.! ]*$)|don['’]?t|do not)\b(?!.*[,;] (?:use|start|launch) )/i.test(body)
  );
}

/** Ordinary questions may need a live read. Do not execute a suggested change as part of the answer. */
export function informationOnly(text: string): boolean {
  const body = requestBody(text);
  if (!/^(?:what(?:['’]s| (?:is|are|does|did|was|were))|how (?:does|did|is|many)|which|where (?:is|are)|who (?:is|did))\b/i.test(body)) {
    return false;
  }
  return !/(?:,|;|\band\b|\bthen\b)\s*(?:please\s+)?(?:start|launch|open|run|tell|ask|fix|stop|create|make|switch|show|focus|click|type|press)\b/i.test(body);
}

export function exactItem<T>(query: string, items: readonly T[], names: (item: T) => string[]): T | undefined {
  const clean = query.trim().replace(/^@/, "").toLowerCase();
  const matches = items.filter(item => names(item).some(name => name.toLowerCase() === clean));
  return matches.length === 1 ? matches[0] : undefined;
}

type Worker = { engineId: string; agentId?: string; label: string };

function workerForModelName(name: string, context: PlanContext): Worker | undefined {
  const codexModels = context.engines.flatMap((e) => e.models?.map((m) => m.id) ?? []);
  const agyModels = context.engines.flatMap((e) => e.agyModels ?? []);
  const kind = inferEngineKindForModel(name, { codexModels, agyModels });
  if (!kind) return undefined;
  const engine = context.engines.find((e) => (e.bin !== undefined ? launchKind({ id: e.id, bin: e.bin }) === kind : e.id === kind));
  return engine ? { engineId: engine.id, label: engine.label } : { engineId: kind, label: name };
}

/** Exact ids and labels, plus known spoken CLI spellings and unambiguous vendor model names. */
export function namedWorker(query: string, context: PlanContext): Worker | undefined {
  const agentOnly = /^agent\s+/i.test(query);
  const cliOnly = /^cli\s+/i.test(query);
  const name = query.replace(/^(?:agent|cli)\s+/i, "");
  const agent = exactItem(name, context.agents ?? [], a => [a.id, a.name]);
  if (!agentOnly) {
    const exact = exactItem(name, context.engines, e => [e.id, e.label]);
    if (exact) return { engineId: exact.id, label: exact.label };
    if (agent && !cliOnly) return { engineId: agent.engine, agentId: agent.id, label: agent.name };
    const key = canonicalizeName(name);
    const matches = context.engines.filter(e => [e.id, e.label].some(n => canonicalizeName(n) === key));
    const engine = matches.length === 1 ? matches[0] : null;
    if (engine) return { engineId: engine.id, label: engine.label };
    // An absent CLI must not turn into another CLI via a default or a similarly named agent.
    if (["codex", "claude", "grok", "agy"].includes(key)) return { engineId: key, label: name };
    const byModel = workerForModelName(name, context);
    if (byModel) return byModel;
  }
  if (agent && !cliOnly) return { engineId: agent.engine, agentId: agent.id, label: agent.name };
  return undefined;
}

/** Look for a selection in a worker position, never in quoted instructions, paths or screen text. */
export function requestedWorker(text: string, context: PlanContext): Worker | undefined {
  const body = requestBody(text).replace(/[.!?]+$/, "");
  const corrected = /(?:^|[,.!?]\s+|\s+)(?:actually|no|i meant|i mean)[, ]+((?:use|start|ask|tell|launch) .+)$/i.exec(body);
  const command = (corrected?.[1] ?? body)
    .replace(/^(?:don['’]?t|do not) use [^,]+,\s*/i, "")
    .replace(/^(?:(?:actually|no|instead|sorry|i mean|i meant|i said)[,\s]+)+/i, "")
    .replace(/^(?:(?:can|could|would) you|i (?:want|need) you to)\s+(?:please\s+)?/i, "");
  const lead = /^(?:start|open|launch|use|ask|tell|have|get|run|i want|i need|send (?:this|it) to)\s+(.+)$/i.exec(command);
  const trailing = /\s+(?:using|with|via)\s+([\w@ -]+)$/i.exec(command);
  const correction = command !== body || /\s+instead$/i.test(body);
  const name = lead?.[1] ?? trailing?.[1] ?? (correction || /^@|^[^,]+,/.test(command) ? command : "");
  if (!name || /\b(?:as (?:my |the )?(?:default|planner)|and (?:then )?(?:start|use|open|ask|tell|have|launch))\b/i.test(name)) return;
  const candidate = name.split(/[,.:]|\s+(?:in|on|here|to|for|at|with|instead|not|and|then|please)\b/i, 1)[0];
  if (!candidate || /^(?:and|or|then|plus)\b/i.test(name.slice(candidate.length).trim())) return;
  if (/^["'“`]/.test(candidate)) return;
  return namedWorker(candidate, context);
}

/**
 * The workers named after the first in the same request: "start Codex on Ultra to write tests, and
 * Antigravity on swarm mode to build the page". Only a name that follows "and", "then" or a comma and
 * is given something to do counts, and never one in quoted instructions.
 */
export function alsoNamedWorkers(text: string, context: PlanContext): Worker[] {
  const body = requestBody(text).replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, " ");
  const found: Worker[] = [];
  for (const part of body.split(/[,;.]\s+|\s+(?:and|then|plus|also)\s+/i).slice(1)) {
    const words = part.replace(/^(?:(?:and|then|plus|also|please|start|open|launch|use|ask|tell|have|get|run)\s+)+/i, "");
    const match = /^(@?[\w.-]+(?:\s+[\w.-]+){0,3}?)\s+(on|in|as|to|with|for|at|here|too)\b\s*(.*)$/i.exec(words);
    const name = match?.[1];
    if (!name) continue;
    const worker = namedWorker(name, context);
    // "Antigravity" is how people say Antigravity CLI. Every CLI it could be counts: this only
    // decides whether a plan may use it, and the planner has already said which one.
    const said = name.replace(/^@/, "").toLowerCase();
    const resolved = worker
      ? [worker]
      : context.engines
          .filter((engine) => engine.label.toLowerCase().startsWith(`${said} `))
          .map((engine) => ({ engineId: engine.id, label: engine.label }));
    found.push(...resolved);
    if (worker && !worker.agentId && match && /^(?:for|on|as)$/i.test(match[2])) {
      const roleCand = match[3].split(/[,;.]|\s+(?:in|on|to|with|and|then)\b/i, 1)[0]?.trim() ?? "";
      const roleAgent = roleCand ? exactItem(roleCand, context.agents ?? [], (a) => [a.id, a.name]) : undefined;
      if (roleAgent) found.push({ engineId: worker.engineId, agentId: roleAgent.id, label: roleAgent.name });
    }
  }
  return found;
}

/** The kinds of step a worker carries out (conflictsWithWorker looks at who each of them goes to). */
const WORKER_STEPS = new Set<string>(["start", "tell", "chat", "task"]);

/**
 * Whether a plan hands work to a worker the person didn't name. One they named beside the first is
 * fine as long as the first has its part too: a plan may add the second, never swap it in.
 */
export function strayWorker(steps: readonly OrchestratorStep[], worker: Worker, text: string, context: PlanContext): boolean {
  const unassigned = (step: OrchestratorStep) => step.kind === "start" && !step.engineId && !step.agentId;
  const strays = steps.filter((step) => !unassigned(step) && conflictsWithWorker(step, worker, context));
  if (!strays.length) return false;
  if (!steps.some((step) => WORKER_STEPS.has(step.kind) && !conflictsWithWorker(step, worker, context))) return true;
  const others = alsoNamedWorkers(text, context);
  return strays.some((step) => !others.some((other) => !conflictsWithWorker(step, other, context)));
}

/** A conflicting saved agent, existing session or chat cannot be silently retargeted. */
export function conflictsWithWorker(step: OrchestratorStep, worker: Worker, context: PlanContext): boolean {
  const matches = (engine: string | undefined, agent?: string | null) =>
    engine === worker.engineId && (worker.agentId ? worker.agentId === agent : !agent);
  if (step.kind === "start") return !matches(step.engineId, step.agentId);
  if (step.kind === "tell") {
    const run = context.running.find(r => r.id === step.target);
    if (!run) return true;
    return !matches(run.engineId ?? namedWorker(run.engine, context)?.engineId, run.agentId);
  }
  if (step.kind === "chat" && step.action === "create") return !matches(step.engineId, step.agentId);
  if (step.kind === "chat" && step.action === "send") {
    const chat = context.chats?.find(c => c.id === step.target);
    const agent = context.agents?.find(a => a.id === step.agentId);
    return !matches(chat?.engine ?? agent?.engine, chat?.agentId ?? agent?.id);
  }
  if (step.kind === "task" && ["create-run", "run", "continue"].includes(step.action || "run")) {
    const id = step.agentId || context.tasks?.find(t => t.id === step.target)?.agentId;
    return !matches(context.agents?.find(a => a.id === id)?.engine, id);
  }
  if (step.kind === "settings" && ["defaultengine", "vibyplanner", "viby", "vibyengine"].includes(squashName(step.target))) return true;
  return false;
}
