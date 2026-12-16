import { beforeEach, describe, expect, it } from "vitest";
import type { LiveSession } from "../../src/shared/api.js";
import {
  attentionMarks,
  clearPlace,
  FIRST_SCREEN_MS,
  forgetGone,
  markPlace,
  marksIn,
  resetAttention,
  settleReviewed,
  trackLive,
  workspaceAttention,
  type AttentionMark,
  type Looking,
} from "../../src/ui/attention.js";
import { noteRoute, routeForMark } from "../../src/ui/state.js";
import { markWho, whatToTell } from "../../src/ui/watch.js";

const session = (ptyId: string, workspaceId: string, patch: Partial<LiveSession> = {}): LiveSession => ({
  ptyId,
  runId: null,
  kind: "shell",
  title: workspaceId,
  cwd: "/tmp",
  pid: 1,
  startedAt: "2026-09-26T00:00:00.000Z",
  origin: null,
  agentId: null,
  chatId: null,
  taskId: null,
  workspaceId,
  ...patch,
});

const claude = { program: "Claude Code", programEngineId: "claude" };
const look = (ptys: string[] = [], workspaceId: string | null = null, chatId: string | null = null, taskId: string | null = null): Looking => ({ ptys: new Set(ptys), chatId, workspaceId, taskId });
let now = 0;
const track = (live: LiveSession[], looking: Looking | null) => {
  now += 1000;
  return trackLive(live, looking, now);
};
const marks = (place: Parameters<typeof clearPlace>[0]) => names(marksIn(attentionMarks(), place));
const names = (marks: Array<{ ptyId: string; attention: string }>) => marks.map((mark) => `${mark.ptyId}:${mark.attention}`);

beforeEach(() => {
  resetAttention();
  now = 0;
});

describe("attention", () => {
  it("leaves a muted workspace out of grouped alerts, including an exit and a routine question", () => {
    const muted = new Set(["swarm"]);
    const busy = [session("lead", "swarm", claude), session("worker", "swarm", claude), session("other", "notes", claude)];
    trackLive(busy.map((item) => ({ ...item, working: true })), null, 1000, muted);
    const question = session("routine", "swarm", { kind: "run", origin: "routine", needsInput: true });
    const fresh = trackLive([busy[0], question], null, 2000, muted);
    // The muted waiters don't take precedence over another workspace's completion.
    expect(whatToTell(fresh)).toEqual({ kind: "done", group: [expect.objectContaining({ ptyId: "other" })] });
    expect([...attentionMarks().keys()]).toEqual(["other"]);
    expect(trackLive([busy[0], question], null, 3000)).toEqual([]);
    expect([...attentionMarks().keys()]).toEqual(["other"]);
  });

  it("clears waiting and finished marks on mute and only announces new activity on unmute", () => {
    const busy = session("a", "ws", { ...claude, working: true });
    const idle = { ...busy, working: false };
    track([busy, { ...busy, ptyId: "b" }], null);
    track([idle], null);
    expect(marks("code")).toEqual(["a:waiting", "b:done"]);
    expect(trackLive([idle], null, now, new Set(["ws"]))).toEqual([]);
    expect(workspaceAttention().size).toBe(0);
    expect(track([idle], null)).toEqual([]);
    track([busy], null);
    expect(names(track([idle], null))).toEqual(["a:waiting"]);
  });

  it("marks each terminal that went quiet out of sight, and looking at one leaves the others", () => {
    const busy = [session("a", "ws", { ...claude, working: true }), session("b", "ws", { ...claude, working: true })];
    track(busy, look(["a"], "ws"));
    // Both go quiet; the focused one is being watched.
    const quiet = [session("a", "ws", claude), session("b", "ws", claude)];
    expect(names(track(quiet, look(["a"], "ws")))).toEqual(["b:waiting"]);
    // Looking at "a" again, in the same workspace, doesn't clear "b".
    expect(track(quiet, look(["a"], "ws"))).toEqual([]);
    let marks = track(quiet, look(["a"], "ws"));
    expect(marks).toEqual([]);
    // Focusing "b" clears it.
    track(quiet, look(["b"], "ws"));
    marks = track([session("a", "ws", { ...claude, working: true }), session("b", "ws", claude)], look(["b"], "ws"));
    expect(marks).toEqual([]);
  });

  it("still marks the focused pane when VibeForge is in the background", () => {
    track([session("a", "ws", { ...claude, working: true })], look(["a"], "ws"));
    expect(names(track([session("a", "ws", claude)], null))).toEqual(["a:waiting"]);
    // Already waiting: no second knock.
    expect(track([session("a", "ws", claude)], null)).toEqual([]);
  });

  it("counts a CLI sitting on its first screen as waiting, once", () => {
    const first = [session("t", "ws", { kind: "run", origin: "task", taskId: "fix", title: "Fix lamp" })];
    expect(track(first, null)).toEqual([]);
    now += FIRST_SCREEN_MS;
    expect(names(track(first, null))).toEqual(["t:waiting"]);
    expect(track(first, null)).toEqual([]);
    // A CLI that got to work at once never had a question to ask.
    track([session("u", "ws", { ...claude, working: true })], null);
    now += FIRST_SCREEN_MS;
    expect(track([session("u", "ws", { ...claude, working: true })], null)).toEqual([]);
  });

  it("marks a finished CLI done, and a waiting one that ends only quietly", () => {
    track([session("a", "ws", { ...claude, working: true }), session("b", "ws", { ...claude, working: true })], null);
    expect(names(track([session("a", "ws", claude), session("b", "ws", { ...claude, working: true })], null))).toEqual(["a:waiting"]);
    expect(names(track([], null))).toEqual(["b:done"]);
    // Opening the workspace clears what ended there.
    expect(track([], look([], "ws"))).toEqual([]);
  });

  it("clears a finished task's mark from Code once its run is reviewed in Runs", () => {
    // A task (or a `vibeforge task` hand-off) runs against a workspace without Code ever showing it.
    const task = (working: boolean) => session("p-task", "ws", { kind: "run", origin: "task", taskId: "fix", runId: "r-task", working });
    track([task(true)], look([], "other"));
    const [mark] = track([], look([], "other"));
    expect(names([mark])).toEqual(["p-task:done"]);
    // A task's mark is the Tasks button's, where a click on it goes, not Code's.
    expect(markPlace(mark)).toBe("tasks");
    expect(workspaceAttention().has("ws")).toBe(false);
    // Runs lists it for review; while it's there, the mark stays.
    settleReviewed(["r-task", "r-other"]);
    expect(marks("tasks")).toEqual(["p-task:done"]);
    // Marked reviewed: the dot goes out.
    settleReviewed(["r-other"]);
    expect(marks("tasks")).toEqual([]);
  });

  it("doesn't mark a run done that was already reviewed before its terminal went away", () => {
    const task = session("p-task", "ws", { kind: "run", origin: "task", taskId: "fix", runId: "r-task", working: true });
    track([task], null);
    settleReviewed(["r-task"]);
    settleReviewed([]);
    expect(track([], null)).toEqual([]);
    expect(marks("tasks")).toEqual([]);
  });

  it("leaves a Code session's mark that never needed review to the workspace rule", () => {
    const pane = (working: boolean) => session("p-code", "ws", { kind: "run", origin: "code", runId: "r-code", ...claude, working });
    track([pane(true)], null);
    track([], null);
    // A Code run that changed nothing never reaches Runs' list, so an empty list doesn't clear it.
    settleReviewed([]);
    expect(workspaceAttention().get("ws")).toBe("done");
    track([], look([], "ws"));
    expect(workspaceAttention().has("ws")).toBe(false);
  });

  it("clears a finished task's mark when the task is open in Tasks", () => {
    const task = (working: boolean) => session("p-task", "ws", { kind: "run", origin: "task", taskId: "fix", runId: "r-task", working });
    track([task(true)], null);
    track([], null);
    expect(marks("tasks")).toEqual(["p-task:done"]);
    // Code on its workspace doesn't clear it: the task isn't there.
    track([], look([], "ws"));
    expect(marks("tasks")).toEqual(["p-task:done"]);
    // Opening the task does.
    track([], look([], null, null, "fix"));
    expect(marks("tasks")).toEqual([]);
  });

  it("drops a finished terminal's mark once its workspace, chat or task is deleted", () => {
    const ended = [
      session("p-code", "ws-gone", { ...claude, working: true }),
      session("p-chat", "ws", { kind: "run", origin: "chat", chatId: "c-gone", working: true }),
      session("p-task", "ws", { kind: "run", origin: "task", taskId: "t-gone", working: true }),
      session("p-kept", "ws", { ...claude, working: true }),
    ];
    const still = session("p-live", "ws-gone", { ...claude, working: true });
    track([...ended, still], null);
    track([session("p-live", "ws-gone", claude)], null);
    expect(attentionMarks().size).toBe(5);
    // A list not loaded yet says nothing is gone.
    forgetGone({ live: new Set(["p-live"]) });
    expect(attentionMarks().size).toBe(5);
    forgetGone({ live: new Set(["p-live"]), workspaces: new Set(["ws"]), chats: new Set(), tasks: new Set() });
    // The live one keeps its mark (its place may just not be listed yet); the rest go but the one in a kept workspace.
    expect([...attentionMarks().keys()].sort()).toEqual(["p-kept", "p-live"]);
  });

  it("clears every mark one rail button shows, and only those", () => {
    track([session("a", "ws", { ...claude, working: true }), session("c", "ws", { kind: "run", origin: "chat", chatId: "c1", working: true })], null);
    track([], null);
    expect(marks("code")).toEqual(["a:done"]);
    expect(marks("chat")).toEqual(["c:done"]);
    clearPlace("code");
    expect(marks("code")).toEqual([]);
    expect(marks("chat")).toEqual(["c:done"]);
  });

  it("puts each mark where a click on it goes", () => {
    const base = { origin: null, chatId: null, agentId: null, taskId: null, workspaceId: null } as const;
    expect(markPlace({ ...base, origin: "agent-chat", chatId: "c", agentId: "a" })).toBe("agents");
    expect(markPlace({ ...base, origin: "chat", chatId: "c" })).toBe("chat");
    expect(markPlace({ ...base, origin: "task", taskId: "t", workspaceId: "ws" })).toBe("tasks");
    expect(markPlace({ ...base, origin: "code", workspaceId: "ws" })).toBe("code");
    expect(markPlace({ ...base, workspaceId: "ws" })).toBe("code");
    expect(markPlace(base)).toBeNull();
  });

  it("tells each note once: waiting before finished, and never a task's finish the core already told", () => {
    const mark = (ptyId: string, attention: "waiting" | "done", origin: AttentionMark["origin"]): AttentionMark => ({
      ptyId, attention, origin, label: ptyId, workspaceId: "ws", chatId: null, agentId: null, taskId: origin === "task" ? "t" : null, routineId: null, runId: null, since: 0,
    });
    expect(whatToTell([])).toBeNull();
    expect(whatToTell([mark("t", "done", "task")])).toBeNull();
    expect(whatToTell([mark("a", "done", "code"), mark("t", "done", "task")])).toEqual({ kind: "done", group: [mark("a", "done", "code")] });
    expect(whatToTell([mark("a", "done", "code"), mark("t", "waiting", "task")])).toEqual({ kind: "waiting", group: [mark("t", "waiting", "task")] });
  });

  it("names who without saying the workspace twice", () => {
    const mark: AttentionMark = { ptyId: "p", attention: "waiting", origin: "code", label: "Claude Code · pixel-weather", workspaceId: "w", chatId: null, agentId: null, taskId: null, routineId: null, runId: null, since: 0 };
    const workspaces = [{ id: "w", name: "pixel-weather" }] as never;
    expect(markWho(mark, { workspaces })).toBe("Claude Code");
    // Without the workspace's name to hand, the title stays whole; an agent's name always wins.
    expect(markWho(mark, {})).toBe("Claude Code · pixel-weather");
    expect(markWho({ ...mark, agentId: "a" }, { agents: [{ id: "a", name: "Tidier" }] as never, workspaces })).toBe("Tidier");
  });

  it("opens a note said inside the window where the desktop one's click would go", () => {
    expect(noteRoute({ route: { view: "code", workspaceId: "w" }, runId: "r" })).toEqual({ view: "code", workspaceId: "w" });
    expect(noteRoute({ route: { view: "nowhere" }, runId: "r" })).toEqual({ view: "runs", runId: "r" });
    expect(noteRoute({ taskId: "t", runId: "r" })).toEqual({ view: "tasks", taskId: "t" });
    expect(noteRoute({ routineId: "o", runId: "r" })).toEqual({ view: "routines", routineId: "o" });
    expect(noteRoute({ chatId: "c", agentId: "a" })).toEqual({ view: "agents", agentId: "a", tab: "chats", chatId: "c" });
    expect(noteRoute({ chatId: "c" })).toEqual({ view: "chat", chatId: "c" });
    expect(noteRoute({ workspaceId: "w" })).toEqual({ view: "code", workspaceId: "w" });
    expect(noteRoute({})).toBeNull();
  });

  it("marks an agent's chat and clears it when the chat is in view", () => {
    const chat = (working: boolean) => session("p-chat", "ws", { kind: "run", origin: "agent-chat", agentId: "atlas", chatId: "c1", title: "Atlas", working });
    track([chat(true)], null);
    const [mark] = track([chat(false)], look([], "ws"));
    expect(mark).toMatchObject({ chatId: "c1", agentId: "atlas", label: "Atlas", attention: "waiting" });
    expect(routeForMark(mark, true)).toEqual({ view: "agents", agentId: "atlas", tab: "chats", chatId: "c1" });
    track([chat(false)], look([], null, "c1"));
    track([chat(true)], null);
    expect(track([chat(false)], null)).toHaveLength(1);
    // Quiet while you're looking at it: nothing.
    track([chat(false)], look([], null, "c1"));
    track([chat(true)], look([], null, "c1"));
    expect(track([chat(false)], look([], null, "c1"))).toEqual([]);
  });

  it("marks a routine waiting only when stopped on a question, not on normal turn completion", () => {
    const routine = (patch: Partial<LiveSession> = {}) =>
      session("r-1", "", { kind: "run", origin: "routine", routineId: "daily", runId: "run-1", title: "Daily", ...patch });
    // Normal work -> quiet does not prematurely flag waiting or emit done on exit.
    expect(track([routine({ working: true })], null)).toEqual([]);
    expect(track([routine({ working: false })], null)).toEqual([]);
    expect(track([], null)).toEqual([]);

    // Stopped on a question raises a single waiting mark, cleared once answered or ended.
    expect(track([routine({ working: false })], null)).toEqual([]);
    expect(names(track([routine({ working: false, needsInput: true })], null))).toEqual(["r-1:waiting"]);
    expect(track([routine({ working: false, needsInput: false })], null)).toEqual([]);
  });

  it("marks a routine sitting still on a first screen it doesn't know, once", () => {
    const first = [session("r-2", "", { kind: "run", origin: "routine", routineId: "nightly", runId: "run-2", title: "Nightly" })];
    expect(track(first, null)).toEqual([]);
    now += FIRST_SCREEN_MS;
    expect(names(track(first, null))).toEqual(["r-2:waiting"]);
    expect(track(first, null)).toEqual([]);
  });

  it("opens each waiter where it waits", () => {
    const base = { ptyId: "p", attention: "waiting" as const, label: "x", agentId: null, chatId: null, taskId: null, routineId: null, runId: "r1", since: 0 };
    const task = { ...base, origin: "task" as const, taskId: "fix", workspaceId: "ws" };
    expect(routeForMark(task, true)).toEqual({ view: "tasks", taskId: "fix", ptyId: "p" });
    expect(routeForMark(task, false)).toEqual({ view: "tasks", taskId: "fix" });
    expect(routeForMark({ ...task, attention: "done" }, true)).toEqual({ view: "tasks", taskId: "fix" });
    expect(routeForMark({ ...base, origin: null, workspaceId: "ws" }, true)).toEqual({ view: "code", workspaceId: "ws", ptyId: "p" });
    expect(routeForMark({ ...base, origin: "code", workspaceId: "ws" }, false)).toEqual({ view: "code", workspaceId: "ws", ptyId: undefined });
    expect(routeForMark({ ...base, origin: "routine", routineId: "daily", workspaceId: null }, true)).toEqual({ view: "runs", runId: "r1" });
  });
});

describe("routes handed back by the main process", () => {
  it("follows only a route this page could have made", async () => {
    const { isRoute } = await import("../../src/ui/state.js");
    expect(isRoute({ view: "tasks", taskId: "fix" })).toBe(true);
    expect(isRoute({ view: "code", workspaceId: "ws", ptyId: undefined })).toBe(true);
    expect(isRoute({ view: "nowhere" })).toBe(false);
    expect(isRoute({ view: "runs", runId: { evil: true } })).toBe(false);
    expect(isRoute(null)).toBe(false);
  });
});

