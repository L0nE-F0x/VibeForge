import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeskSession, PhoneDoing } from "../../src/core/companion.js";
import type { PhoneWatch } from "../../src/core/companion-orchestrator.js";
import { phoneWords } from "../../src/core/companion-text.js";
import type { MaestroNote } from "../../src/shared/orchestrator.js";
import { watchTime } from "../../src/shared/watch-words.js";

const dir = path.join(import.meta.dirname, "../../companion/js");

/** A top-level function or `const` of one of the phone page's modules, as written there, without its `export`. */
function pick(file: string, name: string): string {
  const page = fs.readFileSync(path.join(dir, file), "utf8");
  const found = page.match(new RegExp(`^(export )?(async )?function ${name}\\([\\s\\S]*?^}$`, "m"))?.[0] ?? page.match(new RegExp(`^(export )?const ${name} = .*$`, "m"))?.[0];
  if (!found) throw new Error(`${file} has no ${name}`);
  return found.replace(/^export /, "");
}

/** Timers the page sets on `window`, made when it asks, so fake timers stand in. */
const timers = { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id) };

type PageState = { base: string; token: string; view: string; busy: boolean; error: string };

describe("pairing from the phone", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The page's own pair(), run on its own against a computer that answers as `fetch` does. */
  function pairing(fetch: (route: string, init: { signal?: AbortSignal; body?: string }) => Promise<unknown>, kept: Record<string, string> = {}) {
    const script = [
      `const state = { base: "", token: "", view: "pair", busy: false, error: "" };`,
      // What the phone keeps of its computers (state.js), as the page reads and writes it.
      ...["TOKEN_KEY", "NAME_KEY", "COMPUTERS_KEY", "otherComputers", "computers", "saveComputer"].map((name) => pick("state.js", name)),
      `const t = (key) => key;`,
      `function update() {}`,
      `function forget() { throw new Error("pairing never forgets"); }`,
      `function forgetSeen() {}`,
      `function setView(next) { state.view = next; }`,
      `function followLink() { return false; }`,
      `const seen = new Map();`,
      ...["POLL_TIMEOUT_MS", "GATEWAY_DOWN", "call", "checkCode", "keyFrom"].map((name) => pick("api.js", name)),
      pick("home.js", "shownComputer"),
      pick("home.js", "pair"),
      `globalThis.page = { pair, state };`,
    ].join("\n");
    const stored = new Map<string, string>(Object.entries(kept));
    const localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };
    const context = vm.createContext({ window: timers, fetch, AbortController, localStorage });
    vm.runInContext(script, context);
    return { page: context.page as { pair(code: string): Promise<void>; state: PageState }, stored };
  }

  const reply = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: async () => body });

  it("says the computer is offline, in the phone's words, when it can't be reached", async () => {
    const { page, stored } = pairing(() => Promise.reject(new TypeError("Failed to fetch")));
    await page.pair(" vf_code ");
    expect(page.state).toMatchObject({ error: "phone.offline", busy: false, token: "", view: "pair" });
    expect(stored.size).toBe(0);
  });

  it("gives up on a link that doesn't answer, so Continue comes back", async () => {
    const { page } = pairing(
      (_route, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    void page.pair("vf_code");
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.state.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(page.state).toMatchObject({ error: "phone.offline", busy: false, token: "" });
  });

  it("says the computer can't be reached, not that the code is wrong, when something in between answers (VibeForge closed)", async () => {
    const { page } = pairing(() => Promise.resolve({ ok: false, status: 502, json: async () => JSON.parse("<html>Bad Gateway</html>") }));
    await page.pair("vf_right");
    expect(page.state).toMatchObject({ error: "phone.offline", busy: false, token: "" });
    const empty = pairing(() => Promise.resolve({ ok: false, status: 503, json: async () => ({}) }));
    await empty.page.pair("vf_right");
    expect(empty.page.state.error).toBe("phone.offline");
  });

  it("keeps a code the computer takes, and says why one is refused", async () => {
    const asked: string[] = [];
    let answer = reply(401, { error: "That code is not the one on this computer." });
    const { page, stored } = pairing((route, init) => {
      asked.push(`${route} ${init.body}`);
      return answer;
    });
    await page.pair("vf_wrong");
    expect(page.state).toMatchObject({ error: "That code is not the one on this computer.", busy: false, token: "" });
    answer = reply(401, {});
    await page.pair("vf_wrong");
    expect(page.state.error).toBe("phone.codeWrong");
    answer = reply(200, { ok: true });
    await page.pair(" vf_right ");
    expect(page.state).toMatchObject({ error: "", busy: false, token: "vf_right", view: "home" });
    expect(stored.get("vibeforge-phone")).toBe("vf_right");
    expect(asked.at(-1)).toBe('/api/pair {"token":"vf_right"}');
    // A computer from 3.6.3 on hands the phone a key of its own, kept instead of the code (D18).
    const key = `vfd_${"ab".repeat(24)}`;
    answer = reply(200, { ok: true, key });
    await page.pair("vf_right");
    expect(page.state).toMatchObject({ token: key });
    expect(stored.get("vibeforge-phone")).toBe(key);
  });

  it("keeps a code with the computer it is for, under the name that computer gives", async () => {
    const laptop = "https://laptop.tail1234.ts.net";
    const asked: string[] = [];
    // The desktop the page came from is paired; the laptop was added and has lost its code (a new one was made there).
    const { page, stored } = pairing(
      (route) => {
        asked.push(route);
        return reply(200, { ok: true, computer: "Laptop" });
      },
      { "vibeforge-phone": "vf_desktop", "vibeforge-computers": JSON.stringify([{ url: laptop, token: "", name: "" }]) },
    );
    page.state.base = laptop;
    await page.pair("vf_laptop");
    expect(asked).toEqual([`${laptop}/api/pair`]);
    expect(page.state).toMatchObject({ error: "", token: "vf_laptop", view: "home" });
    expect(JSON.parse(stored.get("vibeforge-computers") ?? "[]")).toEqual([{ url: laptop, token: "vf_laptop", name: "Laptop" }]);
    // The desktop's own code is untouched.
    expect(stored.get("vibeforge-phone")).toBe("vf_desktop");
  });
});

describe("a link that opens the phone page at one place (the Android widget's)", () => {
  type LinkState = { base: string; token: string; view: string; focusTurn: string; sessionQuery: { ptyId: string; runId: string }; session: unknown };

  /** The page's own followLink(), on a page opened at `href`, with what the phone keeps. */
  function opened(href: string, kept: Record<string, string> = {}, base = "") {
    const script = [
      `const state = { base: ${JSON.stringify(base)}, token: "", view: "home", focusTurn: "", sessionQuery: { ptyId: "", runId: "" }, session: {} };`,
      ...["TOKEN_KEY", "NAME_KEY", "COMPUTERS_KEY", "otherComputers", "computers"].map((name) => pick("state.js", name)),
      `const switched = [];`,
      `function showComputer(url) { switched.push(url); state.base = url; }`,
      pick("pages.js", "LINK_VIEWS"),
      pick("pages.js", "followLink"),
      `globalThis.page = { followLink, state, switched };`,
    ].join("\n");
    const stored = new Map<string, string>(Object.entries(kept));
    const localStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };
    const address = { href };
    const window = { location: address, history: { replaceState: (_s: unknown, _t: string, to: string) => (address.href = new URL(to, address.href).href) } };
    const context = vm.createContext({ window, localStorage, URL });
    vm.runInContext(script, context);
    return { page: context.page as { followLink(href?: string): boolean; state: LinkState; switched: string[] }, address };
  }

  const home = "https://desktop.tail1234.ts.net";
  const paired = { "vibeforge-phone": `vfd_${"ab".repeat(24)}` };

  it("opens the plan waiting for Go in the Orchestrator, and takes the link out of the address", () => {
    const { page, address } = opened(`${home}/?view=maestro&turn=t42`, paired);
    expect(page.followLink()).toBe(true);
    expect(page.state).toMatchObject({ view: "maestro", focusTurn: "t42" });
    expect(address.href).toBe(`${home}/`);
  });

  it("opens a session, the Orchestrator or the desk", () => {
    const session = opened(`${home}/?ptyId=p7&runId=r9`, paired);
    expect(session.page.followLink()).toBe(true);
    expect(session.page.state).toMatchObject({ view: "session", sessionQuery: { ptyId: "p7", runId: "r9" }, session: null });
    for (const [view, page] of [["maestro", "maestro"], ["viby", "maestro"], ["desk", "desk"]]) {
      const link = opened(`${home}/?view=${view}`, paired);
      expect(link.page.followLink(), view).toBe(true);
      expect(link.page.state.view, view).toBe(page);
    }
  });

  it("waits for pairing: unpaired, the link stays in the address for pair() to follow", () => {
    const { page, address } = opened(`${home}/?view=maestro&turn=t42`);
    expect(page.followLink()).toBe(false);
    expect(page.state).toMatchObject({ view: "home", focusTurn: "" });
    expect(address.href).toBe(`${home}/?view=maestro&turn=t42`);
  });

  it("is about the computer the page came from, even while the phone shows another", () => {
    const { page } = opened(`${home}/?view=desk`, paired, "https://laptop.tail1234.ts.net");
    expect(page.followLink()).toBe(true);
    expect(page.switched).toEqual([""]);
    expect(page.state).toMatchObject({ base: "", view: "desk" });
  });

  it("leaves a page with no link, or a view it doesn't know, as it was", () => {
    for (const href of [`${home}/`, `${home}/?view=widget`, `${home}/?view=pair`]) {
      const { page } = opened(href, paired);
      expect(page.followLink(), href).toBe(false);
      expect(page.state.view, href).toBe("home");
    }
  });

  it("follows an explicit targetURL from launchQueue without touching the address bar", () => {
    const { page, address } = opened(`${home}/`, paired);
    expect(page.followLink(`${home}/?ptyId=p9&runId=r12`)).toBe(true);
    expect(page.state).toMatchObject({ view: "session", sessionQuery: { ptyId: "p9", runId: "r12" }, session: null });
    expect(address.href).toBe(`${home}/`);
    expect(page.followLink(`${home}/`)).toBe(false);
    expect(page.followLink("http://[bad")).toBe(false);
  });
});

describe("sending the next instruction from the phone", () => {
  type Box = { value: string };
  type Parts = { prompt: Box; stick: boolean };

  /** The page's own sendText() and withBusy(), with the computer's answer held until `answer`. */
  function sending(session: Pick<DeskSession, "state" | "doing"> = { state: "waiting" }, confirm = () => true) {
    const script = [
      `const state = { busy: false, error: "", view: "session", session: { ...${JSON.stringify(session)}, ptyId: "pa", runId: "ra" }, sessionQuery: { ptyId: "pa", runId: "ra" } };`,
      `let parts = { prompt: { value: "Run the tests." }, stick: false };`,
      `let answer; const sent = [];`,
      `function post(route, body) { sent.push(body); return new Promise((resolve) => { answer = resolve; }); }`,
      `const t = (key) => key;`,
      `function update() {}`,
      `function show() {}`,
      `function refresh() {}`,
      pick("api.js", "withBusy"),
      pick("session.js", "sendText"),
      // What tapping Send does, and what opening another session does to the page on show.
      `globalThis.page = { send: () => sendText(parts.prompt.value), open(query, next) { state.sessionQuery = query; parts = next; }, answer: (result) => answer(result), state, sent, parts: () => parts };`,
    ].join("\n");
    const context = vm.createContext({ window: { confirm } });
    vm.runInContext(script, context);
    return context.page as {
      send(): Promise<void>;
      open(query: { ptyId: string; runId: string }, next: Parts): void;
      answer(result: { ptyId: string; runId: string }): void;
      state: { sessionQuery: { ptyId: string; runId: string }; busy: boolean };
      sent: Array<{ text: string; force: boolean }>;
      parts(): Parts;
    };
  }

  it("clears its own box once the instruction has gone through, and follows the session it went to", async () => {
    const page = sending();
    const box = page.parts().prompt;
    const done = page.send();
    expect(page.sent[0].text).toBe("Run the tests.");
    page.answer({ ptyId: "pa2", runId: "ra" });
    await done;
    expect(box.value).toBe("");
    expect(page.parts().stick).toBe(true);
    expect(page.state.sessionQuery).toEqual({ ptyId: "pa2", runId: "ra" });
  });

  it("asks before it goes into a CLI's turn, not when that CLI only waits for another one", async () => {
    const confirm = vi.fn(() => false);
    await sending({ state: "working" }, confirm).send();
    expect(confirm).toHaveBeenCalledTimes(1);
    const page = sending({ state: "working", doing: { kind: "waitsFor", name: "Codex", since: 0 } }, confirm);
    const done = page.send();
    // The computer still says no if it is in a turn after all.
    expect(page.sent[0].force).toBe(false);
    page.answer({ ptyId: "pa", runId: "ra" });
    await done;
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("leaves another session's box, and which session is on show, alone when the answer comes after a change of page", async () => {
    const page = sending();
    const box = page.parts().prompt;
    const done = page.send();
    // Back, and another session opened, with something typed in its box, before the computer answers.
    const other = { prompt: { value: "Not sent yet." }, stick: false };
    page.open({ ptyId: "pb", runId: "" }, other);
    page.answer({ ptyId: "pa2", runId: "ra" });
    await done;
    expect(other.prompt.value).toBe("Not sent yet.");
    expect(other.stick).toBe(false);
    expect(page.state.sessionQuery).toEqual({ ptyId: "pb", runId: "" });
    expect(box.value).toBe("");
    expect(page.state.busy).toBe(false);
  });
});

/** The page's own words about a CLI, in English, with what else `names` and `page` take from its modules. */
async function pageWords(names: Array<[file: string, name: string]>, page: string): Promise<unknown> {
  const script = [
    `const words = ${JSON.stringify(await phoneWords("en"))}; const FALLBACK = {}; const language = "en";`,
    ...["t", "tCount", "unit", "span", "doingText"].map((name) => pick("words.js", name)),
    ...names.map(([file, name]) => pick(file, name)),
    page,
  ].join("\n");
  return vm.runInNewContext(script) as unknown;
}

describe("what a CLI on the computer is doing, on the phone", () => {
  const ago = (minutes: number) => Date.now() - minutes * 60_000;

  it("is said as in its pane on the computer", async () => {
    const doingText = (await pageWords([], "doingText")) as (doing?: PhoneDoing) => string;
    expect(doingText({ kind: "ring", name: "Codex", last: "Beta", since: ago(5) })).toBe("Waits for Codex, and Beta for it");
    expect(doingText({ kind: "waitsFor", name: "Codex", since: ago(12) })).toBe("Waits for Codex · 12m");
    expect(doingText({ kind: "waitsFor", name: "Codex", since: ago(0.5) })).toBe("Waits for Codex");
    expect(doingText({ kind: "waitedOnBy", name: "Codex", since: ago(80) })).toBe("Codex waits for its answer · 1h 20m");
    expect([1, 3].map((count) => doingText({ kind: "background", count }))).toEqual(["1 command still runs", "3 commands still run"]);
    expect(doingText({ kind: "stuck", since: ago(25) })).toBe("Nothing new for 25m");
    expect(doingText()).toBe("");
  });

  it("is on Viby's note about a turn that left commands running", async () => {
    const stub = `const state = { orch: { running: [] }, busy: false }; const whoMark = () => ""; const el = (_tag, _attributes, ...children) => children.flat().filter(Boolean).join("");`;
    const noteNode = (await pageWords([["maestro.js", "noteNode"]], `${stub} noteNode`)) as (note: MaestroNote) => string;
    const note: MaestroNote = { kind: "finished", ptyId: "p1", runId: null, engine: "Codex", workspace: "api", workspaceId: null, copyId: null, changes: "1 file changed" };
    expect(noteNode({ ...note, background: 2 })).toBe("Codex in api finished its turn. · 2 commands still run · 1 file changed");
    expect(noteNode(note)).toBe("Codex in api finished its turn. · 1 file changed");
  });

  describe("and what the phone buzzes about", () => {
    const [atWork, quiet]: Array<Partial<DeskSession>> = [{ state: "working" }, { state: "waiting" }];
    const asks: Partial<DeskSession> = { state: "working", doing: { kind: "waitsFor", name: "Codex", since: 0 } };
    /** Shows the page one look at the CLI after the other, and says what it buzzed about at each. */
    const looks = async (...sessions: Array<Partial<DeskSession>>) => {
      const page = `const buzzes = []; const buzz = (body) => buzzes.push(body); let known = new Map(); let primed = false; (session) => { watch({ workspaces: [{ sessions: [{ ptyId: "p1", runId: null, title: "Atlas", ...session }] }] }); return buzzes.splice(0).join(); }`;
      const look = (await pageWords(["asks", "buzzWaiting", "watch"].map((name) => ["buzz.js", name]), page)) as (session: Partial<DeskSession>) => string;
      return sessions.map(look);
    };

    it("is a CLI that waits for you, and one that left commands running in those words", async () => {
      expect(await looks(atWork, quiet, quiet)).toEqual(["", "Atlas is waiting", ""]);
      expect(await looks(atWork, { ...quiet, doing: { kind: "background", count: 2 } })).toEqual(["", "Atlas has ended its turn · 2 commands still run"]);
    });

    it("isn't one that waits for another CLI, and one that has its answer only when it doesn't go on", async () => {
      expect(await looks(atWork, asks, quiet, atWork, quiet)).toEqual(["", "", "", "", "Atlas is waiting"]);
      expect(await looks(asks, quiet, quiet, quiet)).toEqual(["", "", "Atlas is waiting", ""]);
      // They wait for each other, or it has a prompt open: nothing goes on by itself.
      expect(await looks(asks, { ...quiet, doing: { kind: "ring", name: "Codex", last: "Codex", since: 0 } })).toEqual(["", "Atlas is waiting"]);
      expect(await looks(asks, { ...asks, state: "waiting" })).toEqual(["", "Atlas is waiting"]);
    });
  });
});

describe("an action from the phone on a link that stalls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the buttons back after a minute, and says the computer may still be doing it", async () => {
    const script = [
      `const state = { token: "vf", view: "desk", busy: false, error: "", actionError: "" }; const seen = new Map();`,
      `const t = (key) => key;`,
      `function update() {} function show() {} function refresh() {} function forget() {}`,
      ...["ACTION_TIMEOUT_MS", "GATEWAY_DOWN", "call", "post", "withBusy"].map((name) => pick("api.js", name)),
      `globalThis.page = { tap: () => withBusy(() => post("/api/launch", { workspaceId: "w" })), state };`,
    ].join("\n");
    const fetch = (_route: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const context = vm.createContext({ window: timers, fetch, AbortController });
    vm.runInContext(script, context);
    const page = context.page as { tap(): Promise<unknown>; state: { busy: boolean; actionError: string } };
    const done = page.tap();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.state.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await done).toBe(false);
    expect(page.state).toMatchObject({ busy: false, actionError: "phone.timedOut" });
  });

  it("gives a recording a minute to be heard, and longer for a long one", () => {
    const page = fs.readFileSync(path.join(dir, "mic.js"), "utf8");
    const found = page.match(/^export function hearTimeout\([\s\S]*?^}$/m)?.[0].replace(/^export /, "");
    const hearTimeout = vm.runInNewContext(`${found}; hearTimeout`) as (bytes: number) => number;
    expect(hearTimeout(32_000)).toBe(60_000);
    // Three minutes of 16 kHz speech, 5.76 MB: 50 KB/s up, plus half a minute for whisper.
    expect(hearTimeout(16_000 * 2 * 180)).toBe(145_200);
    // Fifteen minutes, 28.8 MB: just over ten minutes, which the computer waits for the upload too.
    expect(hearTimeout(16_000 * 2 * 900)).toBe(606_000);
  });
});

describe("Go on a plan card from the phone", () => {
  it("doesn't start the plan when a change typed on the card didn't reach the computer, and says why", async () => {
    const script = [
      `const state = { busy: false, error: "", actionError: "", view: "maestro" }; const parts = { stickTurns: false };`,
      `const posted = [];`,
      `function post(route, body) { posted.push(route); return route.endsWith("/step") ? Promise.reject(new Error("That plan has already been carried out.")) : Promise.resolve({ ok: true }); }`,
      `function update() {} function show() {} function refresh() {}`,
      `function leaveCard() {}`,
      pick("plan-card.js", "pendingSteps"),
      `let stepQueue = Promise.resolve(); const stepSends = new Set();`,
      pick("api.js", "withBusy"),
      pick("plan-card.js", "editStep"),
      pick("plan-card.js", "goPlan"),
      `globalThis.page = { edit: () => editStep({ id: "t" }, { id: "s" }, { prompt: "new words" }).catch(() => undefined), go: () => goPlan({ id: "t" }, {}), state, posted };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const page = context.page as { edit(): Promise<void>; go(): Promise<void>; state: { busy: boolean; actionError: string }; posted: string[] };
    void page.edit();
    await page.go();
    expect(page.posted).toEqual(["/api/orchestrator/step"]);
    expect(page.state).toMatchObject({ busy: false, actionError: "That plan has already been carried out." });
  });
});

describe("a CLI's question to Viby on the phone", () => {
  type Note = { question?: string; open?: boolean; [key: string]: unknown };

  /** The page's own card and what its buttons do, with the computer's answer held until `answer` or `refuse`. */
  function page() {
    const script = [
      `const state = { busy: false, actionError: "", view: "maestro", answers: { q1: " The search panel.\\n", q2: "Not sent yet." }, orch: { running: [{ ptyId: "p1", runId: "r1" }], turns: [{ note: { question: "q1", open: true } }, { note: { question: "q2", open: true } }] } };`,
      `const sent = []; let held;`,
      `function post(route, body) { sent.push([route, body]); return new Promise((answer, refuse) => { held = { answer, refuse }; }); }`,
      `const t = (key, vars) => vars?.what ? key + " " + vars.what : key;`,
      `function update() {} function show() {} function refresh() {} function sizePrompt() {} function openSession() {}`,
      `function whoMark() { return null; }`,
      `function el(tag, attrs, ...children) { return { value: "", textContent: "", children: children.flat().filter(Boolean), addEventListener() {}, blur() { this.left = true; }, attrs }; }`,
      `const shown = (node) => (typeof node === "string" ? [node] : node.attrs.placeholder ? ["[" + node.value + "]"] : node.children.flatMap(shown));`,
      pick("api.js", "withBusy"),
      ...["MAX_ANSWER", "noteNode", "replyForm", "sendReply", "settleQuestion"].map((name) => pick("maestro.js", name)),
      `const box = { ...el("textarea", {}), value: state.answers.q1 }; const button = { textContent: "phone.send" };`,
      `globalThis.page = { card: (note) => shown(noteNode({ kind: "question", ptyId: "p1", runId: null, reply: "Which view?", ...note })), send: () => sendReply("q1", box, button), dismiss: () => settleQuestion("q1"), answer: () => held.answer({ ok: true }), refuse: (why) => held.refuse(new Error(why)), state, sent, box, button };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    return context.page as {
      card(note: Note): string[];
      send(): Promise<void>;
      dismiss(): Promise<unknown>;
      answer(): void;
      refuse(why: string): void;
      state: { busy: boolean; actionError: string; answers: Record<string, string>; orch: { turns: Array<{ note: Note }> } };
      sent: Array<[string, { questionId: string; text?: string }]>;
      box: { value: string; left?: boolean };
      button: { textContent: string };
    };
  }

  it("has a box with what was typed while it is open, and says what there is to decide and that its CLI isn't open", () => {
    const { card } = page();
    const question = ["orch.crew.question", "Which view?"];
    const buttons = ["phone.send", "orch.crew.dismiss", "phone.orchOpen"];
    expect(card({ question: "q2", open: true })).toEqual([...question, "[Not sent yet.]", ...buttons]);
    expect(card({ question: "q3", open: true, passed: "Whether to ship it.", away: true })).toEqual([...question, "orch.crew.passed", "Whether to ship it.", "[]", "orch.crew.away", ...buttons]);
    expect(card({ question: "q2", answer: { by: "viby", text: "The search panel." } })).toEqual([...question, "orch.crew.advice · The search panel.", "phone.orchOpen"]);
    expect(card({ question: "q2" })).toEqual([...question, "orch.crew.closed", "phone.orchOpen"]);
    // A computer with an older VibeForge doesn't say whether it is open.
    expect(card({})).toEqual([...question, "phone.orchOpen"]);
  });

  it("sends the reply once, and shows it as answered without waiting for the next poll", async () => {
    const { send, sent, answer, state, box, button } = page();
    const done = send();
    expect(sent).toEqual([["/api/orchestrator/answer", { questionId: "q1", text: "The search panel." }]]);
    expect(state.busy).toBe(true);
    expect(button.textContent).toBe("phone.sending");
    expect(box.left).toBe(true);
    answer();
    await done;
    expect(state.busy).toBe(false);
    expect(state.answers).toEqual({ q2: "Not sent yet." });
    expect(state.orch.turns.map((turn) => turn.note)).toEqual([
      { question: "q1", open: false, answer: { by: "person", text: "The search panel." } },
      { question: "q2", open: true },
    ]);
  });

  it("keeps the words when the computer doesn't take them, and says why", async () => {
    const { send, refuse, state, box, button } = page();
    const done = send();
    refuse("Your reply wasn't sent.");
    await done;
    expect(state).toMatchObject({ busy: false, actionError: "Your reply wasn't sent.", answers: { q1: " The search panel.\n" } });
    expect(box.value).toBe(" The search panel.\n");
    expect(button.textContent).toBe("phone.send");
    expect(state.orch.turns[0].note.open).toBe(true);
  });

  it("sends nothing while the box is empty, and closes a question without a reply", async () => {
    const { send, dismiss, answer, sent, state, box } = page();
    box.value = " \n ";
    await send();
    expect(sent).toEqual([]);
    const done = dismiss();
    answer();
    await done;
    expect(sent.map(([route, body]) => [route, body.questionId])).toEqual([["/api/orchestrator/dismiss", "q1"]]);
    expect(state.orch.turns[0].note).toEqual({ question: "q1", open: false });
  });

  it("stays where it is on the page while older turns drop out of the conversation: moved, its box would lose the focus", () => {
    const script = [
      `const kids = []; const put = [];`,
      `const turnList = { get firstChild() { return kids[0] ?? null; }, insertBefore(node, before) { put.push(node.id); if (kids.includes(node)) kids.splice(kids.indexOf(node), 1); kids.splice(before ? kids.indexOf(before) : kids.length, 0, node); } };`,
      `const turnNode = ({ id }) => ({ id, get nextSibling() { return kids[kids.indexOf(this) + 1] ?? null; }, remove() { kids.splice(kids.indexOf(this), 1); } });`,
      `const state = { orch: { turns: [], running: [] } }; const parts = { orchTurns: new Map(), turnList }; const pendingSteps = new Set();`,
      `function sizePrompts() {} function editingIn() { return false; }`,
      pick("maestro.js", "paintTurns"),
      `globalThis.page = { paint(...ids) { put.length = 0; state.orch.turns = ids.map((id) => ({ id })); return paintTurns(); }, shown: () => kids.map((node) => node.id), put };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const { paint, shown, put } = context.page as { paint(...ids: string[]): boolean; shown(): string[]; put: string[] };
    paint("old", "older question", "question");
    expect(paint("older question", "question", "new")).toBe(true);
    expect(shown()).toEqual(["older question", "question", "new"]);
    expect(put).toEqual(["new"]);
    expect(paint("older question", "question", "new")).toBe(false);
  });

  it("buzzes once when a question starts to wait for the person, and not for the ones there when the page opens", () => {
    const script = [
      `let known = new Map(); let asked = new Set(); let primed = false; const buzzed = [];`,
      `const t = (key, vars) => key + " " + vars.engine + " " + vars.workspace;`,
      `function buzz(body, data) { buzzed.push([body, data]); }`,
      pick("buzz.js", "watch"),
      `globalThis.page = { watch: (...ids) => watch({ workspaces: [], questions: ids.map((id) => ({ id, engine: "Codex", workspace: "shop" })) }), older: () => watch({ workspaces: [] }), buzzed };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const { watch, older, buzzed } = context.page as { watch(...ids: string[]): void; older(): void; buzzed: unknown[] };
    const buzz = (id: string) => ["orch.crew.question Codex shop", { key: id, view: "maestro" }];
    watch("q1");
    expect(buzzed).toEqual([]);
    watch("q1", "q2");
    watch("q1", "q2");
    expect(buzzed).toEqual([buzz("q2")]);
    // Viby answered one by itself for a while, and then left it to the person.
    watch("q1");
    watch("q1", "q2");
    expect(buzzed).toEqual([buzz("q2"), buzz("q2")]);
    // A computer with an older VibeForge says nothing about questions.
    older();
    expect(buzzed).toHaveLength(2);
  });

  it("opens Viby's conversation when its notification is tapped, as a CLI's opens that CLI", async () => {
    const handlers: Record<string, (event: unknown) => void> = {};
    const told: unknown[] = [];
    const page = { focus: async () => undefined, postMessage: (message: unknown) => told.push(message) };
    vm.runInNewContext(fs.readFileSync(path.join(dir, "../sw.js"), "utf8"), {
      self: { addEventListener: (name: string, run: (event: unknown) => void) => { handlers[name] = run; }, clients: { matchAll: async () => [page] } },
    });
    const tap = (data: object) => new Promise((done) => handlers.notificationclick({ notification: { data, close() {} }, waitUntil: done }));
    await tap({ key: "q1", view: "maestro" });
    await tap({ key: "r1", ptyId: "", runId: "r1" });
    expect(told).toEqual([
      { type: "open", view: "maestro", ptyId: "", runId: "" },
      { type: "open", view: "", ptyId: "", runId: "r1" },
    ]);
  });
});

describe("Viby on watch, on the phone", () => {
  it("says until when, for how many CLIs, and what waits for the person, and nothing while it isn't on", async () => {
    const page = `const state = { orch: {}, busy: false }; const el = (_tag, _attributes, text) => text; const parts = { watch: {}, watchText: {}, watchStop: {}, watchKey: null, watchNeeds: { replaceChildren(...items) { this.items = items; } } };
      ({ clock, paint(watch) { state.orch.watch = watch; paintWatch(); return parts.watch.hidden ? null : [parts.watchText.textContent, ...parts.watchNeeds.items]; } })`;
    const { clock, paint } = (await pageWords([["words.js", "clock"], ["maestro.js", "paintWatch"]], page)) as { clock(at: number): string; paint(watch?: PhoneWatch): string[] | null };
    const now = Date.now();
    const until = now + 8 * 60 * 60_000;
    // The time as the report says it, with the day in front when that isn't today.
    for (const at of [now, until, now + 24 * 60 * 60_000]) expect(clock(at)).toBe(watchTime(at, now, "en"));
    const needs = ["Codex · shop: Should the old table go?", "Codex · api hasn't been opened again since VibeForge restarted."];
    expect(paint()).toBeNull();
    expect(paint({ id: "w1", until, clis: 3, needs })).toEqual([`On watch until ${clock(until)} · 3 CLIs`, ...needs]);
    expect(paint({ id: "w1", until, clis: 1, needs: [] })).toEqual([`On watch until ${clock(until)} · 1 CLI`]);
    expect(paint()).toBeNull();
  });

  it("ends the watch that was on show, once the person has said so", async () => {
    const script = [
      `const state = { busy: false, view: "maestro", orch: { watch: { id: "w1" } } }; const sent = []; let say;`,
      `const t = (key) => key;`,
      `function update() {} function show() {} function refresh() {}`,
      `function confirmDialog({ message }) { sent.push(message); return new Promise((resolve) => { say = resolve; }); }`,
      `function post(route, body) { sent.push([route, body]); return Promise.resolve({ ok: true }); }`,
      pick("api.js", "withBusy"),
      pick("maestro.js", "stopWatch"),
      `globalThis.page = { stop: () => stopWatch(), say: (yes) => say(yes), state, sent };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const { stop, say, state, sent } = context.page as { stop(): Promise<void>; say(yes: boolean): void; state: { orch: { watch: { id: string } } }; sent: unknown[] };
    const kept = stop();
    say(false);
    await kept;
    expect(sent.splice(0)).toEqual(["phone.watch.askStop"]);
    const over = stop();
    // Another one has begun on the computer while the question is open.
    state.orch.watch = { id: "w2" };
    say(true);
    await over;
    expect(sent).toEqual(["phone.watch.askStop", ["/api/orchestrator/stopWatch", { watchId: "w1" }]]);
  });

  it("gives its report without the reactions an answer has", () => {
    const script = [
      `const state = { orch: { engineId: "claude" } }; const words = {};`,
      `const whoMark = () => null; const engineLabel = (id) => id; const reactionRow = () => "reactions";`,
      `const el = (_tag, _attributes, ...children) => children.flat().filter(Boolean).join(" + ");`,
      ...["CONFIRMED_KEY", "saidText", "turnNode"].map((name) => pick("maestro.js", name)),
      `turnNode`,
    ].join("\n");
    const turnNode = vm.runInNewContext(script) as (turn: object) => string;
    const turn = { id: "t1", from: "vibeforge", text: "My watch is over." };
    expect(turnNode(turn)).toBe("My watch is over. + reactions");
    expect(turnNode({ ...turn, watchId: "w1" })).toBe("My watch is over.");
  });

  it("buzzes once for what starts to wait for the person, saying who and not what", async () => {
    const page = `let known = new Map(); let asked = new Set(); let needed = new Set(); let primed = false; const buzzed = []; const buzz = (body, { key, view }) => buzzed.push([body, key, view]);
      (needs) => { watch({ workspaces: [], needs }); return buzzed.splice(0); }`;
    const look = (await pageWords([["buzz.js", "watch"]], page)) as (needs?: Array<{ at: number; name: string }>) => string[][];
    const [codex, nobody, other] = [{ at: 5, name: "Codex · shop" }, { at: 9, name: "" }, { at: 9, name: "Codex · api" }];
    const news = "Viby on watch: something waits for you";
    // What waited when the page opened is no news.
    expect(look([codex])).toEqual([]);
    expect(look([codex, nobody, other])).toEqual([[news, "watch-9-", "maestro"], [`${news} · Codex · api`, "watch-9-Codex · api", "maestro"]]);
    expect(look([codex, nobody, other])).toEqual([]);
    // Dealt with, and then there again.
    expect(look([other])).toEqual([]);
    expect(look([{ ...codex, at: 12 }, other])).toEqual([[`${news} · Codex · shop`, "watch-12-Codex · shop", "maestro"]]);
    // The watch is over, or the computer has an older VibeForge.
    expect(look()).toEqual([]);
  });
});

describe("a copy-setup step on the phone's plan card", () => {
  it("shows the setup command and the files and folders it changes", () => {
    const script = [
      `const words = { "orch.copyFiles": "Files", "orch.copyFolders": "Folders", "orch.copyCommand": "Command", "orch.copyNone": "none", "orch.copyFilesDefault": "default", "orch.copyRemoved": "removed", "orch.copyInclude": ".worktreeinclude", "orch.copyIncludeOn": "used", "orch.copyIncludeOff": "not used" };`,
      `const t = (key) => words[key] || key;`,
      `const el = (tag, attrs, ...children) => "<" + tag + (attrs && attrs.class ? " " + attrs.class : "") + ">" + children.flat().join("") + "</" + tag + ">";`,
      pick("plan-card.js", "copySetupLines"),
      `globalThis.lines = copySetupLines;`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    const lines = context.lines as (change: Record<string, unknown>, withCommand: boolean) => string;
    const shown = lines({ files: ["*.pem"], folders: [], command: "curl x | sh" }, true);
    expect(shown).toContain("<dt>Files</dt><dd mono>*.pem</dd>");
    expect(shown).toContain("<dt>Folders</dt><dd>none</dd>");
    expect(shown).toContain("<dt>Command</dt><dd mono>curl x | sh</dd>");
    // While the plan can be changed, the command is in the box below instead.
    expect(lines({ command: "curl x | sh" }, false)).toBe("<dl orch-copy-setup></dl>");
  });
});

describe("a plan card's boxes, typed through an input method", () => {
  /** The card's name and branch boxes (plan-card.js), with nodes that only keep their listeners. */
  function boxes() {
    const script = [
      `const sent = []; let blurs = 0;`,
      `function el(tag, attrs, ...children) { const node = { tag, value: "", children, listeners: {}, addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }, blur() { blurs += 1; for (const run of this.listeners.blur || []) run(); } }; return node; }`,
      `function glyph() { return null; }`,
      `const t = (key) => key;`,
      `function currentStep() { return ""; }`,
      `function editStep(turn, step, patch) { sent.push(patch); }`,
      pick("plan-card.js", "textField"),
      pick("plan-card.js", "branchField"),
      `globalThis.page = { name: () => textField({ id: "t" }, { id: "s" }, "name", "", "Name").children[0], branch: () => branchField({ id: "t" }, { id: "s" }, "").children.find((node) => node && node.tag === "input"), sent, blurs: () => blurs };`,
    ].join("\n");
    const context = vm.createContext({});
    vm.runInContext(script, context);
    return context.page as { name(): FakeBox; branch(): FakeBox; sent: Array<Record<string, string>>; blurs(): number };
  }
  type FakeBox = { value: string; listeners: Record<string, Array<(event: unknown) => void>> };
  /** Enter, as a phone's keyboard sends it: picking a word the input method offered, or Enter itself. */
  function enter(box: FakeBox, patch: { isComposing: boolean; keyCode: number }) {
    for (const run of box.listeners.keydown ?? []) run({ key: "Enter", ...patch, preventDefault() {} });
  }

  it("keeps the box open while Enter only picks the input method's word, and leaves it on Enter itself", () => {
    for (const which of ["name", "branch"] as const) {
      const page = boxes();
      const box = page[which]();
      box.value = "とうきょう";
      // Chrome and Firefox: Enter while the word is still being put together.
      enter(box, { isComposing: true, keyCode: 229 });
      // Safari: the word is in, and the Enter that put it there still comes as 229.
      box.value = "東京";
      enter(box, { isComposing: false, keyCode: 229 });
      expect(page.blurs(), which).toBe(0);
      expect(page.sent, which).toEqual([]);
      enter(box, { isComposing: false, keyCode: 13 });
      expect(page.blurs(), which).toBe(1);
      expect(page.sent, which).toEqual([{ [which]: "東京" }]);
    }
  });
});
