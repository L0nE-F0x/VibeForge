import { useEffect, useMemo, useRef, useState } from "react";
import { forgetGone, settleReviewed, trackLive, usePtyAttention, usePtysInView, useTaskInView, useWorkspaceInView, type AttentionMark } from "./attention.js";
import { call, on, useAgents, useChats, useInbox, useLive, useSettings, useTasks, useWindowFocused, useWorkspaces } from "./api.js";
import { useT, type Translator } from "./i18n/index.js";
import { cue, setSoundSettings } from "./sounds.js";
import { routeForMark, useNav, useToast } from "./state.js";

/** How often a CLI sitting on its first screen is looked at again. */
const RECHECK_MS = 2_000;
/** Names listed in one notification before "and N more". */
const NAMED = 3;

interface Names {
  agents: ReturnType<typeof useAgents>["data"];
  chats: ReturnType<typeof useChats>["data"];
  workspaces: NonNullable<ReturnType<typeof useWorkspaces>["data"]>["workspaces"] | undefined;
  tasks: ReturnType<typeof useTasks>["data"];
}

/**
 * Who wants you: the agent's name when there is one, else the CLI's. A run's own title names its
 * workspace too ("Claude Code · pixel-weather"); that part is left to markWhere, so it isn't said twice.
 */
export function markWho(mark: AttentionMark, names: Partial<Names>): string {
  const agent = names.agents?.find((item) => item.id === mark.agentId)?.name;
  if (agent) return agent;
  const where = markWhere(mark, names);
  const tail = ` · ${where}`;
  return where && mark.label.endsWith(tail) && mark.label.length > tail.length ? mark.label.slice(0, -tail.length) : mark.label;
}

/** Where it waits: the chat, the task, or the workspace. */
export function markWhere(mark: AttentionMark, names: Partial<Omit<Names, "agents">>): string {
  if (mark.chatId) return names.chats?.find((chat) => chat.id === mark.chatId)?.title ?? "";
  if (mark.taskId) return names.tasks?.find((task) => task.id === mark.taskId)?.title ?? "";
  return names.workspaces?.find((workspace) => workspace.id === mark.workspaceId)?.name ?? "";
}

/** What a list of marks calls one: the CLI that wants you, with what it left running, or the messages to it that wait for you. */
export function markName(t: Translator, mark: AttentionMark, names: Partial<Names>): string {
  const label = markWho(mark, names);
  if (mark.messages) return t.count("notify.messageFor", mark.messages.length, { label });
  return mark.background ? `${label} · ${t.count("doing.background", mark.background)}` : label;
}

/** The same as a sentence: "Claude Code is waiting for you", "A message for Claude Code waits for you". */
export function markNews(t: Translator, mark: AttentionMark, names: Partial<Names>): string {
  const label = markWho(mark, names);
  if (mark.messages) return t.count("notify.message", mark.messages.length, { label });
  // It may be a server, and nothing to wait for: only what is so.
  if (mark.background) return `${t("notify.turnOver", { label })} · ${t.count("doing.background", mark.background)}`;
  return t(mark.attention === "waiting" ? "notify.waiting" : "notify.done", { label });
}

/**
 * Of what was just marked, what to tell in one note: everyone who started waiting, or else
 * everyone who finished. A task's finished run is left out: the core tells that one itself, with
 * how it ended and what it changed, so it isn't said twice.
 */
export function whatToTell(fresh: readonly AttentionMark[]): { kind: "waiting" | "done"; group: AttentionMark[] } | null {
  const urgent = fresh.filter((mark) => mark.attention === "waiting");
  if (urgent.length) return { kind: "waiting", group: urgent };
  const done = fresh.filter((mark) => mark.attention === "done" && mark.origin !== "task");
  return done.length ? { kind: "done", group: done } : null;
}

function listNames(t: Translator, labels: string[]): string {
  const named = labels.slice(0, NAMED).join(", ");
  return labels.length > NAMED ? t("notify.andMore", { names: named, count: labels.length - NAMED }) : named;
}

/**
 * Watches the live sessions and finished runs for the whole window: marks CLIs that went quiet
 * out of sight, tells the tray who is waiting, sends one desktop notification when VibeForge is
 * in the background, and plays the sounds. Mounted once, in the shell.
 */
export function SessionWatch() {
  const t = useT();
  const { route, go } = useNav();
  const { push, dismiss } = useToast();
  const live = useLive().data;
  const inbox = useInbox().data;
  const settings = useSettings().data;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const agents = useAgents().data;
  const chats = useChats(undefined).data;
  const workspaces = useWorkspaces().data?.workspaces;
  const muted = useMemo(() => workspaces && new Set(workspaces.filter((workspace) => workspace.muted).map((workspace) => workspace.id)), [workspaces]);
  const tasks = useTasks().data;
  const focused = useWindowFocused();
  const workspaceInView = useWorkspaceInView();
  const taskInView = useTaskInView();
  // The "is waiting" toast on screen: a newer one takes its place instead of piling up.
  const toast = useRef<number | null>(null);
  const ptysInView = usePtysInView();
  const ptyKey = [...ptysInView].sort().join(" ");
  const names = useRef<Names>({ agents, chats, workspaces, tasks });
  names.current = { agents, chats, workspaces, tasks };
  const liveRef = useRef(live);
  liveRef.current = live;
  const routinesSeen = useRef<Set<string> | null>(null);
  const marks = usePtyAttention();
  const [tick, setTick] = useState(0);

  // A CLI on its first screen changes nothing anyone hears about, so look again now and then.
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), RECHECK_MS);
    return () => clearInterval(timer);
  }, []);

  // The tray gets its amber corner from the count, and a row per waiter.
  const waiting = useMemo(() => [...marks.values()].filter((mark) => mark.attention === "waiting").sort((a, b) => a.since - b.since), [marks]);
  useEffect(() => {
    const present = new Set((liveRef.current ?? []).map((session) => session.ptyId));
    const waiters = waiting.slice(0, 8).map((mark) => {
      const name = markName(t, mark, names.current);
      const where = markWhere(mark, names.current);
      return { label: where ? `${name} · ${where}` : name, route: routeForMark(mark, present.has(mark.ptyId)) };
    });
    void call("app.attention", { count: waiting.length, waiters }).catch(() => undefined);
  }, [waiting, agents, chats, workspaces, tasks, t]);

  // A mark whose workspace, chat or task was deleted has nowhere left to be cleared.
  useEffect(() => {
    if (!live) return;
    forgetGone({
      live: new Set(live.map((session) => session.ptyId)),
      workspaces: workspaces && new Set(workspaces.map((workspace) => workspace.id)),
      chats: chats && new Set(chats.map((chat) => chat.id)),
      tasks: tasks && new Set(tasks.map((task) => task.id)),
    });
  }, [live, workspaces, chats, tasks]);

  // A run reviewed in Runs is no longer news anywhere else.
  const inboxKey = inbox?.map((run) => run.id).join(" ");
  useEffect(() => {
    if (inboxKey !== undefined) settleReviewed(inboxKey ? inboxKey.split(" ") : []);
  }, [inboxKey]);

  useEffect(() => setSoundSettings(settings?.sounds), [settings?.sounds]);

  const chatInView =
    route.view === "agents" && (route.tab ?? "chats") === "chats" ? (route.chatId ?? null) : route.view === "chat" ? (route.chatId ?? null) : null;
  const looking = useMemo(
    () => (focused ? { ptys: new Set(ptyKey ? ptyKey.split(" ") : []), chatId: chatInView, workspaceId: workspaceInView, taskId: route.view === "tasks" ? taskInView : null } : null),
    [focused, ptyKey, chatInView, workspaceInView, taskInView, route.view],
  );

  useEffect(() => {
    if (!live || !muted) return;
    const fresh = trackLive(live, looking, Date.now(), muted);
    if (fresh.some((mark) => mark.attention === "waiting")) cue("attention");
    const tell = whatToTell(fresh);
    if (tell) {
      // One note for everyone who just started waiting (or finished), not one each: on the desktop
      // while VibeForge is in the background, as a toast with Open while you're in it.
      const { kind, group } = tell;
      const first = group[0];
      const present = new Set(live.map((session) => session.ptyId));
      const title = group.length === 1 ? markNews(t, first, names.current) : t(kind === "waiting" ? "notify.waitingMany" : "notify.doneMany", { count: group.length });
      const body = group.length === 1 ? markWhere(first, names.current) : listNames(t, group.map((mark) => markName(t, mark, names.current)));
      const to = routeForMark(first, present.has(first.ptyId));
      if (!document.hasFocus()) void call("app.notify", { title, body, route: to }).catch(() => undefined);
      else if (settingsRef.current?.notify) {
        if (toast.current !== null) dismiss(toast.current);
        toast.current = push("info", title, body || undefined, { label: t("common.open"), notUndo: true, run: () => go(to) });
      }
    }
    // A routine that starts while VibeForge is open; the ones already running at launch don't count.
    const routines = live.filter((session) => session.origin === "routine");
    const previous = routinesSeen.current;
    if (previous && routines.some(({ ptyId, workspaceId }) => !previous.has(ptyId) && !(workspaceId && muted.has(workspaceId)))) cue("routine");
    routinesSeen.current = new Set(routines.map((session) => session.ptyId));
  }, [live, looking, muted, tick, t, push, dismiss, go]);

  useEffect(() => {
    const offFinished = on("run-finished", (run) => {
      // A stop is nearly always your own click; chats are covered by the "your turn" knock.
      if (run.outcome === "stopped" || run.origin === "agent-chat" || run.origin === "chat") return;
      cue(run.outcome === "ok" ? "finished" : "failed");
    });
    const offChat = on("open-chat", ({ chatId, agentId }) =>
      go(agentId ? { view: "agents", agentId, tab: "chats", chatId } : { view: "chat", chatId }),
    );
    const offView = on("open-view", ({ view }) => go({ view }));
    return () => {
      offFinished();
      offChat();
      offView();
    };
  }, [go]);

  return null;
}
