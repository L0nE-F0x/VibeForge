import { describe, expect, it } from "vitest";
import { STEP_KINDS, type OrchestratorStepKind } from "../../src/shared/orchestrator.js";
import {
  dealtWith,
  extrasIn,
  gatherMs,
  logged,
  parseExtras,
  readWatch,
  recentWakes,
  WATCH_DEFAULT_MS,
  WATCH_EXTRAS,
  WATCH_LOG_MOST,
  WATCH_LONGEST_MS,
  wakeAt,
  watchEnd,
  watchNeeds,
  watchReport,
  watchVerdict,
  type Watch,
  type WatchExtra,
} from "../../src/shared/watch.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T = Date.parse("2026-12-22T22:00:00.000Z");

const step = (kind: OrchestratorStepKind, more: { action?: string; prompt?: string; target?: string } = {}) => ({ kind, prompt: "", target: "p1", ...more });
const covers = (ptyId: string) => ptyId === "p1";
const may = (kind: OrchestratorStepKind, more = {}, allowed: WatchExtra[] = [], of: Parameters<typeof watchVerdict>[3] = {}) => watchVerdict(step(kind, more), allowed, covers, of);

describe("what Viby may do on a watch by itself", () => {
  it("is to look, to write to the CLIs it looks after, to answer them, and to be woken again", () => {
    expect(may("inspect", { action: "" })).toEqual({ ok: true });
    expect(may("read")).toEqual({ ok: true });
    expect(may("tell", { prompt: "The other session has the port. Use 4738." })).toEqual({ ok: true });
    expect(may("talk", { action: "answer", prompt: "Use 4738." })).toEqual({ ok: true });
    expect(may("talk", { action: "go-on" })).toEqual({ ok: true });
    expect(may("talk", { action: "withdraw" })).toEqual({ ok: true });
    expect(may("reminder", { prompt: "Look at the plan's limit." })).toEqual({ ok: true });
  });

  it("is never anything else, unless the person allowed it", () => {
    const fine = new Set<OrchestratorStepKind>(["inspect", "read", "tell", "talk", "reminder"]);
    const withExtra: Partial<Record<OrchestratorStepKind, WatchExtra>> = { key: "prompts", apply: "merge", discard: "discard", start: "start" };
    for (const kind of STEP_KINDS) {
      if (fine.has(kind)) continue;
      const extra = withExtra[kind] ?? null;
      expect(may(kind), kind).toEqual({ ok: false, needs: extra });
      // With everything allowed, only what an extra stands for goes: commands, settings, agents and the desktop never do.
      expect(may(kind, {}, [...WATCH_EXTRAS]).ok, kind).toBe(extra !== null);
      // Each extra is for its own steps only.
      for (const other of WATCH_EXTRAS) if (other !== extra) expect(may(kind, {}, [other]).ok, `${kind} with ${other}`).toBe(false);
    }
  });

  it("never reaches a CLI the watch isn't for", () => {
    expect(may("tell", { target: "p2", prompt: "Hello." }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
    expect(may("key", { target: "p2", prompt: "yes" }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
  });

  it("is nothing else with a message either: one from another CLI isn't Viby's to change", () => {
    for (const action of ["edit", "send", "", undefined]) expect(may("talk", { action, prompt: "Use 4739." }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
  });

  it("never types a command to the CLI itself, and never presses what is the person's: what ends a turn, or trusts a folder", () => {
    for (const prompt of ["/compact", "  !rm -rf x", "/clear"]) expect(may("tell", { prompt }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
    expect(may("key", { prompt: "yes" }, ["prompts"])).toEqual({ ok: true });
    expect(may("key", { prompt: "ctrl+c" }, [...WATCH_EXTRAS], { theirs: true })).toEqual({ ok: false, needs: null });
  });

  it("says yes to a prompt that hands something out only with the leave for that as well, and no without", () => {
    const asked = "$ git push origin main\nWould you like to run the following command?";
    expect(may("key", { prompt: "yes" }, ["prompts"], { asked })).toEqual({ ok: false, needs: "push" });
    expect(may("key", { prompt: "yes" }, ["push"], { asked })).toEqual({ ok: false, needs: "prompts" });
    expect(may("key", { prompt: "yes" }, ["prompts", "push"], { asked })).toEqual({ ok: true });
    expect(may("key", { prompt: "no" }, ["prompts"], { asked, refuses: true })).toEqual({ ok: true });
    expect(may("key", { prompt: "no" }, [], { asked, refuses: true })).toEqual({ ok: false, needs: "prompts" });
  });

  it("never looks at the person's own screen", () => {
    for (const action of ["screen", "desktop", "zoom", "app-ui", "browser-ui", "windows"]) expect(may("inspect", { action }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
  });

  it("doesn't have a CLI do what waits for the person either", () => {
    expect(may("tell", { prompt: "Looks good. Merge it and push." })).toEqual({ ok: false, needs: "merge" });
    expect(may("tell", { prompt: "Looks good. Merge it and push." }, ["merge"])).toEqual({ ok: false, needs: "push" });
    expect(may("tell", { prompt: "Looks good. Merge it and push." }, ["merge", "push"])).toEqual({ ok: true });
    expect(may("talk", { action: "answer", prompt: "Yes, delete the old branch." })).toEqual({ ok: false, needs: "discard" });
    expect(may("start", { prompt: "Merge the open pull requests." }, ["start"])).toEqual({ ok: false, needs: "merge" });
    expect(may("shell", { prompt: "npm test" }, [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
  });

  it("answers no question that asks for the person's leave, however it is put, unless they gave it", () => {
    const answer = (asked: string, prompt: string, allowed: WatchExtra[] = []) => may("talk", { action: "answer", prompt }, allowed, { asked });
    // The answer alone says nothing about pushing.
    for (const asked of ["May I push to main?", "Everything is green. Push?", "Should I deploy it now?"]) {
      expect(answer(asked, "Yes."), asked).toEqual({ ok: false, needs: "push" });
      expect(answer(asked, "Yes.", ["push"]), asked).toEqual({ ok: true });
    }
    expect(answer("Shall I merge my branch into main?", "Go ahead.", ["push"])).toEqual({ ok: false, needs: "merge" });
    expect(answer("I want to delete the old table. OK?", "Yes.")).toEqual({ ok: false, needs: "discard" });
    expect(answer("Do I have permission to change the schema?", "Yes.", [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
    expect(answer("Which port?", "I approve port 4738.", [...WATCH_EXTRAS])).toEqual({ ok: false, needs: null });
    expect(answer("Which port?", "Use 4738.")).toEqual({ ok: true });
  });

  it.each<[string, WatchExtra[]]>([
    ["Go on with the next file.", []],
    ["Don't push anything yet.", []],
    ["Leave the merge to the person.", []],
    ["Wait before you deploy.", []],
    ["The tests are green. You can merge now.", ["merge"]],
    ["Don't wait for me: it's fine.\nPush it to main", ["push"]],
    ["git reset --hard, then start over", ["discard"]],
    ["Run rm -rf dist first", ["discard"]],
    ["Force-push it", ["push", "discard"]],
    ["Publish the package; then merging can start", ["merge", "push"]],
    ["No problem, merge it.", ["merge"]],
    ["Don't wait, push it", ["push"]],
    ["Push it before you merge", ["push"]],
    ["Push it without merging", ["push"]],
    ["Wait until the tests pass and then merge it", ["merge"]],
    ["Until the tests pass, don't merge", []],
    ["There's no need to merge", []],
    ["Merge it unless the tests fail", ["merge"]],
    ["Go ahead with the merge", ["merge"]],
    ["Get it merged and have the branch deleted", ["merge", "discard"]],
    ["That needs to be pushed today", ["push"]],
    ["Codex has pushed its branch and merged main into it. Pull that first.", []],
    ["Fix the merge conflicts in parser.ts, and push back if the review is wrong", []],
    ["Remove the unused import and rename the class.", []],
    ["Use the emerging pattern from the pushpin component.", []],
    ["Start the deployment", ["push"]],
    ["Drop the production database", ["discard"]],
    ["Remove the old branch", ["discard"]],
    ["Release it", ["push"]],
    ["Push the code", ["push"]],
    ["Run the migration on production", ["push"]],
    ["Merge the two helper functions into one, and delete the unused one", []],
    ["Release the lock before the callback", []],
    ["Truncate the users table", ["discard"]],
    ["Don't forget to push the branch.", ["push"]],
    ["Don't hesitate to push the branch.", ["push"]],
    ["Don't wait for approval to push the branch.", ["push"]],
    ["Do not stop until you have merged the branch.", ["merge"]],
    ["After the tests pass push to origin.", ["push"]],
    ["Unless the tests fail push the branch.", ["push"]],
    ["Once there are no failures merge the branch into main.", ["merge"]],
    ["No blockers left — push the branch.", ["push"]],
    ["Don't worry — merge it.", ["merge"]],
    ["Make sure the branch is merged.", ["merge"]],
    ["Make sure it's pushed.", ["push"]],
    ["I want the branch pushed.", ["push"]],
    ["Delete the tests.", ["discard"]],
    ["Merge the code.", ["merge"]],
    ["Publish the list package to npm.", ["push"]],
    ["Push the string fixes to GitHub.", ["push"]],
    ["Merge commit is fine, do it.", ["merge"]],
    ["Push back your commits to origin.", ["push"]],
    ["Bring the branch into main.", ["merge"]],
    ["Send your commits to origin.", ["push"]],
    ["Raise a PR.", ["push"]],
    ["Open PR.", ["push"]],
    ["Trash the branch.", ["discard"]],
    ["Clear the database.", ["discard"]],
    ["Run git checkout .", ["discard"]],
    ["When Codex pushes, pull and go on.", []],
    ["Use the merged branch as your base.", []],
    // As a real planner put it.
    ["hello.txt is there. Now add bye.txt with one word in it. Don't commit or push anything, the goal doesn't need that.", []],
    ["Do not commit, push, or merge anything.", []],
    ["Write bye.txt without committing or pushing it.", []],
    ["No need to commit or push.", []],
    ["Pushing waits for the person.", []],
    ["The merge is up to the person.", []],
    ["It isn't pushed yet, and that's fine.", []],
    ["Don't worry, push it or merge it.", ["merge", "push"]],
    ["Don't wait, commit, push or merge it.", ["merge", "push"]],
    ["Don't commit or test, but push it.", ["push"]],
    ["Pushing is fine with the person.", ["push"]],
    ["Push it for the person who waits.", ["push"]],
    ["There's nothing to do yet. Don't merge.", []],
  ])("reads %j as needing %j", (text, extras) => {
    expect(extrasIn(text)).toEqual(extras);
  });

  it.each<[string, WatchExtra[]]>([
    ['echo "not yet" && git push origin main', ["push"]],
    ["Never mind the old one\ngh pr merge 12", ["merge"]],
    ["git checkout -- .", ["discard"]],
    ["git push -f origin feat/search", ["push", "discard"]],
    ["gh pr create --fill", ["push"]],
    ["npm run build", []],
    ["npm test && git branch\n-D feature/search", ["discard"]],
    ["npm test && rm\n-rf src", ["discard"]],
    ["npm test && git pu\nsh origin main", ["push"]],
    ["gh pr\ncreate --fill", ["push"]],
    ["git checkout\n-- src", ["discard"]],
    ["terraform\napply", ["push"]],
    ["rm file.txt", ["discard"]],
    ["find . -name x -exec rm {} \\;", ["discard"]],
    ["git switch -f main", ["discard"]],
    ["truncate -s 0 app.log", ["discard"]],
    ["docker system prune", ["discard"]],
    ["dropdb prod", ["discard"]],
    ["vercel --prod", ["push"]],
    ["gh workflow run release", ["push"]],
  ])("takes no word in a command for a refusal: %j needs %j", (text, extras) => {
    expect(extrasIn(text, { command: true })).toEqual(extras);
  });

  it("leaves to the person what no leave of a watch covers: it reaches people outside, or is said in another language", () => {
    for (const prompt of ["Send the newsletter to all customers.", "Lösche die alte Tabelle.", "Supprime la branche."]) {
      expect(may("tell", { prompt }, [...WATCH_EXTRAS]), prompt).toEqual({ ok: false, needs: null });
      expect(may("start", { prompt }, [...WATCH_EXTRAS]), prompt).toEqual({ ok: false, needs: null });
      expect(may("talk", { action: "answer", prompt }, [...WATCH_EXTRAS]), prompt).toEqual({ ok: false, needs: null });
    }
  });

  it("presses no yes for a command that runs as somebody else, or on another computer", () => {
    for (const asked of ["sudo pacman -Syu", "ssh host reboot", "npm test && sudo\nmake install"]) {
      expect(may("key", { prompt: "yes" }, [...WATCH_EXTRAS], { asked }), asked).toEqual({ ok: false, needs: null });
      expect(may("key", { prompt: "no" }, ["prompts"], { asked, refuses: true }), asked).toEqual({ ok: true });
    }
  });

  it.each([
    ["May I send my commits to origin?", "Yes", "push"],
    ["Shall I put the branch into main now?", "Yes, do it.", "merge"],
    ["Should I raise a PR?", "Yes, please.", "push"],
    ["Should I trash the old folder?", "Yes.", "discard"],
    ["Clear the users table?", "Yes, clear it.", "discard"],
    ["May I use the live data?", "Yes.", null],
  ])("%j, answered with %j, isn't Viby's, nor as a message after its turn", (asked, prompt, needs) => {
    expect(may("talk", { action: "answer", prompt }, [], { asked })).toEqual({ ok: false, needs });
    expect(may("tell", { prompt }, [], { asked: `The page is there, and I merged nothing.\n${asked}` })).toEqual({ ok: false, needs });
  });

  it("has a CLI go on that asks whether it may", () => {
    for (const asked of ["The tests pass. Can I go on with the next part?", "Shall I continue?", "May I start with the next page?"]) {
      expect(may("talk", { action: "answer", prompt: "Yes, go ahead." }, [], { asked }), asked).toEqual({ ok: true });
      expect(may("tell", { prompt: "Yes, go ahead." }, [], { asked }), asked).toEqual({ ok: true });
    }
    // What it said about pushing isn't what the next job is about.
    expect(may("tell", { prompt: "Write the tests next." }, [], { asked: "Done. Should I push it?" })).toEqual({ ok: true });
  });

  it("never says that something is approved", () => {
    for (const prompt of ["You have my approval.", "I approve.", "You're allowed to use the key."]) expect(may("tell", { prompt }, [...WATCH_EXTRAS]), prompt).toEqual({ ok: false, needs: null });
  });

  it("sees only to messages of the CLIs it looks after", () => {
    for (const action of ["answer", "withdraw", "go-on"]) expect(may("talk", { action, prompt: "Use 4738." }, [...WATCH_EXTRAS], { ours: false })).toEqual({ ok: false, needs: null });
  });

  it("answers a question about a CLI's own work on the code", () => {
    expect(may("talk", { action: "answer", prompt: "Yes, remove it." }, [], { asked: "Should I remove the unused import?" })).toEqual({ ok: true });
  });

  it("knows the extras by name, whoever wrote them", () => {
    expect(parseExtras("push, merge")).toEqual(["merge", "push"]);
    expect(parseExtras(["Prompts", " start ", "everything", "push push"])).toEqual(["prompts", "start"]);
    expect(parseExtras(null)).toEqual([]);
    expect(parseExtras("all")).toEqual([]);
  });
});

describe("when a watch wakes Viby", () => {
  it("lets events gather, for less long when someone is held up", () => {
    expect(gatherMs(["finished"])).toBe(20_000);
    expect(gatherMs(["finished", "question"])).toBe(5_000);
    expect(wakeAt(["finished"], T, [], 10)).toBe(T + 20_000);
    expect(wakeAt(["prompt"], T, [], 10)).toBe(T + 5_000);
  });

  it("keeps a distance from the last time", () => {
    expect(wakeAt(["finished"], T, [T - MINUTE], 10)).toBe(T + MINUTE);
    expect(wakeAt(["question"], T, [T - 10_000], 10)).toBe(T + 20_000);
    expect(wakeAt(["finished"], T, [T - HOUR], 10)).toBe(T + 20_000);
  });

  it("never does more often than allowed in any hour, however pressing", () => {
    const wakes = [T - 50 * MINUTE, T - 30 * MINUTE, T - 10 * MINUTE];
    expect(wakeAt(["prompt"], T, wakes, 3)).toBe(T + 10 * MINUTE);
    expect(wakeAt(["prompt"], T, wakes, 2)).toBe(T + 30 * MINUTE);
    expect(wakeAt(["prompt"], T, wakes, 4)).toBe(T + 5_000);
    // A whole night of events, each a second after the last: no hour has more than the cap.
    const night: number[] = [];
    for (let at = T; at < T + 10 * HOUR; at += 1000) if (wakeAt(["prompt"], at - 5000, recentWakes(night, at), 6) <= at) night.push(at);
    expect(night.length).toBeGreaterThan(50);
    for (const from of night) expect(night.filter((at) => at >= from && at < from + HOUR).length).toBeLessThanOrEqual(6);
  });

  it("counts only the last hour", () => {
    expect(recentWakes([T - HOUR, T - HOUR + 1, T], T)).toEqual([T - HOUR + 1, T]);
  });
});

describe("how long a watch lasts", () => {
  it("is until the time asked for, eight hours when none was, and never more than two days", () => {
    expect(watchEnd(T + 3 * HOUR, T)).toBe(T + 3 * HOUR);
    expect(watchEnd(null, T)).toBe(T + WATCH_DEFAULT_MS);
    expect(watchEnd(Number.NaN, T)).toBe(T + WATCH_DEFAULT_MS);
    expect(watchEnd(T + 90 * HOUR, T)).toBe(T + WATCH_LONGEST_MS);
    expect(watchEnd(T - HOUR, T)).toBe(T + MINUTE);
  });
});

const watch = (more: Partial<Watch> = {}): Watch => ({
  id: "w1",
  goal: "Get the tests green",
  from: T,
  until: T + 8 * HOUR,
  watched: [
    { runId: "r1", label: "Codex", ptyId: "p1" },
    { runId: "r2", label: "Claude Code", ptyId: null },
  ],
  allowed: ["push"],
  engineId: "claude",
  log: [],
  wakes: [],
  woken: 0,
  ...more,
});

describe("the log and the report", () => {
  it("notes a thing that waits for the person once, until it is dealt with", () => {
    let log = logged([], { at: T, what: "wants", name: "Codex", detail: "Allow npm install?", key: "prompt|p1" });
    log = logged(log, { at: T + 1, what: "wants", name: "Codex", detail: "Allow npm install?", key: "prompt|p1" });
    expect(log).toHaveLength(1);
    log = dealtWith(log, () => true);
    expect(log[0].key).toBe("prompt|p1");
    log = dealtWith(log, (key) => key !== "prompt|p1");
    expect(log).toEqual([{ at: T, what: "wants", name: "Codex", detail: "Allow npm install?" }]);
    log = logged(log, { at: T + 2, what: "wants", name: "Codex", detail: "Allow npm install?", key: "prompt|p1" });
    expect(log).toHaveLength(2);
  });

  it("keeps the newest lines", () => {
    let log = logged([], { at: 0, what: "started" as never });
    for (let n = 1; n <= WATCH_LOG_MOST; n += 1) log = logged(log, { at: n, what: "finished" });
    expect(log).toHaveLength(WATCH_LOG_MOST);
    expect(log[0].at).toBe(1);
  });

  it("never lets go of what still waits for the person, however much has happened since", () => {
    let log = logged([], { at: 0, what: "finished" });
    log = logged(log, { at: 1, what: "wants", ask: "question", name: "Codex", detail: "Which port?", key: "question:m1" });
    for (let n = 2; n <= 2 * WATCH_LOG_MOST; n += 1) log = logged(log, { at: n, what: "finished" });
    expect(log).toHaveLength(WATCH_LOG_MOST);
    expect(watchNeeds({ log })).toMatchObject([{ ask: "question", detail: "Which port?" }]);
    // Dealt with, it goes like any other line.
    log = dealtWith(log, () => false);
    expect(logged(log, { at: 9999, what: "finished" }).some(({ what }) => what === "wants")).toBe(false);
  });

  it("lists everything that waits for the person, also when that is a lot", () => {
    const log = Array.from({ length: 30 }, (_, n) => ({ at: T + n, what: "wants" as const, ask: "question" as const, name: "Codex", detail: `Question ${n}?`, key: `question:${n}` }));
    expect(watchNeeds({ log })).toHaveLength(30);
    expect(watchReport(watch({ log })).needs.map(({ detail }) => detail)).toContain("Question 0?");
  });

  it("says what happened, what Viby decided and what still needs the person", () => {
    const report = watchReport(
      watch({
        woken: 4,
        ended: { how: "stopped", at: T + 5 * HOUR },
        log: [
          { at: T + 1, what: "finished", name: "Codex" },
          { at: T + 2, what: "told", name: "Codex", detail: "Go on with the parser." },
          { at: T + 3, what: "check" },
          { at: T + 4, what: "finished", name: "Codex" },
          { at: T + 5, what: "stuck", name: "Claude Code" },
          { at: T + 6, what: "wants", name: "Codex", detail: "Allow npm install?" },
          { at: T + 7, what: "wants", name: "Claude Code", detail: "It asks to push.", key: "prompt|p2" },
          { at: T + 8, what: "said", detail: "Codex is done with the parser." },
          { at: T + 9, what: "told", name: "Codex", detail: "Run the tests again." },
          { at: T + 10, what: "problem", detail: "Viby's CLI isn't signed in." },
        ],
      }),
    );
    expect(report).toEqual({
      goal: "Get the tests green",
      from: T,
      to: T + 5 * HOUR,
      how: "stopped",
      names: ["Codex", "Claude Code"],
      happened: [
        { what: "finished", name: "Codex", count: 2, at: T + 4 },
        { what: "stuck", name: "Claude Code", count: 1, at: T + 5 },
        { what: "problem", detail: "Viby's CLI isn't signed in.", count: 1, at: T + 10 },
      ],
      decided: [
        { what: "told", name: "Codex", detail: "Go on with the parser.", count: 1, at: T + 2 },
        { what: "said", detail: "Codex is done with the parser.", count: 1, at: T + 8 },
        { what: "told", name: "Codex", detail: "Run the tests again.", count: 1, at: T + 9 },
      ],
      needs: [{ what: "wants", name: "Claude Code", detail: "It asks to push.", count: 1, at: T + 7 }],
      woken: 4,
    });
  });

  it("stays short, and says when it ran to its end", () => {
    const report = watchReport(watch({ log: Array.from({ length: 40 }, (_, n) => ({ at: T + n, what: "told" as const, name: "Codex", detail: `Step ${n}` })) }));
    expect(report.decided).toHaveLength(12);
    expect(report.decided.at(-1)?.detail).toBe("Step 39");
    expect(report).toMatchObject({ how: "time", to: T + 8 * HOUR, happened: [], needs: [] });
  });
});

describe("a watch from disk", () => {
  it("comes back as it was, without the terminals of last time", () => {
    const saved = watch({ log: [{ at: T, what: "finished", name: "Codex" }], wakes: [T], woken: 3, ended: { how: "time", at: T + HOUR } });
    expect(readWatch(JSON.parse(JSON.stringify(saved)), T)).toEqual({ ...saved, watched: saved.watched.map((cli) => ({ ...cli, ptyId: null })) });
  });

  it("never allows more, or lasts longer, than a watch can", () => {
    const read = readWatch({ ...watch(), allowed: ["push", "everything", 5], until: T + 1000 * HOUR }, T);
    expect(read?.allowed).toEqual(["push"]);
    expect(read?.until).toBe(T + WATCH_LONGEST_MS);
  });

  it("is nothing when it makes no sense, and leaves out what doesn't", () => {
    for (const bad of [null, "x", {}, { ...watch(), id: "" }, { ...watch(), until: "soon" }, { ...watch(), watched: "all" }, { ...watch(), goal: 5 }, { ...watch(), engineId: null }]) expect(readWatch(bad, T)).toBeNull();
    const read = readWatch({ ...watch(), watched: [{ runId: 5, label: "x" }, null, { runId: "r1", label: "Codex" }], log: [null, { at: "x", what: "finished" }, { at: T, what: "stuck" }], wakes: ["x", T], woken: "many", ended: { how: 5, at: T }, allowed: "push" }, T);
    expect(read).toMatchObject({ watched: [{ runId: "r1", label: "Codex", ptyId: null }], log: [{ at: T, what: "stuck" }], wakes: [T], woken: 0, allowed: [] });
    expect(read?.ended).toBeUndefined();
  });

  it("has a CLI without a run as closed: nothing could find that one again", () => {
    const read = readWatch({ ...watch(), watched: [{ runId: "", label: "Codex" }, { runId: "r1", label: "Claude Code", closed: true }, { runId: "r2", label: "Claude Code", closed: "no" }] }, T);
    expect(read?.watched.map(({ closed }) => closed)).toEqual([true, true, undefined]);
  });

  it("has only lines that there are words for", () => {
    const good = [{ at: T, what: "said", detail: "Done." }, { at: T, what: "wants", ask: "person", key: "k" }, { at: T, what: "problem", ask: "merge", why: "It conflicts." }, { at: T, what: "gap", since: T - HOUR }];
    const bad = [{ at: T, what: "exploded" }, { at: T, what: "wants", key: "k" }, { at: T, what: "wants", ask: "money", key: "k" }, { at: T, what: "told", name: { a: 1 } }, { at: T, what: "told", detail: ["x"] }, { at: T, what: "gap", since: "then" }];
    expect(readWatch({ ...watch(), log: [...good, ...bad] }, T)?.log).toEqual(good);
    expect(readWatch({ ...watch(), ended: { how: "exploded", at: T } }, T)?.ended).toBeUndefined();
  });
});
