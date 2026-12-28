import { createContext, useMemo } from "react";
import type { LiveSession, OrchestratorStep, StepIssue, Workspace } from "../../../shared/api.js";
import { plannedId, withModels, type PlanContext } from "../../../shared/orchestrator.js";
import { isAnswerStep, normalizeReminderAction, normalizeTalkAction, normalizeWatchAction, tellsWhenFree } from "../../../shared/orchestrator-actions.js";
import { describeScheduleIssue, parseLeads, spanInWords } from "../../../shared/reminders.js";
import { fireTime } from "../../../shared/text.js";
import { useAgents, useChats, useEngines, useLive, useOrchestrator, useRoutines, useSkills, useTasks, useWorkspaces } from "../../api.js";
import { allowedBy } from "../../../shared/watch.js";
import type { Key, Translator } from "../../i18n/index.js";

/** Put the bar away when a chip inside it jumps to a pane in Code. */
export const LeaveBar = createContext<(() => void) | null>(null);

/** A coding CLI: a run VibeForge started, or one typed into a shell. */
export function isCodingCli(session: LiveSession): boolean {
  return session.kind === "run" || Boolean(session.programEngineId);
}

/** What a step is checked against, from what the window already knows. */
export function usePlanContext(): { context: PlanContext; ready: boolean } {
  const workspaces = useWorkspaces().data?.workspaces;
  const engines = useEngines().data;
  const live = useLive().data;
  const view = useOrchestrator().data;
  const copies = view?.copies;
  const messages = view?.messages;
  const codexModels = view?.codexModels;
  const reminders = view?.reminders;
  const watch = view?.watch;
  const runningStatuses = view?.runningStatuses;
  const agents = useAgents().data;
  const skills = useSkills().data;
  const tasks = useTasks().data;
  const routines = useRoutines().data;
  const chats = useChats(undefined).data;
  const ready = workspaces !== undefined && engines !== undefined && live !== undefined;
  const context = useMemo(() => {
    const names = new Map((workspaces ?? []).map((item) => [item.id, item.name]));
    const statusByPty = new Map((runningStatuses ?? []).map((item) => [item.ptyId, item]));
    return {
      workspaces: (workspaces ?? []).map((item) => ({ id: item.id, name: item.name, folder: item.path, git: true })),
      engines: (engines ?? []).map((item) => ({ id: item.id, label: item.label, available: item.available, bin: item.bin, args: item.args, ...withModels(item, codexModels) })),
      running: (live ?? [])
        .filter(isCodingCli)
        .map((item) => {
          const status = statusByPty.get(item.ptyId);
          return {
            id: item.ptyId,
            runId: item.runId,
            ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
            ...(status ? { handle: status.handle, autoReply: status.autoReply, autoReplyPlanner: status.autoReplyPlanner, linked: status.linked, watched: status.watched, openQuestions: status.openQuestions } : {}),
            engine: item.program || item.title,
            workspace: (item.workspaceId && names.get(item.workspaceId)) || item.title,
            folder: item.cwd,
            working: Boolean(item.working),
            orchestrated: Boolean(item.orchestrated),
          };
        }),
      ...(messages ? { messages } : {}),
      ...(watch ? { watch: { id: watch.id, goal: watch.goal, until: watch.until, allowed: watch.allowed, over: watch.watched.flatMap((cli) => cli.ptyId ?? []), needs: watch.needs.length } } : {}),
      copies: (copies ?? []).map((item) => ({
        id: item.id,
        name: item.name,
        branch: item.branch,
        workspace: (item.workspaceId && names.get(item.workspaceId)) || item.workspaceId,
      })),
      reminders: (reminders ?? []).filter((item) => !item.doneAt).map(({ id, text, due, leads }) => ({ id, text, due, leads })),
      ...(agents
        ? {
            agents: agents.map((a) => ({
              id: a.id,
              name: a.name,
              engine: a.engine,
              places: a.places,
              skills: a.skills,
              ...(a.model ? { model: a.model } : {}),
              ...(a.effort ? { effort: a.effort } : {}),
              ...(a.cliMode ? { cliMode: a.cliMode } : {}),
            })),
          }
        : {}),
      ...(skills ? { skills: skills.map((s) => ({ id: s.id, name: s.name, description: s.description })) } : {}),
      ...(tasks
        ? {
            tasks: tasks.map((item) => ({
              id: item.id,
              title: item.title,
              status: item.status,
              ...(item.agentId ? { agentId: item.agentId } : {}),
              ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
            })),
          }
        : {}),
      ...(routines ? { routines: routines.map((r) => ({ id: r.id, name: r.name, schedule: r.description, enabled: r.enabled, agentId: r.agentId })) } : {}),
      ...(chats ? { chats: chats.map((c) => ({ id: c.id, title: c.title, engine: c.engine, agentId: c.agentId, live: c.live })) } : {}),
    };
  }, [workspaces, engines, live, messages, copies, codexModels, reminders, watch, runningStatuses, agents, skills, tasks, routines, chats]);
  return { context, ready };
}

const ISSUE_KEY: Record<StepIssue, Key> = {
  workspace: "orch.issue.workspace",
  engine: "orch.issue.engine",
  engineMissing: "orch.issue.engineMissing",
  target: "orch.issue.target",
  prompt: "orch.issue.prompt",
  effort: "orch.issue.effort",
  options: "orch.issue.prompt",
  folder: "orch.issue.folder",
  copy: "orch.issue.copy",
  schedule: "orch.issue.schedule",
  name: "orch.issue.name",
  reminder: "orch.issue.reminder",
  message: "orch.issue.message",
};

export function issueKey(step: OrchestratorStep, issue: StepIssue, now = Date.now()): Key {
  if (step.kind === "routine" && issue === "target") return "orch.issue.routine";
  if (step.kind === "routine" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "task" && issue === "target") return "orch.issue.task";
  if (step.kind === "task" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "agent" && issue === "target") return "orch.issue.agent";
  if (step.kind === "skill" && issue === "target") return "orch.issue.skill";
  if (step.kind === "skill" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "chat" && issue === "target") return "orch.issue.chat";
  if (step.kind === "run" && issue === "target") return "orch.issue.run";
  if (step.kind === "run" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "show" && issue === "workspace") return "orch.issue.show";
  // A setting Viby won't change says why (the step's `asked`), not "say what it should do".
  if (step.kind === "settings" && issue === "prompt") return "orch.issue.setting";
  if ((step.kind === "reminder" || step.kind === "watch") && issue === "schedule") {
    return describeScheduleIssue(step.schedule, now, step.kind) === "unreadable" ? "orch.issue.timeUnreadable" : "orch.issue.reminderTime";
  }
  return ISSUE_KEY[issue];
}

/** When a reminder step alerts: "Sat 15:59, also 2 hours, 1 hour before". Empty when the step names no time. */
export function reminderTimes(step: OrchestratorStep, language: string, also: (times: string) => string): string {
  const when = fireTime(step.schedule, language) || step.schedule || "";
  const leads = (parseLeads(step.options) ?? []).filter((lead) => lead > 0);
  return [when, leads.length ? also(leads.map((lead) => spanInWords(lead * 60_000, language)).join(", ")) : ""].filter(Boolean).join(" · ");
}

/** Which CLIs a watch step is about, until when, and what it lets Viby do: read before Go. */
export function watchStepText(step: OrchestratorStep, t: Translator): string {
  if (normalizeWatchAction(step.action, false) === "stop") return "";
  const allowed = allowedBy(step.options);
  const may = allowed && `${t("watch.ui.may")}: ${allowed.map((extra) => t(`watch.ui.may.${extra}` as const)).join(", ") || t("watch.ui.nothing")}`;
  const when = fireTime(step.schedule, t.language) || step.schedule;
  return [when && t("watch.ui.until", { time: when }), may, step.asked].filter(Boolean).join(" · ");
}

/** A tell step's "once its turn is over", or nothing: it goes in at the CLI's next step. */
export function tellWhen(step: OrchestratorStep, t: Translator): string {
  return tellsWhenFree(step) ? t("orch.whenFree") : "";
}

/** Whether a talk step puts words of its own into a message: they are shown, and can be changed, before Go. */
export function hasMessageWords(step: OrchestratorStep): boolean {
  return isAnswerStep(step) || (step.kind === "talk" && normalizeTalkAction(step.action) === "edit");
}

/** What a non-start step will do. */
export function otherStepKey(step: OrchestratorStep): Key {
  const act = (step.action || "").trim().toLowerCase();
  if (step.kind === "lookup") return "orch.lookup";
  if (step.kind === "web") return act === "fetch" ? "orch.webFetch" : "orch.webSearch";
  if (step.kind === "inspect") return "orch.inspect";
  if (step.kind === "shell") return "orch.shell";
  if (step.kind === "command") return "orch.command";
  if (step.kind === "adopt") return "orch.adopt";
  if (step.kind === "verify") return "orch.verify";
  if (step.kind === "computer") return "orch.computer";
  if (step.kind === "memory") return act === "clear" ? "orch.memoryClear" : act === "set" ? "orch.memorySet" : "orch.memoryAppend";
  if (step.kind === "reminder") {
    const what = normalizeReminderAction(step.action, Boolean(step.target));
    return what === "edit" ? "orch.reminderEdit" : what === "snooze" ? "orch.reminderSnooze" : what === "done" ? "orch.reminderDone" : what === "delete" ? "orch.reminderDelete" : "orch.reminderNew";
  }
  if (step.kind === "key") return "orch.key";
  if (step.kind === "workbench") return "orch.workbench";
  if (step.kind === "settings") return "orch.settings";
  if (step.kind === "workspace") {
    if (act === "rename") return "orch.workspaceRename";
    if (act === "remove") return "orch.workspaceRemove";
    if (act === "move") return "orch.workspaceMove";
    if (act === "copy-setup") return "orch.workspaceCopySetup";
    if (act === "mute") return "orch.workspaceMute";
    if (act === "unmute") return "orch.workspaceUnmute";
    if (act === "open-branch") return "orch.workspaceBranch";
    if (act.startsWith("category-")) return "orch.workspaceCategory";
    return "orch.makeWorkspace";
  }
  if (step.kind === "agent") {
    if (act === "create") return "orch.agentNew";
    if (act === "delete") return "orch.agentDelete";
    if (act === "drop-proposal") return "orch.agentDropProposal";
    if (act.startsWith("memory-")) return "orch.agentMemory";
    return "orch.agentEdit";
  }
  if (step.kind === "skill") {
    if (act === "create") return "orch.skillNew";
    if (act === "delete") return "orch.skillDelete";
    return "orch.skillEdit";
  }
  if (step.kind === "chat") {
    if (act === "create") return "orch.chatNew";
    if (act === "send") return "orch.chatSend";
    if (act === "delete") return "orch.chatDelete";
    return "orch.chat";
  }
  if (step.kind === "run") return act === "tidy" ? "orch.runTidy" : act === "restore" ? "orch.runRestore" : "orch.run";
  if (step.kind === "talk") {
    const what = normalizeTalkAction(step.action, step.prompt, step.options);
    if (what === "auto-reply") return "orch.crew.auto";
    if (what === "stop-auto-reply") return "orch.crew.pause";
    if (what === "draft") return "orch.crew.draft";
    if (what === "dismiss") return "orch.crew.dismiss";
    return what === "answer" ? "orch.answer" : what === "edit" ? "orch.messageEdit" : what === "withdraw" ? "orch.messageBack" : what === "go-on" ? "orch.messageGo" : "orch.talk";
  }
  if (step.kind === "watch") {
    const what = normalizeWatchAction(step.action, false);
    return what === "stop" ? "orch.watchStop" : what === "change" ? "watch.ui.changeTitle" : "watch.ui.keep";
  }
  if (step.kind === "task") {
    if (act === "edit") return "orch.taskEdit";
    if (act === "delete") return "orch.taskDelete";
    if (act === "status") return "orch.taskStatus";
    if (act === "stop") return "orch.taskStop";
    if (act === "continue") return "orch.taskContinue";
    if (act === "handoff") return "orch.taskHandoff";
    if (act === "apply") return "orch.applyStep";
    if (act === "discard") return "orch.discard";
    if (act === "say") return "orch.tell";
    return act === "create" || act === "create-run" || (!act && Boolean(step.name)) ? "orch.taskNew" : "orch.taskRun";
  }
  if (act === "create") return "orch.routineNew";
  if (act === "edit") return "orch.routineEdit";
  if (act === "delete") return "orch.routineDelete";
  if (act === "apply") return "orch.applyStep";
  if (act === "discard") return "orch.discard";
  const promptAct = step.prompt.trim().toLowerCase();
  return act === "enable" || promptAct === "enable" ? "orch.routineOn" : act === "disable" || promptAct === "disable" ? "orch.routineOff" : "orch.routineRun";
}

export function sessionLabel(session: LiveSession | undefined, workspaces: Workspace[]): string {
  if (!session) return "";
  const name = session.program || session.title.split(" · ")[0] || session.title;
  const where = workspaces.find((item) => item.id === session.workspaceId)?.name;
  return where ? `${name} · ${where}` : session.title;
}

export function shortBranch(branch: string): string {
  return branch.replace(/^vibeforge\//, "");
}

export { plannedId };
