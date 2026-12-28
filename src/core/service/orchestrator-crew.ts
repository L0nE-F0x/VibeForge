import fs from "node:fs";
import path from "node:path";
import { isOpen, type InboxMessage } from "../../shared/inbox.js";
import { asksLeave, needsPerson } from "../../shared/leave.js";
import { atLimit, UNLIMITED } from "../../shared/message-limit.js";
import { asksSomething, messageId } from "../../shared/messages.js";
import type { MaestroNote, OrchestratorTurn } from "../../shared/orchestrator.js";
import { extractLoopbackUrls } from "../../shared/terminal-links.js";
import { asSaid } from "../agent-talk.js";
import { isCodingCli } from "../checkout.js";
import type { TalkAnswers } from "../control.js";
import { writeJson } from "../fsx.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import { CLOSING, type MessageDesk, type TellInput, type TellResult } from "./messages.js";
import { unfit } from "./orchestrator-utils.js";
import { readRecords } from "./records.js";

type Result = TalkAnswers["viby"];
type Action = "draft" | "send" | "dismiss" | "auto" | "pause";
type CrewKind = Extract<MaestroNote["kind"], "status" | "question">;

export interface CrewSessionStatus {
  linked: boolean;
  auto: boolean;
  planner: string | null;
  openQuestions: number;
  pendingQuestionIds: string[];
  assignment: string;
}

export type SetAutoReplyResult =
  | { ok: true; ptyId: string; auto: boolean; planner: string; answeredOpen: number }
  | { ok: false; ptyId: string; error: string };

/** Extract a displayable planner id (e.g. "claude", "codex", "local") from the internal consent token without exposing binary paths or URLs. */
function plannerIdFromConsent(consent: string | undefined): string | null {
  if (!consent) return null;
  try {
    const parsed = JSON.parse(consent);
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) return parsed[0];
  } catch {
    /* plain planner id */
  }
  return consent;
}

/** A CLI that Viby started or wrote to. Only while VibeForge runs. */
interface Link {
  pty: string;
  token: string;
  session: string;
  assignment: string;
  /** What the two last said to each other. */
  history: string[];
  /** What it last reported, when (ms), and on which card. */
  report?: { text: string; at: number; card: string };
  /** Its reports, its questions, and how often Viby set about answering one by itself, since a person last wrote to it. */
  reports: number;
  questions: number;
  turns: number;
  /** The planner a person lets answer it, as crewPlanner names it. */
  auto?: string;
  /** Its newest card in the conversation. */
  latest?: string;
}

/** What is going on about one open question. Only while VibeForge runs: the question itself is kept (Inbox). */
interface Work {
  /** Ends the command that asked, while it waits for the answer. */
  complete?: (result: Result) => void;
  /** Viby is thinking of an answer; `alone`, to give it by itself. */
  controller?: AbortController;
  alone?: boolean;
  draft?: string;
  failed?: boolean;
  /** What the person has to decide: Viby left the question to them. */
  passed?: string;
  /** Viby has set about answering its CLI this often by itself, which is the most it may. */
  limited?: number;
}

/** What Viby is told to answer a question with. */
export interface CrewAsk {
  question: InboxMessage;
  ptyId: string;
  assignment: string;
  recent: string[];
}

/** An answer, or what the person has to decide first. */
export type CrewThought = { say: string } | { person: string };

interface Hooks {
  /** Puts a card in the conversation, in place of an earlier one when that is given. */
  post: (session: LiveSession, kind: CrewKind, body: string, more: { question?: string; instead?: string }) => { id: string; note: MaestroNote };
  /** The card a question has there. */
  card: (question: string) => OrchestratorTurn | undefined;
  /** Saves a change to the card that `change` makes one to, there or in an earlier conversation. */
  change: (change: (turn: OrchestratorTurn) => boolean) => void;
  save: () => void;
  planner: () => string;
  /** Plain-language explanation when `planner()` returns empty (e.g. Strict Offline or Codex AGENTS.md). */
  plannerUnavailableReason?: () => string;
  think: (ask: CrewAsk, signal: AbortSignal, planner: string) => Promise<CrewThought | null>;
  /** This question waits for the person now. `passed`: what they have to decide, when Viby says so. */
  needed: (question: InboxMessage, passed?: string) => void;
  /** Viby keeps watch over the CLI in this terminal, and sees to this question of its there. */
  watched: (question: InboxMessage, pty: string) => boolean;
  /** Open a loopback preview URL requested by a CLI in VibeForge's built-in Browser without stealing OS focus. */
  openLocalUrl?: (url: string, pty: string) => boolean;
}

/** A CLI may move on to another folder while it runs, so that isn't part of who it is. */
function identity(s: LiveSession): string {
  return JSON.stringify([s.startedAt, s.workspaceId, s.kind === "run" ? s.runId : [s.programEngineId, s.cliSince]]);
}

/** Questions a CLI may have open with Viby at once, and all of them together. */
const MOST_EACH = 3;
const MOST = 12;
/** How long `vibeforge viby ask` waits, unless told otherwise, and at most. The question stays open after that. */
const WAIT_MS = 2 * 60 * 1000;
const WAIT_MOST_MS = 9 * 60 * 1000;
/** Of this many CLIs it is remembered that they may write to Viby. */
const KEEP_RUNS = 200;

const refuse = (error: string) => ({ ok: false as const, error });
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const CLOSED = "Viby isn't taking messages from this CLI any more.";
const TURNED_OFF = "Messages to Viby were turned off, so nobody will answer this.";
const NOT_LINKED = "Viby takes messages only from CLIs it started, wrote to or keeps watch over. Ask the person in your own terminal instead.";
const STAYS_OPEN = "Your question stays open, and the answer comes to you as a message. Carry on with something else until then.";
const ON_ITS_WAY = "It is answered already, and the answer comes to you as a message.";
const UNFIT = "Use one short line without secrets, hidden characters or protected paths.";

/**
 * The CLIs that Viby started or wrote to can write back: a report goes on a card in the
 * conversation, and a question stays open until Viby or the person answers it. The command that
 * asked prints the answer while it waits; after that it goes to the CLI as a message, like any
 * other. A CLI stays linked for as long as its session goes on, whatever the conversation and
 * through a restart, and is known by its terminal's token, never by a name it gives. Viby answers
 * by itself only a CLI a person has allowed that for, or put under its watch (watch.ts), and never
 * allows anything.
 */
export class CrewChannel {
  private readonly links = new Map<string, Link>();
  /** By the question's message id. */
  private readonly work = new Map<string, Work>();
  /** The runs of the CLIs that Viby started or wrote to, the last ones only. */
  private runs: string[] = [];
  /** Saved per-run Auto-reply planner consent across continued/resumed PTYs (`runId -> plannerConsent`). */
  private autoRuns: Record<string, string> = {};
  /** Their file is there and can't be read, so it isn't written over either. */
  private unreadable = false;
  private locked = false;
  private closed = false;

  constructor(
    private readonly core: ServiceCore,
    private readonly messages: MessageDesk,
    private readonly hooks: Hooks,
  ) {
    try {
      this.runs = readRecords(this.runsFile, (id): id is string => typeof id === "string");
    } catch {
      this.unreadable = true;
    }
    try {
      if (fs.existsSync(this.autoRunsFile)) {
        const raw = JSON.parse(fs.readFileSync(this.autoRunsFile, "utf8")) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          for (const [key, value] of Object.entries(raw)) {
            if (key && typeof value === "string" && value) this.autoRuns[key] = value;
          }
        }
      }
    } catch {
      /* optional persistence file */
    }
  }

  private clean(raw: string): string | null {
    if (typeof raw !== "string" || raw.length > 1200 || /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/u.test(raw.trim())) return null;
    const text = raw.trim();
    return text && !unfit(this.core, text) ? text : null;
  }

  // ---------------------------------------------------------------- who is linked

  /** Whether CLIs may write to Viby at all, by Settings. */
  private get on(): boolean {
    const { agentTalk, security } = this.core.store.readSettings();
    return !this.closed && agentTalk.on && security.controlSocketPolicy === "full";
  }

  /** Bind only after a launch, actual message delivery, or explicit user Auto-reply opt-in. A new assignment preserves live Auto-reply on the same CLI session; a different CLI starts afresh. */
  connect(pty: string, assignment: string): void {
    const session = this.core.live.get(pty);
    const token = this.core.ptyTokens.get(pty) ?? "";
    if (!this.on || this.messages.stopped(pty) || !session || !isCodingCli(session)) return;
    const known = this.links.get(pty);
    const same = known && this.current(known) ? known : undefined;
    const { report, latest, auto } = same ?? {};
    const restoredAuto = auto ?? (same === undefined ? this.savedAutoFor(session) : undefined);
    const cleaned = this.clean(assignment);
    this.links.set(pty, {
      pty,
      token,
      session: identity(session),
      assignment: cleaned ?? (assignment.trim() ? "" : (same?.assignment ?? "")),
      history: [],
      reports: 0,
      questions: 0,
      turns: 0,
      report,
      latest,
      auto: restoredAuto,
    });
    this.keep(session, true);
    this.core.emit("orchestrator");
  }

  /** Viby has to do with this CLI from now on, so it may write to Viby. What is known of one it has to do with already stays. */
  link(pty: string): void {
    const known = this.links.get(pty);
    if (!known || !this.current(known)) this.connect(pty, "");
  }

  /**
   * Enable or disable per-session Auto-reply directly on a live coding CLI — works even BEFORE
   * any status or question card exists. Completely independent of Watch permissions/membership.
   */
  setAutoReply(ptyId: string, enabled: boolean): SetAutoReplyResult {
    if (!ptyId || typeof ptyId !== "string") {
      return { ok: false, ptyId: String(ptyId ?? ""), error: "Pick a running CLI session." };
    }
    if (this.closed || this.messages.closing) {
      return { ok: false, ptyId, error: CLOSED };
    }
    const session = this.core.live.get(ptyId);
    if (!session || !isCodingCli(session)) {
      return { ok: false, ptyId, error: "That CLI isn't running any more." };
    }
    if (!enabled) {
      const link = this.links.get(ptyId);
      this.rememberAuto(session, null);
      if (link && this.current(link)) {
        link.auto = undefined;
        this.stopThinking(link.pty);
        this.hooks.save();
      }
      return { ok: true, ptyId, auto: false, planner: "", answeredOpen: 0 };
    }
    if (this.locked) {
      return { ok: false, ptyId, error: "Auto-reply can't be enabled while VibeForge is locked." };
    }
    const settings = this.core.store.readSettings();
    if (!settings.agentTalk.on) {
      return { ok: false, ptyId, error: "Auto-reply is unavailable because Agent Talk (CLI messages to Viby) is turned off in Settings." };
    }
    if (settings.security.controlSocketPolicy !== "full") {
      return { ok: false, ptyId, error: "Auto-reply is unavailable because Control Socket Policy in Settings → Security is not set to Full." };
    }
    if (this.messages.stopped(ptyId)) {
      return { ok: false, ptyId, error: "Messages to that CLI were stopped. Type in its terminal to resume before enabling Auto-reply." };
    }
    const planner = this.hooks.planner();
    if (!planner) {
      const detail =
        this.hooks.plannerUnavailableReason?.() ||
        "Auto-reply isn't available with the current Viby planner (check Settings → Viby, Strict Offline Mode, or ~/.codex/AGENTS.md).";
      return { ok: false, ptyId, error: detail };
    }
    this.link(ptyId);
    const link = this.links.get(ptyId);
    const linked = link && this.current(link) ? link : null;
    if (!linked) {
      return { ok: false, ptyId, error: "Could not link that CLI session for Auto-reply." };
    }
    linked.auto = planner;
    this.rememberAuto(session, planner);
    this.steppedIn(linked);
    let answeredOpen = 0;
    for (const open of this.messages.askedViby()) {
      const work = this.workOn(open.id);
      if (open.from?.ptyId === linked.pty && !work.draft && !work.controller && !this.hooks.watched(open, linked.pty)) {
        if (this.answerItself(open, linked)) answeredOpen += 1;
      }
    }
    this.hooks.save();
    return {
      ok: true,
      ptyId,
      auto: true,
      planner: plannerIdFromConsent(planner) ?? planner,
      answeredOpen,
    };
  }

  /** Authoritative per-session crew / Auto-reply status for one PTY (pure read). */
  statusOf(ptyId: string): CrewSessionStatus {
    const raw = this.links.get(ptyId);
    const linked = raw && this.current(raw) ? raw : null;
    const session = !linked ? this.core.live.get(ptyId) : null;
    const restoredAuto = !linked && session && isCodingCli(session) && !this.messages.stopped(ptyId) ? this.savedAutoFor(session) : undefined;
    const restoredLinked =
      Boolean(linked) ||
      Boolean(
        session &&
          isCodingCli(session) &&
          this.on &&
          !this.messages.stopped(ptyId) &&
          (restoredAuto || this.core.sessionRuns(session.runId).some((id) => this.runs.includes(id))),
      );
    const effectiveAuto = linked?.auto ?? restoredAuto;
    const open = this.messages.askedVibyBy(ptyId).filter(isOpen);
    return {
      linked: restoredLinked,
      auto: Boolean(effectiveAuto),
      planner: plannerIdFromConsent(effectiveAuto),
      openQuestions: open.length,
      pendingQuestionIds: open.map((q) => q.id),
      assignment: linked?.assignment ?? "",
    };
  }

  /** Authoritative per-session crew / Auto-reply statuses for all live coding CLIs. */
  listStatuses(): Map<string, CrewSessionStatus> {
    const out = new Map<string, CrewSessionStatus>();
    for (const session of this.core.live.values()) {
      if (isCodingCli(session)) out.set(session.ptyId, this.statusOf(session.ptyId));
    }
    return out;
  }

  private get runsFile(): string {
    return path.join(this.core.options.dataRoot, "orchestrator", "linked.json");
  }

  private get autoRunsFile(): string {
    return path.join(this.core.options.dataRoot, "orchestrator", "auto-reply.json");
  }

  private saveAutoRuns(): void {
    const entries = Object.entries(this.autoRuns).slice(-KEEP_RUNS);
    this.autoRuns = Object.fromEntries(entries);
    try {
      writeJson(this.autoRunsFile, this.autoRuns);
    } catch {
      /* kept in memory for this session */
    }
  }

  private rememberAuto(session: LiveSession, planner: string | null): void {
    const runs = this.core.sessionRuns(session.runId);
    if (!runs.length) return;
    let changed = false;
    for (const id of runs) {
      if (id in this.autoRuns) {
        delete this.autoRuns[id];
        changed = true;
      }
    }
    if (planner) {
      this.autoRuns[runs[0]] = planner;
      changed = true;
    }
    if (changed) this.saveAutoRuns();
  }

  private savedAutoFor(session: LiveSession): string | undefined {
    if (this.locked || !this.on) return undefined;
    const runs = this.core.sessionRuns(session.runId);
    const saved = runs.map((id) => this.autoRuns[id]).find(Boolean);
    if (!saved) return undefined;
    const current = this.hooks.planner();
    return current && saved === current ? saved : undefined;
  }

  /** Remembers that this CLI may write to Viby, for when its session goes on in another terminal after a restart; or that it may not. */
  private keep(session: LiveSession, linked: boolean): void {
    const runs = this.core.sessionRuns(session.runId);
    if (!runs.length || (linked ? this.runs.includes(runs[0]) : !runs.some((id) => this.runs.includes(id)))) return;
    this.runs = [...this.runs.filter((id) => !runs.includes(id)), ...(linked ? runs.slice(0, 1) : [])].slice(-KEEP_RUNS);
    if (this.unreadable) return;
    try {
      writeJson(this.runsFile, this.runs);
    } catch (error) {
      // It is linked all the same, until VibeForge closes.
      this.core.options.host.logWarn?.(`Which CLIs may write to Viby couldn't be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A CLI that Viby had to do with before a restart is linked again once its session goes on, in another terminal. */
  private relink(pty: string): Link | undefined {
    const session = this.core.live.get(pty);
    const runs = this.core.sessionRuns(session?.runId);
    if (!runs.some((id) => this.runs.includes(id) || id in this.autoRuns)) return undefined;
    this.connect(pty, "");
    const link = this.links.get(pty);
    const question = this.messages.askedVibyBy(pty).findLast(isOpen);
    const card = question && this.hooks.card(question.id);
    if (link && card?.note) {
      link.latest = card.id;
      card.note.ptyId = pty;
    }
    return link;
  }

  private current(link: Link): LiveSession | null {
    const session = this.core.live.get(link.pty);
    if (!this.on || this.links.get(link.pty) !== link || this.messages.stopped(link.pty)) return null;
    return session && isCodingCli(session) && (this.core.ptyTokens.get(link.pty) ?? "") === link.token && identity(session) === link.session ? session : null;
  }

  /** What a CLI last reported to Viby, and when (ms). */
  reportOf(pty: string): Pick<NonNullable<Link["report"]>, "text" | "at"> | null {
    return this.links.get(pty)?.report ?? null;
  }

  // ---------------------------------------------------------------- the conversation

  private isOpen(id: string | undefined): boolean {
    const question = this.messages.message(id);
    return Boolean(question && isOpen(question));
  }

  /** Whether this turn is the card of a question that is still open. */
  holds(turn: OrchestratorTurn): boolean {
    return this.isOpen(turn.note?.question);
  }

  /** Whether a live crew question is still open on `ptyId` (optionally matching a specific message id). */
  hasPendingQuestion(ptyId: string, requestId?: string): boolean {
    const open = this.messages.askedVibyBy(ptyId).filter(isOpen);
    if (!open.length) return false;
    return !requestId || open.some((question) => question.id === requestId);
  }

  private forgetCard(turn: OrchestratorTurn): void {
    const link = turn.note && this.links.get(turn.note.ptyId);
    if (link?.latest === turn.id) {
      link.latest = undefined;
    }
  }

  /** Keep open questions addressable even while other CLIs send updates. */
  trim(turns: OrchestratorTurn[], limit: number): void {
    const reports = turns.filter((turn) => turn.note?.kind === "status" || turn.note?.kind === "question");
    if (reports.length <= 40 && turns.length <= limit) return;
    for (const turn of reports.filter((item) => !this.holds(item)).slice(0, Math.max(0, reports.length - 40))) {
      this.forgetCard(turn);
      turns.splice(turns.indexOf(turn), 1);
    }
    while (turns.length > limit) {
      const index = turns.findIndex((turn) => !this.holds(turn) && turn.plan !== "running" && turn.plan !== "waiting");
      this.forgetCard(turns.splice(Math.max(0, index), 1)[0]);
    }
  }

  /** A card with its controls: an open question's, and a CLI's newest one. None of that goes to disk. */
  visible(turn: OrchestratorTurn, canDraft: () => boolean): OrchestratorTurn {
    const { note } = turn;
    if (!note || (note.kind !== "question" && note.kind !== "status")) return turn;
    const question = this.messages.message(note.question);
    const open = question && isOpen(question) ? question : null;
    // After a restart its CLI has another terminal, or none until it is continued.
    const pty = open ? (open.from?.ptyId ?? "") : note.ptyId;
    const link = this.links.get(pty) ?? (open ? this.relink(pty) : undefined);
    const linked = link && this.current(link) ? link : null;
    if (!open && linked?.latest !== turn.id) return turn;
    const work = open ? this.work.get(open.id) : undefined;
    const crew = {
      id: open?.id ?? turn.id,
      auto: Boolean(linked?.auto),
      canDraft: Boolean(linked) && canDraft(),
      pending: Boolean(open),
      drafting: Boolean(work?.controller),
      alone: Boolean(open && this.answers(open.id)),
      draft: work?.draft,
      failed: work?.failed,
      passed: work?.passed,
      limited: linked?.auto ? work?.limited : undefined,
      away: Boolean(open && !pty),
      review: this.core.store.readSettings().orchestrator.mode === "plan",
    };
    return { ...turn, note: { ...note, ptyId: pty, crew } };
  }

  // ---------------------------------------------------------------- a CLI writes

  /**
   * `vibeforge viby status|ask`. `more.hold` false: a question whose command doesn't wait for the
   * answer. When the wait runs out, or the command goes away, the question stays open.
   * `more.instead`: an open question of the same CLI that this one takes the place of.
   */
  async receive(
    pty: string,
    kind: "status" | "ask",
    raw: string,
    timeoutMs: number | undefined,
    gone: AbortSignal,
    more: { hold?: boolean; blocker?: boolean; instead?: InboxMessage } = {},
  ): Promise<Result> {
    if (!this.on) return refuse(CLOSED);
    const link = this.links.get(pty) ?? this.relink(pty);
    if (!link || !link.token || gone.aborted || !this.current(link)) return refuse(NOT_LINKED);
    if (!(await this.core.refreshShellForeground(pty, true))) return refuse(CLOSED);
    const session = this.current(link);
    if (!session || gone.aborted) return refuse(CLOSED);
    if (this.messages.closing) return refuse(CLOSING);
    // Its run may have been recorded only after it was linked.
    this.keep(session, true);
    const text = this.clean(raw);
    if (!text) return refuse(UNFIT);
    // The older one is let go of only once nothing refuses this one any more.
    const { instead } = more;
    const replace = () => instead && this.takeBack(instead, "You replaced this question.");
    if (kind === "status") {
      replace();
      return this.report(link, session, text);
    }

    const open = this.messages.askedViby().filter((question) => question.id !== instead?.id);
    const mine = open.filter((question) => question.from?.ptyId === pty);
    // The same words again: it waits again for the question it has open, or takes the answer that is on its way.
    const again = mine.find((question) => question.text === text);
    const answered = again ? null : this.messages.answerOnItsWay(pty, text, more.hold !== false);
    if (answered) {
      replace();
      return { ok: true, ...answered, ...(answered.reply ? {} : { timedOut: true, note: ON_ITS_WAY }) };
    }
    const most = this.core.store.readSettings().agentTalk.maxMessages;
    if (!again && mine.length >= MOST_EACH) return refuse(`You have ${mine.length} questions open with Viby. Their answers come to you as messages. Take one back first: vibeforge inbox withdraw ${mine[0].id}`);
    if (!again && atLimit(link.questions - MOST_EACH, most)) return refuse(`You have asked Viby ${link.questions} questions since a person last stepped in. Carry on without an answer to this one, or ask the person in your own terminal.`);
    if (!again && open.length >= MOST) return refuse("Viby has too many open questions. Try again later.");
    const question = again ?? this.messages.askViby(pty, more.blocker ? "blocker" : "question", text);
    if (!question) return refuse(CLOSED);
    replace();
    if (!again) {
      link.latest = this.hooks.post(session, "question", text, { question: question.id }).id;
      this.consider(question, link);
    }
    const stillOpen = (note = STAYS_OPEN): Result => ({ ok: true, id: question.id, timedOut: true, note });
    if (more.hold === false) {
      this.hooks.save();
      return stillOpen();
    }
    const work = this.workOn(question.id);
    // A command that waited for it before has gone, or this one takes its place.
    work.complete?.(stillOpen());
    return new Promise<Result>((resolve) => {
      const ms = Math.max(1000, Math.min(timeoutMs ?? WAIT_MS, WAIT_MOST_MS));
      const timer = setTimeout(() => complete(stillOpen()), ms);
      timer.unref();
      const left = () => complete(stillOpen());
      const complete = (result: Result) => {
        if (work.complete !== complete) return;
        work.complete = undefined;
        clearTimeout(timer);
        gone.removeEventListener("abort", left);
        resolve(result);
        this.core.emit("live");
      };
      work.complete = complete;
      gone.addEventListener("abort", left, { once: true });
      if (gone.aborted) left();
      this.hooks.save();
    });
  }

  /** `vibeforge tell viby "…"`: a question, like `viby ask` without waiting for it, or a report. */
  async told({ fromPty, text, kind, replace, wait, timeoutMs, gone }: TellInput): Promise<TellResult> {
    if (!fromPty) return refuse("Only a CLI in a VibeForge terminal can write to Viby.");
    const old = replace === undefined ? null : this.messages.askedViby().findLast((question) => question.from?.ptyId === fromPty && (!replace || question.id === messageId(replace)));
    if (replace !== undefined && !old) return refuse(`You have no ${replace ? `question ${replace}` : "question"} open with Viby to replace. Send this one without --replace.`);
    const asks = wait || kind === "question" || kind === "blocker" || (!kind && asksSomething(text));
    const result = await this.receive(fromPty, asks ? "ask" : "status", text, timeoutMs, gone ?? new AbortController().signal, { hold: Boolean(wait), blocker: kind === "blocker", ...(old ? { instead: old } : {}) });
    if (!result.ok) return result;
    const { id = "", reply = null, by, note } = result;
    return {
      ok: true,
      to: "viby",
      id,
      delivered: "sent",
      ...(old ? { instead: old.id } : {}),
      ...(wait ? { reply, ...(reply ? {} : { timedOut: true }) } : {}),
      ...(by ? { by } : {}),
      ...(note ? { note } : {}),
    };
  }

  /** The CLI that asked takes its question back, so nobody works on it any more. */
  takeBack(question: InboxMessage, why = "You took this question back."): void {
    this.messages.closeQuestion(question.id);
    this.finish(question.id, refuse(why));
  }

  private report(link: Link, session: LiveSession, text: string): Result {
    // Past the limit the newest one takes the place of the last, so a long night doesn't bury the rest.
    const full = atLimit(link.reports, this.core.store.readSettings().agentTalk.maxMessages);
    const card = this.hooks.post(session, "status", text, { instead: full ? link.report?.card : undefined }).id;
    link.reports += 1;
    link.report = { text, at: this.core.now().getTime(), card };
    link.latest = card;
    this.remember(link, "Status", text);
    this.hooks.save();
    return { ok: true };
  }

  private remember(link: Link, role: string, text: string): void {
    link.history = [...link.history, `${role}: ${text}`].slice(-6);
  }

  private workOn(id: string): Work {
    const known = this.work.get(id);
    if (known) return known;
    const work: Work = {};
    this.work.set(id, work);
    return work;
  }

  /** A new question: Viby answers it by itself where a person allowed that, and otherwise the person hears of it. */
  private consider(question: InboxMessage, link: Link): void {
    if (this.tryOpenLocalBrowser(question, link)) return;
    if (this.hooks.watched(question, link.pty)) return;
    link.questions += 1;
    if (!link.auto || !this.answerItself(question, link)) this.hooks.needed(question);
  }

  /**
   * When a linked CLI asks Viby to open a local dev/preview URL in the built-in browser and
   * Viby isn't in Ask-for-everything mode (or watches/auto-replies to that CLI), open the loopback
   * URL right away and answer the CLI instead of leaving it stalled on "Waits for Viby".
   */
  private tryOpenLocalBrowser(question: InboxMessage, link: Link): boolean {
    if (!this.hooks.openLocalUrl || asksLeave(question.text)) return false;
    if (!/\b(?:open|show|launch)\b[\s\S]*\b(?:browser|dock|preview)\b/i.test(question.text)) return false;
    const allUrls = [...question.text.matchAll(/https?:\/\/[^\s<>"{}|\\^`]+/gi)].map((m) => m[0].replace(/[),.;:!?]+$/g, ""));
    const localUrls = extractLoopbackUrls(question.text);
    if (!localUrls.length || localUrls.length !== new Set(allUrls).size) return false;
    const allowed = Boolean(link.auto || this.hooks.watched(question, link.pty) || this.core.store.readSettings().orchestrator.mode !== "plan");
    if (!allowed) return false;
    const url = localUrls[0];
    if (!this.hooks.openLocalUrl(url, link.pty)) return false;
    void this.send(question.id, `Opened ${url} in VibeForge Browser.`, "viby");
    return true;
  }

  /** How often Viby may answer this CLI by itself, once it has done so that often. */
  private limitOf(link: Link): number | undefined {
    const most = this.core.store.readSettings().agentTalk.maxMessages;
    return most !== UNLIMITED && atLimit(link.turns, most) ? most : undefined;
  }

  /** Viby sets about answering this by itself, unless it has done that as often as the person lets it: then it waits for them. */
  private answerItself(question: InboxMessage, link: Link): boolean {
    const limited = this.limitOf(link);
    this.workOn(question.id).limited = limited;
    if (limited) return false;
    link.turns += 1;
    this.think(question, true);
    return true;
  }

  /**
   * Settings allow another number of messages now. A question that only the old number kept from
   * Viby is its to answer again, where a person still lets it; one that Viby left to them, or that
   * they had a draft made for, stays theirs.
   */
  limitChanged(): void {
    let changed = false;
    for (const question of this.messages.askedViby()) {
      const work = this.work.get(question.id);
      const link = this.links.get(question.from?.ptyId ?? "");
      if (!work?.limited || !link?.auto || !this.current(link)) continue;
      work.limited = this.limitOf(link);
      changed = true;
      const theirs = work.controller || work.draft || work.passed || work.failed || this.hooks.watched(question, link.pty);
      if (!work.limited && !theirs) this.answerItself(question, link);
    }
    if (changed) this.hooks.save();
  }

  // ---------------------------------------------------------------- answering

  /** No automatic call to a planner until a person opts this specific CLI in. A draft may only answer the question it was made for. */
  private think(question: InboxMessage, automatic = false): void {
    const link = this.links.get(question.from?.ptyId ?? "");
    const work = this.workOn(question.id);
    if (!link || work.controller) return;
    const planner = this.hooks.planner();
    if (!planner || (automatic && planner !== link.auto)) {
      link.auto = undefined;
      work.failed = true;
      this.hooks.save();
      if (automatic) this.hooks.needed(question);
      return;
    }
    const controller = new AbortController();
    Object.assign(work, { controller, alone: automatic, failed: false, passed: undefined });
    this.hooks.save();
    this.core.emit("working");
    const ask: CrewAsk = {
      question,
      ptyId: link.pty,
      assignment: this.clean(link.assignment) ?? "",
      recent: link.history.filter((line) => this.clean(line)),
    };
    const over = () => controller.signal.aborted || !this.isOpen(question.id);
    // Whether a person still lets this planner answer by itself is looked at again right before it does.
    const may = () => !controller.signal.aborted && this.links.get(link.pty)?.auto === this.hooks.planner() && this.core.store.readSettings().orchestrator.mode !== "plan";
    void this.hooks
      .think(ask, controller.signal, planner)
      .catch(() => null)
      .then(async (thought) => {
        if (over()) return;
        const draft = thought && "say" in thought ? this.clean(oneLine(thought.say)) : null;
        if (automatic && draft && !needsPerson(draft, question.text) && !asksLeave(question.text) && (await this.send(question.id, draft, "viby", may))) return;
        if (over()) return;
        work.controller = undefined;
        work.draft = draft ?? undefined;
        work.passed = thought && "person" in thought ? (this.clean(oneLine(thought.person)) ?? undefined) : undefined;
        work.failed = !draft && !work.passed;
        this.hooks.save();
        this.core.emit("working");
        if (automatic) this.hooks.needed(question, work.passed);
      });
  }

  /** An answer from the person's conversation with Viby, or Viby's own on a watch, which is their leave for it. Throws when it can't go out. */
  async answer(id: string, text: string, by: "person" | "viby"): Promise<void> {
    const answer = oneLine(text);
    if (!this.clean(answer)) throw new Error("That answer can't be sent. Keep it short, without secrets or protected paths.");
    if (!(await this.send(id, answer, by))) throw new Error("That question isn't open any more.");
  }

  private async send(id: string, raw: string, by: "person" | "viby", may: () => boolean = () => true): Promise<boolean> {
    const text = this.clean(raw);
    const pty = this.messages.message(id)?.from?.ptyId;
    // Another CLI may run in its terminal by now: its questions close with that.
    if (pty) await this.core.refreshShellForeground(pty, true);
    if (!text || !may() || !this.on || !this.messages.askedViby().some((question) => question.id === id)) return false;
    const link = this.links.get(pty ?? "");
    const work = this.work.get(id);
    const question = this.messages.message(id);
    if (!question || !this.messages.answerFor(id, by, text, Boolean(work?.complete))) return false;
    const card = this.hooks.card(id)?.note;
    if (card) card.answer = { by, text };
    if (link) {
      this.remember(link, "Question", question.text);
      this.remember(link, by === "person" ? "Person" : "Viby", text);
      if (by === "person") this.steppedIn(link);
    }
    this.finish(id, { ok: true, id, by, reply: asSaid(text) });
    this.hooks.save();
    return true;
  }

  /** An answer that isn't where its card says it is: nothing shows that it arrived ("unsure"), or it never went in ("unsent"). */
  astray(id: string, how: "unsure" | "unsent"): void {
    this.hooks.change(({ note }) => {
      if (note?.question !== id || !note.answer) return false;
      note.answer = { ...note.answer, lost: how };
      return true;
    });
  }

  /** Nothing more goes on about this question; a command that still waits for it gets `result`. */
  private finish(id: string, result: Result): void {
    const work = this.work.get(id);
    if (!work) return;
    this.work.delete(id);
    work.controller?.abort();
    work.complete?.(result);
  }

  /** What a person does on a card or directly on a live session. `id` is the question's, the card's, or (for "auto"/"pause") a live `ptyId`. */
  async respond(id: string, action: Action, text?: string): Promise<boolean> {
    if (!id || typeof id !== "string" || !this.on || this.messages.closing) return false;
    const question = this.messages.askedViby().find((item) => item.id === id);
    // Its question may have been answered while the person was on the way to a button of its card.
    const asker = this.messages.message(id)?.from?.ptyId;
    const link = asker ? this.links.get(asker) : [...this.links.values()].find((item) => item.latest === id);
    const linked = link && this.current(link) ? link : null;
    if ((action === "auto" || action === "pause") && !linked && !question && this.core.live.has(id)) {
      return this.setAutoReply(id, action === "auto").ok;
    }
    if (!question && !linked) return false;
    const work = question ? this.workOn(question.id) : null;
    switch (action) {
      case "send":
        return Boolean(question && (await this.send(question.id, text ?? "", "person")));
      case "dismiss":
        if (!question) return false;
        this.messages.closeQuestion(question.id, work?.complete ? undefined : "The person closed it without an answer.");
        this.finish(question.id, refuse("The person closed the question without an answer."));
        if (linked) this.steppedIn(linked);
        this.hooks.save();
        return true;
      case "pause":
        if (!linked) return false;
        return this.setAutoReply(linked.pty, false).ok;
      case "auto": {
        if (!linked) return false;
        return this.setAutoReply(linked.pty, true).ok;
      }
      case "draft":
        if (!question || !linked || work?.controller) return false;
        this.think(question);
        return true;
      default:
        return false;
    }
  }

  /** Ends what Viby is thinking of, for one terminal or for all. The questions stay open. */
  private stopThinking(pty?: string): void {
    for (const [id, work] of this.work) {
      if (!work.controller || (pty && this.messages.message(id)?.from?.ptyId !== pty)) continue;
      work.controller.abort();
      work.controller = undefined;
      this.core.emit("working");
    }
  }

  // ---------------------------------------------------------------- what else happens

  personTyped(pty: string): void {
    const link = this.links.get(pty);
    if (link) this.steppedIn(link);
  }

  /** A person has to do with this CLI again: what it may write, and Viby answer by itself, counts from here. */
  private steppedIn(link: Link): void {
    link.reports = link.questions = link.turns = 0;
  }

  /** `by` wants this CLI now: its commands that wait for an answer let go of its turn, so that it can read what came. */
  letGo(pty: string, by: string): void {
    for (const [id, work] of this.work) {
      if (this.messages.message(id)?.from?.ptyId !== pty) continue;
      work.complete?.({ ok: true, id, timedOut: true, note: `${by} wrote to you, so this stopped waiting. ${STAYS_OPEN}` });
    }
  }

  /** Whether the command that asked this still waits for the answer. */
  waitsFor(id: string): boolean {
    return Boolean(this.work.get(id)?.complete);
  }

  /** Whether Viby sees to this question by itself now, without the person. */
  answers(id: string): boolean {
    const work = this.work.get(id);
    const question = this.messages.message(id);
    return Boolean(work?.controller && work.alone) || Boolean(question?.from?.ptyId && isOpen(question) && this.hooks.watched(question, question.from.ptyId));
  }

  /** Viby, on watch, leaves a question to the person: with what it would answer, or what they have to decide. */
  leave(id: string, { draft, passed }: { draft?: string; passed?: string } = {}): void {
    if (!this.isOpen(id)) return;
    const work = this.workOn(id);
    if (draft && !work.draft) work.draft = this.clean(oneLine(draft)) ?? undefined;
    if (passed) work.passed = this.clean(oneLine(passed)) ?? undefined;
    this.hooks.save();
    this.core.emit("working");
  }

  /** Commands that wait for a question nobody can answer any more end. */
  private sweep(): void {
    this.messages.askedViby();
    for (const id of [...this.work.keys()]) if (!this.isOpen(id)) this.finish(id, refuse(CLOSED));
  }

  /** A person pressed Stop: this CLI may write to Viby again once Viby writes to it. */
  stop(pty: string): void {
    const session = this.core.live.get(pty);
    if (session) {
      this.keep(session, false);
      this.rememberAuto(session, null);
    }
    this.disconnect(pty);
  }

  /** The CLI in this terminal is gone, or is to have nothing more to do with Viby. */
  disconnect(pty: string): void {
    const link = this.links.get(pty);
    this.links.delete(pty);
    for (const question of this.messages.askedViby()) if (question.from?.ptyId === pty) this.messages.closeQuestion(question.id);
    this.sweep();
    if (link?.latest) this.core.emit("orchestrator");
  }

  /** Another CLI may run in this terminal now. */
  recheck(pty: string): void {
    const link = this.links.get(pty);
    if (link && !this.current(link)) this.disconnect(pty);
  }

  /** Viby answers nobody by itself any more, until a person allows it again. Questions stay open, and who is linked stays linked. */
  endAuto(): void {
    // A draft that the person asked for is no news to them.
    const alone = [...this.work].filter(([, work]) => work.controller && work.alone).map(([id]) => this.messages.message(id));
    const were = [...this.links.values()].some((link) => link.auto) || Object.keys(this.autoRuns).length > 0;
    for (const link of this.links.values()) link.auto = undefined;
    if (Object.keys(this.autoRuns).length > 0) {
      this.autoRuns = {};
      this.saveAutoRuns();
    }
    this.stopThinking();
    // It was about to answer these: now they wait for the person.
    for (const question of alone) if (question && isOpen(question)) this.hooks.needed(question);
    if (were || alone.length) this.core.emit("orchestrator");
  }

  /** CLIs may not write to Viby any more (Settings): every link and question ends, and those who wait for an answer hear so. */
  reset(): void {
    for (const { id } of this.messages.askedViby()) {
      const waits = this.waitsFor(id);
      this.messages.closeQuestion(id, waits ? undefined : TURNED_OFF);
      this.finish(id, refuse(TURNED_OFF));
    }
    this.links.clear();
    if (Object.keys(this.autoRuns).length > 0) {
      this.autoRuns = {};
      this.saveAutoRuns();
    }
    this.sweep();
    this.core.emit("orchestrator");
  }

  /** What a person allowed doesn't go on behind a locked screen. */
  setLocked(locked: boolean): void {
    this.locked = locked;
    if (locked) this.endAuto();
  }

  /** VibeForge closes. The questions are kept for the next start (Inbox). */
  close(): void {
    this.closed = true;
    this.stopThinking();
    for (const [id, work] of [...this.work]) work.complete?.({ ok: true, id, timedOut: true, note: STAYS_OPEN });
    this.work.clear();
    this.links.clear();
  }
}
