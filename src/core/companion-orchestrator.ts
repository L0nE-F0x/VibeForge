import { copySetupChange, type CopySetupChange } from "../shared/copy-setup.js";
import type { VibyObjective } from "../shared/orchestrator-objective.js";
import { getsOn } from "../shared/waits.js";
import { watchLine, type WatchWords } from "../shared/watch-words.js";
import type { WatchView } from "../shared/watch.js";
import { isCodingSession, phoneDoing, type PhoneDoing } from "./companion.js";
import {
  orchestratorVoiceWords,
  parseOptions,
  PLANNED_PREFIX,
  plannerChoices,
  stepIssue,
  withModels,
  withPlannedWorkspaces,
  type MaestroNote,
  type OrchestratorActivity,
  type OrchestratorStep,
  type OrchestratorThreadSummary,
  type OrchestratorTurn,
  type OrchestratorView,
  type PlanContext,
  type PlanSettingsContext,
  type StepIssue,
  type WatchStatus,
} from "./orchestrator.js";
import type { LiveSession, OrchestratorMode } from "./types.js";

export type { VibyObjective };

// The Orchestrator as the phone page sees it: the desktop's own conversation and plans
// (src/core/service/orchestrator.ts), with what the window works out for itself already done.
// The phone only shows and asks; planning and carrying plans out stay on the computer.

/** Turns the phone is sent: the end of the conversation, and any question still open before it. The computer keeps the rest. */
export const PHONE_TURNS = 40;
/** Of an answer a read step fetched, the phone is sent this much; the computer's card has all of it. */
export const PHONE_REPLY = 4000;

export interface PhoneStep extends OrchestratorStep {
  /** What stands in its way, while its plan waits for Go (the desktop card's check). */
  issue: StepIssue | null;
  /** start, once done: whether the terminal it opened is still open, and its run, for Open. */
  live: boolean;
  runId: string | null;
  /** A workspace copy-setup step: what it changes, for the card to show before Go. */
  copySetup?: CopySetupChange;
  /** A step about a message: that message, or the question it answers. */
  question?: string;
  /** Concise summary for talk (auto-reply/stop-auto-reply/draft/dismiss) or start launch options. */
  summary?: string;
}

/** A note about a CLI. A question can be answered from the phone; drafts and automatic replies stay on the computer. */
export type PhoneNote = Omit<MaestroNote, "crew"> & {
  /** The question still waits for a reply. */
  open?: boolean;
  /** What the person has to decide, in Viby's words. */
  passed?: string;
  /** The CLI that asked isn't open: the reply waits until it is continued. */
  away?: boolean;
};

export type PhoneTurn = Omit<OrchestratorTurn, "steps" | "note"> & { steps?: PhoneStep[]; note?: PhoneNote };

/** A coding CLI running on the computer, as the Orchestrator's Running list shows it. */
export interface PhoneRunning {
  ptyId: string;
  runId: string | null;
  /** The CLI: "Claude Code". */
  name: string;
  /** The workspace it is in: "shop · add-cart". */
  workspace: string;
  /** How a plan's tell or stop step names it: "Claude Code · shop · add-cart". */
  label: string;
  state: "working" | "waiting";
  doing?: PhoneDoing;
  /** The Orchestrator started it. */
  orchestrated: boolean;
  /** "end" closes a run's own terminal; "interrupt" stops a CLI typed into a shell and leaves the shell (as the phone's Stop does). */
  stop: "end" | "interrupt";
  /** Unambiguous short handle (populated when desktop runningStatuses provides it). */
  handle?: string;
  /** Saved agent id if this session runs a saved agent. */
  agentId?: string | null;
  /** Per-session Viby auto-reply status (independent of Watch). */
  autoReply?: boolean;
  /** Whether an active Viby Watch currently includes this session. */
  watched?: boolean;
}

/** The watch that is on. The phone can stop it; starting and changing one is for the computer. */
export interface PhoneWatch {
  id: string;
  /** When it is over (ms). */
  until: number;
  /** How many CLIs it looks after: not the ones that have closed. */
  clis: number;
  /** What waits for the person, oldest first, each as a sentence in the phone's language. */
  needs: string[];
}

export function phoneWatch({ id, until, watched, needs }: WatchView, words: WatchWords): PhoneWatch {
  return { id, until, clis: watched.filter((cli) => !cli.closed).length, needs: needs.map((need) => watchLine(need, words, need.at)) };
}

export interface PhoneOrchestrator {
  engineId: string;
  engineReady: boolean;
  mode: OrchestratorMode;
  thinking: boolean;
  activity?: OrchestratorActivity | null;
  /** Turns before the ones sent. */
  earlier: number;
  turns: PhoneTurn[];
  /** The CLIs that can plan, for "Planned by". */
  planners: Array<{ id: string; label: string; available: boolean }>;
  /** Every CLI, for a step's CLI and for naming who answered. */
  engines: Array<{ id: string; label: string; available: boolean }>;
  workspaces: Array<{ id: string; name: string }>;
  running: PhoneRunning[];
  /** Copies waiting for review, for a plan's apply and discard steps to name. */
  copies?: Array<{ id: string; name: string; branch: string }>;
  /** The computer can turn the phone's speech into words (whisper.cpp and a model, from Settings → Voice). */
  hear: boolean;
  /** A call with Viby can be made from the phone: it hears, and Piper can speak Viby's answers. */
  call?: boolean;
  /** This computer supports the live remote screen overlay (wayvnc on Wayland). */
  screen?: boolean;
  activeThreadId?: string;
  threads?: OrchestratorThreadSummary[];
  hasMemory?: boolean;
  /** Reminders whose time has come and that nobody has answered yet, for the buttons under Viby's word about them. */
  ringing?: string[];
  /** Number of distilled RambleVibes prompts waiting in Viby's inbox. */
  rambleCount?: number;
  /** Viby on watch, which the server adds in the phone's language. */
  watch?: PhoneWatch;
  /** Active or recent multi-step orchestration objective ledger. */
  objective?: VibyObjective;
  /** Watch planner readiness and eligible alternatives. */
  watchStatus?: WatchStatus;
}

export interface PhoneOrchestratorInput {
  view: OrchestratorView;
  engines: Array<{ id: string; label: string; bin: string; args?: string[]; available: boolean }>;
  workspaces: Array<{ id: string; name: string; path: string }>;
  live: readonly LiveSession[];
  hear: boolean;
  call?: boolean;
  screen?: boolean;
  agents?: Array<{ id: string; name: string; engine: string; places?: string[]; skills?: string[] }>;
  skills?: Array<{ id: string; name: string; description?: string }>;
  tasks?: Array<{ id: string; title: string; status: string; agentId?: string | null; workspaceId?: string | null }>;
  routines?: Array<{ id: string; name: string; schedule: string; enabled: boolean; agentId?: string }>;
  chats?: Array<{ id: string; title: string; engine: string; agentId?: string | null; live: boolean }>;
  runs?: PlanContext["runs"];
  settings?: PlanSettingsContext;
}

/** A live CLI's name, the way the desktop's Running list and plan card say it. */
function cliName(session: LiveSession): string {
  return session.program || session.title.split(" · ")[0] || session.title;
}

function phoneNote({ crew, ...note }: MaestroNote): PhoneNote {
  if (!crew?.pending) return note;
  return { ...note, open: true, ...(crew.passed ? { passed: crew.passed } : {}), ...(crew.away ? { away: true } : {}) };
}

function stepQuestion(step: OrchestratorStep, messages: OrchestratorView["messages"]): string | undefined {
  if (step.kind !== "talk") return undefined;
  const action = (step.action || "").trim().toLowerCase();
  if (action === "go-on") return step.prompt || undefined;
  if (action === "auto-reply" || action === "stop-auto-reply" || action === "stop") return undefined;
  return messages?.find((item) => item.id === step.target)?.text;
}

function stepSummary(step: OrchestratorStep, checked: PlanContext, messages: OrchestratorView["messages"]): string | undefined {
  if (step.kind === "start") {
    const autoReply = Boolean(step.autoReply) || parseOptions(step.options).bool("autoReply") === true;
    const hasAgyOrch = Boolean(step.agyOrchestrator?.enabled);
    if (!autoReply && !step.swarm && !step.cliMode && !hasAgyOrch) return undefined;
    const parts = [
      step.model || "",
      step.effort || "",
      step.cliMode || "",
      hasAgyOrch ? "orchestrator" : "",
      step.swarm ? "swarm" : "",
      autoReply ? "auto-reply" : "",
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : undefined;
  }
  const labelFor = (id: string): string => {
    if (!id) return "";
    if (id.toLowerCase() === "all") return "all sessions";
    const run = checked.running.find((item) => item.id === id);
    if (run) {
      const base = run.workspace && run.workspace !== run.engine ? `${run.engine} · ${run.workspace}` : run.engine;
      return id.startsWith(PLANNED_PREFIX) ? `${base} (new)` : base;
    }
    const ws = checked.workspaces.find((item) => item.id === id);
    if (ws) return ws.name;
    return id;
  };
  if (step.kind === "watch" && !step.asked && step.agents?.length) {
    const resolved = step.agents.map(labelFor).filter(Boolean);
    return resolved.length ? resolved.join(", ") : undefined;
  }
  if (step.kind !== "talk") return undefined;
  const action = (step.action || "").trim().toLowerCase();
  if (action === "auto-reply" || action === "stop-auto-reply") {
    const ids = step.agents?.length ? step.agents : step.target ? [step.target] : step.workspaceId ? [step.workspaceId] : [];
    const resolved = ids.map(labelFor).filter(Boolean);
    const text = resolved.length ? resolved.join(", ") : step.asked;
    return text || undefined;
  }
  if (action === "draft" || action === "dismiss") {
    const msg = messages?.find((item) => item.id === step.target);
    const from = msg?.from ? labelFor(msg.from) : "";
    const text = from || step.asked;
    return text || undefined;
  }
  return undefined;
}

export function buildPhoneOrchestrator(input: PhoneOrchestratorInput): PhoneOrchestrator {
  const coding = input.live.filter(isCodingSession);
  const names = new Map(input.workspaces.map((item) => [item.id, item.name]));
  const statusByPty = input.view.runningStatuses
    ? new Map(input.view.runningStatuses.map((entry) => [entry.ptyId, entry]))
    : null;
  // What the desktop's plan card checks a step against (usePlanContext in src/ui/views/Orchestrator.tsx).
  const context: PlanContext = {
    workspaces: input.workspaces.map((item) => ({ id: item.id, name: item.name, folder: item.path, git: true })),
    engines: input.engines.map((item) => ({ id: item.id, label: item.label, available: item.available, bin: item.bin, args: item.args, ...withModels(item, input.view.codexModels) })),
    running: coding.map((item) => {
      const status = statusByPty?.get(item.ptyId);
      return {
        id: item.ptyId,
        engineId: item.programEngineId ?? undefined,
        agentId: item.agentId ?? undefined,
        engine: cliName(item),
        workspace: (item.workspaceId && names.get(item.workspaceId)) || item.title,
        folder: item.cwd,
        working: Boolean(item.working),
        orchestrated: Boolean(item.orchestrated),
        ...(status
          ? {
              handle: status.handle,
              linked: status.linked,
              autoReply: status.autoReply,
              ...(status.autoReplyPlanner !== undefined ? { autoReplyPlanner: status.autoReplyPlanner } : {}),
              watched: status.watched,
              openQuestions: status.openQuestions,
            }
          : {}),
      };
    }),
    ...(input.view.messages ? { messages: input.view.messages } : {}),
    ...(input.view.watch
      ? {
          watch: {
            goal: input.view.watch.goal,
            until: input.view.watch.until,
            allowed: input.view.watch.allowed,
            over: input.view.watch.watched.flatMap((cli) => (!cli.closed && cli.ptyId ? [cli.ptyId] : [])),
            needs: input.view.watch.needs.length,
          },
        }
      : {}),
    ...(input.view.objective ? { objective: input.view.objective } : {}),
    copies: (input.view.copies ?? []).map((item) => ({ id: item.id, name: item.name, branch: item.branch, workspace: names.get(item.workspaceId) ?? item.workspaceId })),
    reminders: (input.view.reminders ?? []).filter((item) => !item.doneAt).map(({ id, text, due, leads }) => ({ id, text, due, leads })),
    ...(input.agents ? { agents: input.agents } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.tasks
      ? {
          tasks: input.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            ...(t.agentId ? { agentId: t.agentId } : {}),
            ...(t.workspaceId ? { workspaceId: t.workspaceId } : {}),
          })),
        }
      : {}),
    ...(input.routines ? { routines: input.routines } : {}),
    ...(input.chats ? { chats: input.chats } : {}),
    ...(input.runs ? { runs: input.runs } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
  };
  const end = input.view.turns.length - PHONE_TURNS;
  const sent = input.view.turns.filter((turn, at) => at >= end || turn.note?.crew?.pending);
  const turns = sent.map((turn): PhoneTurn => {
    if (turn.note) return { ...turn, note: phoneNote(turn.note) } as PhoneTurn;
    if (!turn.steps) return turn as PhoneTurn;
    // A plan's own new workspaces and planned starts count as there for its later steps, as on the desktop's card.
    const checked = withPlannedWorkspaces(context, turn.steps);
    return {
      ...turn,
      steps: turn.steps.map((step) => {
        const opened = step.ptyId ? coding.find((item) => item.ptyId === step.ptyId) : undefined;
        const reply = step.reply && step.reply.length > PHONE_REPLY ? { reply: `${step.reply.slice(0, PHONE_REPLY).trimEnd()}…` } : {};
        const copySetup = copySetupChange(step);
        const question = stepQuestion(step, input.view.messages);
        const summary = stepSummary(step, checked, input.view.messages);
        return {
          ...step,
          ...reply,
          issue: turn.plan === "waiting" ? stepIssue(step, checked) : null,
          live: Boolean(opened),
          runId: opened?.runId ?? step.runId ?? null,
          ...(copySetup ? { copySetup } : {}),
          ...(question ? { question } : {}),
          ...(summary ? { summary } : {}),
        };
      }),
    };
  });
  const ringing = (input.view.reminders ?? []).filter((item) => item.alert && !item.doneAt).map((item) => item.id);
  // The Orchestrator's own first, then oldest first (TeamPanel on the desktop).
  const running = [...coding]
    .sort((a, b) => Number(Boolean(b.orchestrated)) - Number(Boolean(a.orchestrated)) || a.startedAt.localeCompare(b.startedAt))
    .map((item): PhoneRunning => {
      const where = item.workspaceId ? names.get(item.workspaceId) : undefined;
      const status = statusByPty?.get(item.ptyId);
      return {
        ptyId: item.ptyId,
        runId: item.runId,
        name: cliName(item),
        workspace: where || item.title,
        label: where ? `${cliName(item)} · ${where}` : item.title,
        state: getsOn(item) ? "working" : "waiting",
        doing: phoneDoing(item),
        orchestrated: Boolean(item.orchestrated),
        stop: item.kind === "run" ? "end" : "interrupt",
        ...(status?.handle ? { handle: status.handle } : {}),
        ...(item.agentId ? { agentId: item.agentId } : {}),
        ...(status ? { autoReply: status.autoReply, watched: status.watched } : {}),
      };
    });
  return {
    engineId: input.view.engineId,
    engineReady: input.view.engineReady,
    mode: input.view.mode,
    thinking: input.view.thinking,
    ...(input.view.activity ? { activity: input.view.activity } : {}),
    earlier: Math.max(0, input.view.turns.length - turns.length),
    turns,
    planners: plannerChoices(input.engines, input.view.engineId).map((item) => ({ id: item.id, label: item.label, available: item.available })),
    engines: input.engines.map((item) => ({ id: item.id, label: item.label, available: item.available })),
    workspaces: input.workspaces.map((item) => ({ id: item.id, name: item.name })),
    running,
    copies: (input.view.copies ?? []).map((item) => ({ id: item.id, name: item.name, branch: item.branch })),
    hear: input.hear,
    ...(input.call ? { call: true } : {}),
    ...(input.screen ? { screen: true } : {}),
    ...(input.view.activeThreadId ? { activeThreadId: input.view.activeThreadId } : {}),
    ...(input.view.threads?.length ? { threads: input.view.threads } : {}),
    ...(input.view.hasMemory ? { hasMemory: true } : {}),
    ...(ringing.length ? { ringing } : {}),
    ...(typeof input.view.rambleCount === "number" && input.view.rambleCount > 0 ? { rambleCount: input.view.rambleCount } : {}),
    ...(input.view.objective ? { objective: input.view.objective } : {}),
    ...(input.view.watchStatus ? { watchStatus: input.view.watchStatus } : {}),
  };
}

/**
 * Names whisper is nudged toward when the phone dictates to the Orchestrator: the same list the
 * desktop's box gives it (src/ui/voice.tsx, then the Orchestrator's own words).
 */
export function orchestratorDictationWords(input: {
  agents: string[];
  routines: string[];
  engines: string[];
  workspaces: string[];
  skills?: string[];
  copies?: string[];
  tasks?: string[];
}): string[] {
  return orchestratorVoiceWords(input.workspaces, {
    agents: input.agents,
    engines: input.engines,
    skills: input.skills,
    routines: input.routines,
    copies: input.copies,
    tasks: input.tasks,
  });
}
