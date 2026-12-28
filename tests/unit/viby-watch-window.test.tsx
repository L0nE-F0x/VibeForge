import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../src/core/store/config.js";
import type { Engine, LiveSession, MaestroNote, OrchestratorTurn, OrchestratorView as View } from "../../src/shared/api.js";
import type { DoingView } from "../../src/shared/waits.js";
import { normalizeWatchSettings, WATCH_EXTRAS, WATCH_MOST, type WatchEntry, type WatchLine, type WatchSettings, type WatchView } from "../../src/shared/watch.js";
import { VibyRailButton } from "../../src/ui/call.js";
import { WatchCard } from "../../src/ui/components/OrchestratorCard.js";
import { forgetDraft, seedDraft } from "../../src/ui/drafts.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { OrchestratorView } from "../../src/ui/views/Orchestrator.js";
import { WatchButton, WatchDetails, WatchForm, WatchStrip, waitingBesides } from "../../src/ui/views/orchestrator/Watch.js";

// Viby on watch in the window, as it is drawn. What a click does, and a whole watch in the built
// app: e2e/viby-watch.e2e.ts.

const here = vi.hoisted(() => ({
  orchestrator: { data: {} as unknown },
  live: { data: [] as unknown[] },
  settings: { data: {} as unknown },
  engines: { data: [] as unknown[] },
  calls: [] as Array<{ method: string; args: unknown[] }>,
}));
vi.mock("../../src/ui/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ui/api.js")>()),
  call: vi.fn(async (method: string, ...args: unknown[]) => {
    here.calls.push({ method, args });
    return undefined;
  }),
  useOrchestrator: () => here.orchestrator,
  useLive: () => here.live,
  useSettings: () => here.settings,
  useEngines: () => here.engines,
  useWorkspaces: () => ({ data: { workspaces: [{ id: "ws", name: "weather" }] } }),
}));
// A dialog is drawn into the page's body, and there is no page here.
vi.mock("react-dom", async (importOriginal) => ({ ...(await importOriginal<typeof import("react-dom")>()), createPortal: (children: unknown) => children }));

const NOW = new Date(2026, 11, 22, 23, 0).getTime();
const MIN = 60_000;

const doing = (patch: Partial<DoingView> = {}): DoingView => ({ doing: "finished", since: NOW - 5 * MIN, background: 0, waitsFor: [], waitedOnBy: [], ring: [], ...patch });
const cli = (ptyId: string, program: string, patch: Partial<LiveSession> = {}) =>
  ({ ptyId, kind: "terminal", origin: "code", program, programEngineId: program.toLowerCase(), title: program, workspaceId: "ws", startedAt: new Date(NOW - 120 * MIN).toISOString(), doing: doing(), ...patch }) as LiveSession;

const watch = (patch: Partial<WatchView> = {}): WatchView => ({
  id: "w1",
  goal: "The forecast page is finished",
  from: NOW - 60 * MIN,
  until: NOW + 8 * 60 * MIN,
  watched: [
    { runId: "run-a", label: "Claude Code · weather", ptyId: "a" },
    { runId: "run-b", label: "Codex · weather", ptyId: "b" },
  ],
  allowed: [],
  engineId: "claude",
  woken: 1,
  needs: [],
  log: [],
  thinking: false,
  ...patch,
});
const need = (patch: Partial<WatchLine>): WatchLine => ({ at: NOW - 10 * MIN, what: "wants", ask: "prompt", name: "Claude Code · weather", runId: "run-a", detail: "npm run deploy", count: 1, ...patch });

/** A question to Viby, with its card open. */
const question = (id: string, ptyId: string, crew: Partial<NonNullable<MaestroNote["crew"]>> = {}): OrchestratorTurn => ({
  id: `turn-${id}`,
  at: new Date(NOW - 10 * MIN).toISOString(),
  from: "vibeforge",
  text: "",
  note: {
    kind: "question", question: id, engine: "Codex", workspace: "weather", ptyId, runId: null, workspaceId: null, copyId: null, changes: null, reply: "Which database?",
    crew: { id, auto: false, canDraft: true, pending: true, drafting: false, away: false, review: false, ...crew },
  },
});

const copy = (name: string) => ({ id: `copy-${name}`, name, branch: `vibeforge/${name}` }) as NonNullable<View["copies"]>[number];
const viby = (patch: Partial<View> = {}): View => ({ engineId: "claude", engineReady: true, mode: "go", thinking: false, turns: [], copies: [], ...patch });

function drawn(element: ReactElement, view: View, streaming = false): string {
  here.orchestrator.data = view;
  return renderToStaticMarkup(
    <StaticPrivacyProvider active={streaming}>
      <NavProvider><ToastProvider><ConfirmProvider>{element}</ConfirmProvider></ToastProvider></NavProvider>
    </StaticPrivacyProvider>,
  );
}
const strip = (on: WatchView | undefined, view: Partial<View> = {}) => drawn(<WatchStrip />, viby({ watch: on, ...view }));
const details = (on: WatchView, view: Partial<View> = {}, streaming = false) => drawn(<WatchDetails watch={on} onLeave={() => undefined} />, viby({ watch: on, ...view }), streaming);

/** What it says, without its markup. */
const words = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");
const button = (html: string, name: string) => new RegExp(`<button[^>]*>(?:<svg.*?</svg>)?${name}</button>`).exec(html)?.[0];
/** What the lines say that a click on goes somewhere, and all the others. */
const lines = (html: string, tag: "button" | "div") => [...html.matchAll(new RegExp(`<${tag}[^>]*class="[^"]*watch-line"[^>]*>(.*?)</${tag}>`, "g"))].map(([, line]) => words(line));

beforeAll(() => vi.useFakeTimers({ now: NOW }));
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  here.live.data = [cli("a", "Claude Code"), cli("b", "Codex", { doing: doing({ doing: "working" }) })];
  here.settings.data = defaultSettings();
});

describe("the strip while Viby is on watch", () => {
  it("says until when, how many things wait for the person and how many CLIs are open", () => {
    expect(strip(undefined)).toBe("");
    expect(words(strip(watch()))).toBe("|On watch until Wed 07:00 AM|2 CLIs|Stop|");
    const closed = { runId: "run-c", label: "Kilo · weather", ptyId: null, closed: true };
    expect(words(strip(watch({ needs: [need({ count: 2 }), need({ ask: "away" })], watched: [...watch().watched, closed], thinking: true })))).toBe("|On watch until Wed 07:00 AM|3 wait for you|2 CLIs|Viby is looking…|Stop|");
  });

  it("has Stop in sight at once, out of reach of Viby's own computer use", () => {
    expect(button(strip(watch()), "Stop")).toContain("data-viby-off-limits");
    expect(strip(watch())).toContain('aria-expanded="false"');
  });
});

describe("what the strip opens to", () => {
  it("says what each CLI is doing, and which one closed or isn't back", () => {
    here.live.data = [
      cli("a", "Claude Code", { doing: doing({ doing: "needsYou" }) }),
      cli("b", "Codex", { doing: doing({ doing: "waiting", waitsFor: [{ id: "m1", name: "Kilo", at: "c", since: NOW - 12 * MIN, began: "Which port?" }] }) }),
      cli("c", "Kilo", { doing: doing({ doing: "working" }) }),
      cli("d", "Pi"),
    ];
    const html = details(
      watch({
        watched: [
          ...watch().watched,
          { runId: "run-c", label: "Kilo · weather", ptyId: "c" },
          { runId: "run-d", label: "Pi · weather", ptyId: "d" },
          { runId: "run-e", label: "Grok Build · weather", ptyId: null, closed: true },
          { runId: "run-f", label: "Goose · weather", ptyId: null },
        ],
      }),
    );
    expect(lines(html, "button")).toEqual(["|Claude Code · weather|Waiting for you|", "|Codex · weather|Waits for Kilo · 12m|", "|Kilo · weather|Working|", "|Pi · weather|Finished|"]);
    expect(lines(html, "div")).toEqual(["|Grok Build · weather|Closed|", "|Goose · weather|Not opened again since VibeForge restarted|"]);
  });

  it("has a way to each thing that waits: its terminal, its question's card, or its copy. One of a closed CLI has none", () => {
    const asked = need({ ask: "question", name: "Codex · weather", runId: "run-b", detail: "Which database?" });
    const html = details(
      watch({
        watched: [...watch().watched, { runId: "run-c", label: "Kilo · weather", ptyId: null, closed: true }],
        needs: [need({}), asked, need({ ask: "merge", name: "search", runId: undefined, detail: undefined }), need({ ask: "merge", name: "gone", runId: undefined, detail: undefined }), need({ ask: "person", name: "Kilo · weather", runId: "run-c", detail: "Pick a colour." })],
        log: [{ ...asked, key: "question:m7" } as WatchEntry],
      }),
      { turns: [question("m7", "b")], copies: [copy("search")] },
    );
    const [waits] = html.split("3 CLIs");
    expect(lines(waits, "button")).toEqual([
      "|10:50 PM|Claude Code · weather asks in its terminal: npm run deploy|",
      "|10:50 PM|Codex · weather asks: Which database?|",
      "|10:50 PM|Needs your OK: merge the copy search|",
    ]);
    expect(lines(waits, "div")).toEqual(["|10:50 PM|Needs your OK: merge the copy gone|", "|10:50 PM|Kilo · weather: Pick a colour.|"]);
  });

  it("says what Viby may do besides, and what happened last, the newest first", () => {
    const [before, now] = [details(watch()), details(
      watch({
        allowed: ["prompts", "merge"],
        log: [
          { at: NOW - 30 * MIN, what: "finished", name: "Codex · weather", detail: "All tests pass." },
          { at: NOW - 29 * MIN, what: "told", name: "Codex · weather", detail: "Go on with the docs." },
          // What waits stands above, for as long as it does.
          { at: NOW - 20 * MIN, what: "wants", ask: "prompt", key: "prompt:run-a:1", name: "Claude Code · weather", detail: "npm run deploy" },
        ],
      }),
    )].map(words);
    expect(before).toContain("|What Viby may do besides|Nothing|What happened last|Nothing yet|");
    expect(now).toContain("|What Viby may do besides|Answer approval prompts · Merge finished copies|What happened last|10:31 PM|I wrote to Codex · weather: Go on with the docs.|10:30 PM|Codex · weather ended its turn: All tests pass.|");
    expect(now).not.toContain("npm run deploy");
  });

  it("shows no home folder and no copy's name in Streamer Mode", () => {
    const on = watch({ goal: "Put the forecast in /home/kim/site", needs: [need({ ask: "merge", name: "kims-idea", runId: undefined, detail: undefined })], log: [{ at: NOW, what: "merged", name: "kims-idea" }] });
    expect(words(details(on))).toMatch(/\/home\/kim\/site.*kims-idea.*kims-idea/s);
    expect(words(details(on, {}, true))).not.toMatch(/kim/);
  });
});

describe("the form that starts a watch", () => {
  beforeAll(() => {
    vi.stubGlobal("document", { body: null, activeElement: null });
    vi.stubGlobal("HTMLElement", class {});
  });
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => forgetDraft("watch-goal"));

  const form = (on?: WatchView) => drawn(<WatchForm watch={on} onClose={() => undefined} />, viby({ watch: on }));
  const checked = (html: string) => [...html.matchAll(/<input type="checkbox"[^>]*>/g)].map(([box]) => box.includes('checked=""'));

  it("asks what should get done first, and has the CLIs at work ticked", () => {
    here.live.data = [...here.live.data, { ...cli("sh", "bash"), programEngineId: null }];
    const html = form();
    expect(button(html, "Start watch")).toContain("disabled");
    expect(words(html)).toContain("|Which CLIs|Claude Code · weather|Finished|Codex · weather|Working|Until when|2 hours|8 hours|tomorrow 07:00 AM|At most 48 hours from now.|");
    expect(checked(html).slice(0, 2)).toEqual([false, true]);
    expect(html).toContain('aria-pressed="true"><span>8 hours</span>');

    seedDraft("watch-goal", "All tests pass");
    expect(button(form(), "Start watch")).not.toContain("disabled");
    here.live.data = [];
    expect(button(form(), "Start watch")).toContain("disabled");
    expect(words(form())).toContain("|No coding CLI is open. Start one in Code first.|");
  });

  it("explains ineligible watch planners upfront and offers one-click switching", () => {
    seedDraft("watch-goal", "All tests pass");
    const html = drawn(
      <WatchForm onClose={() => undefined} />,
      viby({
        engineId: "agy",
        watchStatus: {
          configuredEngine: "",
          engineId: "agy",
          engineLabel: "Antigravity CLI",
          ready: false,
          reason: "Antigravity CLI can't run sealed watch turns because it lacks switches to disable tools, hooks, and user config.",
          codexHasAgentsMd: true,
          eligible: [{ id: "claude", label: "Claude Code" }],
        },
      }),
    );
    expect(button(html, "Start watch")).toContain("disabled");
    expect(words(html)).toContain("sealed watch turns");
    expect(words(html)).toContain("Use Claude Code for Watch");
    expect(words(html)).toContain("Settings");
  });

  it("allows nothing besides by itself, and says what each thing means", () => {
    const html = form();
    expect(checked(html).slice(2)).toEqual(WATCH_EXTRAS.map(() => false));
    expect(words(html)).toContain("|What Viby may do besides|Viby looks at these CLIs, writes to them and answers their questions. The rest waits for you, unless you allow it here.|");
    for (const text of ["It says yes for that one time only, never for good.", "Into their workspace, and only without conflicts.", "It may tell them to push, deploy or publish.", "It may discard copies and tell CLIs to delete things.", "Each in a copy of its own, where the workspace uses Git."]) expect(words(html)).toContain(`|${text}|`);
  });

  it("can't be sent with Enter, nor by Viby's own computer use", () => {
    const html = form();
    expect(html).not.toMatch(/<form|type="submit"/);
    expect(html).toContain('<div class="watch-form" data-viby-off-limits="true">');
    expect(button(html, "Start watch")).toContain("data-viby-off-limits");
  });

  it("tells two CLIs with one name apart, and takes twelve at most", () => {
    here.live.data = Array.from({ length: WATCH_MOST + 1 }, (_, index) => cli(`p${index}`, index < 2 ? "Codex" : `CLI ${index}`, { doing: doing({ doing: "working" }), startedAt: new Date(NOW - (index + 1) * 60 * MIN).toISOString() }));
    const html = form();
    expect(words(html)).toContain("|Codex · weather|Working · started 1 hr ago|Codex · weather|Working · started 2 hr ago|CLI 2 · weather|Working|");
    expect(checked(html).slice(0, WATCH_MOST + 1)).toEqual([...Array(WATCH_MOST).fill(true), false]);
    expect(html.split('type="checkbox"')[WATCH_MOST + 1]).toContain("disabled");
    expect(words(html)).toContain("|12 at most.|");
  });

  it("says what holds a watch back in Settings, only when it does", () => {
    const [talk, lock] = ["“Let CLIs message each other” is off in Settings → Agents together, so these CLIs can't write back to Viby.", "“Pause remote & autonomous triggers while locked” is on in Settings → Security & privacy, so the watch rests while VibeForge is locked."];
    const said = () => words(form()).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
    expect(said()).not.toMatch(/Let CLIs|while locked/);
    const { agentTalk, security, ...rest } = defaultSettings();
    here.settings.data = { ...rest, agentTalk: { ...agentTalk, on: false }, security: { ...security, pauseRemoteWhenLocked: true } };
    expect(said()).toContain(talk);
    expect(said()).toContain(lock);
  });

  it("is filled in with the watch that is on, to change it", () => {
    const html = form(watch({ allowed: ["merge"], watched: [watch().watched[0]] }));
    expect(html).toContain("The forecast page is finished</textarea>");
    expect(html).toContain('value="2026-12-23T07:00"');
    expect(checked(html)).toEqual([true, false, false, true, false, false, false]);
    expect(button(html, "Save")).not.toContain("disabled");
    // It is no longer what the next one would be for.
    expect(form()).not.toContain("The forecast page is finished");
  });
});

describe("the other places that show a watch", () => {
  const rail = (on?: WatchView) => drawn(<VibyRailButton inVibyTab={false} watch={on} onOpen={() => undefined} />, viby({ watch: on }));

  it("are Viby's button in the rail: an eye, until when, and how many things wait", () => {
    expect(rail()).not.toMatch(/rail-eye|rail-badge|on watch/);
    expect(rail(watch())).toMatch(/aria-description="Viby is on watch until Wed 07:00 AM".*class="rail-eye"/s);
    expect(rail(watch())).not.toContain("rail-badge");
    const html = rail(watch({ needs: [need({ count: 2 }), need({ ask: "merge" })] }));
    expect(html).toContain('aria-description="Viby is on watch until Wed 07:00 AM · 3 wait for you"');
    expect(html).toContain('class="rail-eye waiting"');
    expect(html).toContain('<span class="rail-badge">3</span>');
  });

  it("are its entry there, which counts nothing that it counts already", () => {
    const needs = [need({}), need({ ask: "question", name: "Codex · weather", runId: "run-b", detail: "Which database?" }), need({ ask: "merge", name: "search", runId: undefined })];
    // The question has its card and the copy waits for review: the approval alone is news.
    expect(waitingBesides(viby({ watch: watch({ needs }), turns: [question("m7", "b")], copies: [copy("search")] }))).toBe(1);
    // Neither a card that Viby sees to by itself nor one of another CLI is among what waits here.
    expect(waitingBesides(viby({ watch: watch({ needs: [need({})] }), turns: [question("m8", "b", { alone: true }), question("m9", "elsewhere")] }))).toBe(1);
    // A question that was only just left to the person.
    expect(waitingBesides(viby({ watch: watch(), turns: [question("m7", "b")] }))).toBe(0);
    expect(waitingBesides(viby({ turns: [question("m7", "b")] }))).toBe(0);
  });

  it("are the card of a question that Viby sees to, but not while it writes the answer", () => {
    const said = "Viby is on watch and sees to this. You can still answer it yourself.";
    const card = (crew: Partial<NonNullable<MaestroNote["crew"]>>) => drawn(<OrchestratorView />, viby({ watch: watch(), turns: [question("m7", "b", crew)] }));
    expect(card({ alone: true })).toContain(said);
    expect(card({ alone: true })).toContain('data-question="m7"');
    for (const crew of [{}, { alone: true, drafting: true }]) expect(card(crew)).not.toContain(said);
  });

  it("have no Keep watch while one is on", () => {
    expect(drawn(<WatchButton />, viby())).toContain('aria-label="Keep watch"');
    expect(drawn(<WatchButton />, viby({ watch: watch() }))).toBe("");
  });
});

describe("Settings → Viby → On watch", () => {
  const engine = (id: string, label: string, patch: Partial<Engine> = {}): Engine => ({ id, label, bin: id, args: [], available: true, path: `/usr/bin/${id}`, ...patch });
  function card(picked: Partial<WatchSettings> = {}) {
    const settings = defaultSettings();
    here.engines.data = [engine("claude", "Claude Code"), engine("codex", "Codex", { available: false }), engine("grok", "Grok Build"), engine("agy", "Antigravity CLI")];
    here.settings.data = { ...settings, local: { ...settings.local, enabled: true }, orchestrator: { ...settings.orchestrator, watch: normalizeWatchSettings(picked) } };
    return drawn(<WatchCard />, viby());
  }
  /** Its fields, each with what it offers. */
  const fields = (html: string) => Object.fromEntries([...html.matchAll(/class="field-label"[^>]*>(.*?)<.*?<select[^>]*>(.*?)<\/select>/gs)].map(([, label, options]) => [label, words(options).split("|").filter(Boolean)]));
  const chosen = (html: string) => [...html.matchAll(/<option[^>]*selected=""[^>]*>([^<]*)/g)].map(([, text]) => text);

  it("offers what can be held to looking only, and up to thirty wakes an hour", () => {
    const html = card();
    expect(fields(html)).toEqual({
      "What thinks on a watch": ["Same as Viby", "Claude Code", "Codex (not on PATH)", "Local AI (not set up)"],
      "Wakes an hour, at most": Array.from({ length: 30 }, (_, index) => String(index + 1)),
    });
    expect(chosen(html)).toEqual(["Same as Viby", "10"]);
  });

  it("asks for a model and an effort once a CLI is picked", () => {
    expect(Object.keys(fields(card({ engine: "claude" })))).toEqual(["What thinks on a watch", "Model", "Effort", "Wakes an hour, at most"]);
    expect(chosen(card({ engine: "claude", model: "opus", perHour: 4 }))).toEqual(["Claude Code", "opus", expect.stringMatching(/^Low/), "4"]);
    // The local server has its one model.
    expect(Object.keys(fields(card({ engine: "local" })))).toEqual(["What thinks on a watch", "Wakes an hour, at most"]);
  });

  it("shows a CLI that is gone, as long as it is picked", () => {
    expect(chosen(card({ engine: "claude-old" }))[0]).toBe("claude-old");
  });
});

describe("live WatchForm IPC prop sync & non-clobbering Save", () => {
  class MiniNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: MiniDoc | null;
    childNodes: MiniNode[] = [];
    parentNode: MiniNode | null = null;
    constructor(nodeType: number, nodeName: string, ownerDocument: MiniDoc | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get isConnected(): boolean {
      for (let p: MiniNode | null = this; p; p = p.parentNode) {
        if (p.nodeType === 9) return true;
      }
      return false;
    }
    contains(other: MiniNode | null): boolean {
      for (let p: MiniNode | null = other; p; p = p.parentNode) {
        if (p === this) return true;
      }
      return false;
    }
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      this.childNodes.splice(idx >= 0 ? idx : this.childNodes.length, 0, child);
      return child;
    }
  }

  class MiniText extends MiniNode {
    nodeValue: string;
    constructor(text: string, doc: MiniDoc) {
      super(3, "#text", doc);
      this.nodeValue = String(text);
    }
    get data(): string {
      return this.nodeValue;
    }
    set data(val: string) {
      this.nodeValue = String(val);
    }
  }

  class MiniElement extends MiniNode {
    tagName: string;
    namespaceURI: string;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    checked = false;
    value = "";
    disabled = false;
    type = "";
    constructor(tag: string, doc: MiniDoc, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
      this.namespaceURI = ns;
    }
    setAttribute(k: string, v: string): void {
      this.attributes.set(k, String(v));
      if (k === "type") this.type = String(v);
    }
    getAttribute(k: string): string | null {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k: string): void {
      this.attributes.delete(k);
    }
    addEventListener(): void {}
    removeEventListener(): void {}
    focus(): void {}
    set textContent(val: string) {
      this.childNodes = val && this.ownerDocument ? [new MiniText(val, this.ownerDocument)] : [];
    }
    get textContent(): string {
      return this.childNodes.map((c) => (c instanceof MiniText ? c.nodeValue : c instanceof MiniElement ? c.textContent : "")).join("");
    }
    findAll(pred: (el: MiniElement) => boolean): MiniElement[] {
      const found: MiniElement[] = [];
      const walk = (n: MiniNode) => {
        if (n instanceof MiniElement && pred(n)) found.push(n);
        for (const child of n.childNodes) walk(child);
      };
      walk(this);
      return found;
    }
  }

  class MiniDoc extends MiniNode {
    documentElement: MiniElement;
    body: MiniElement;
    activeElement: MiniElement;
    defaultView: Record<string, unknown> = {};
    constructor() {
      super(9, "#document", null);
      this.ownerDocument = this;
      this.documentElement = new MiniElement("html", this);
      this.body = new MiniElement("body", this);
      this.activeElement = this.body;
    }
    createElement(tag: string): MiniElement {
      return new MiniElement(tag, this);
    }
    createElementNS(ns: string, tag: string): MiniElement {
      return new MiniElement(tag, this, ns);
    }
    createTextNode(text: string): MiniText {
      return new MiniText(text, this);
    }
    addEventListener(): void {}
    removeEventListener(): void {}
  }

  const reactPropsOf = (el: MiniElement): Record<string, unknown> => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    return (key ? (el as unknown as Record<string, unknown>)[key] : {}) as Record<string, unknown>;
  };

  it("flips all 5 permission switches ON live when watch.allowed updates while WatchForm is open, and Save after editing goal does not clobber them", async () => {
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const doc = new MiniDoc();
    const win = {
      document: doc,
      navigator: { userAgent: "" },
      HTMLIFrameElement: class {},
      HTMLElement: MiniElement,
      SVGElement: MiniElement,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    doc.defaultView = win;
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    vi.stubGlobal("HTMLElement", MiniElement);
    vi.stubGlobal("SVGElement", MiniElement);
    here.calls.length = 0;

    try {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const onClose = vi.fn();

      const renderForm = async (currentWatch: WatchView) => {
        here.orchestrator.data = viby({ watch: currentWatch });
        await act(async () => {
          root.render(
            <StaticPrivacyProvider active={false}>
              <NavProvider>
                <ToastProvider>
                  <ConfirmProvider>
                    <WatchForm watch={currentWatch} onClose={onClose} />
                  </ConfirmProvider>
                </ToastProvider>
              </NavProvider>
            </StaticPrivacyProvider>,
          );
        });
      };

      // 1. Open Change the watch modal with all 5 permission switches OFF.
      await renderForm(watch({ allowed: [] }));
      const switchesOf = () =>
        container
          .findAll((el) => el.tagName === "INPUT" && el.type === "checkbox")
          .slice(2)
          .map((el) => el.checked);
      expect(switchesOf()).toEqual([false, false, false, false, false]);

      // 2. While the modal remains open, Viby updates watch.allowed to all 5 WATCH_EXTRAS over IPC!
      await renderForm(watch({ allowed: [...WATCH_EXTRAS] }));
      expect(switchesOf()).toEqual([true, true, true, true, true]);

      // 3. User edits ONLY the Goal textarea (leaving switches untouched) and clicks Save.
      const goalArea = container.findAll((el) => el.tagName === "TEXTAREA")[0]!;
      await act(async () => {
        const onChange = reactPropsOf(goalArea).onChange as (ev: { target: { value: string } }) => void;
        onChange({ target: { value: "Ship Base Reality vertical slice" } });
      });

      const saveBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("Save"))[0]!;
      await act(async () => {
        const onClick = reactPropsOf(saveBtn).onClick as () => void;
        onClick();
      });

      const changeCalls = here.calls.filter((c) => c.method === "watch.change");
      expect(changeCalls).toHaveLength(1);
      expect(changeCalls[0]?.args[0]).toEqual({ goal: "Ship Base Reality vertical slice" });
      expect(changeCalls[0]?.args[0]).not.toHaveProperty("allowed");

      await act(async () => {
        root.unmount();
      });
    } finally {
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
      vi.unstubAllGlobals();
    }
  });
});
