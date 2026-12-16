import type { TalkAnswers } from "../control.js";
import { isCodingCli } from "../checkout.js";
import { textTouchesProtectedPath } from "../protected-paths.js";
import type { LiveSession } from "../types.js";
import { containsSecret } from "../../shared/secret-scrub.js";
import { looksLikeSecret, memoryLineFlags } from "../../shared/memory.js";
import type { MaestroNote, OrchestratorTurn } from "../../shared/orchestrator.js";
import type { ServiceCore } from "./core.js";

type Result = TalkAnswers["viby"];
type Action = "draft" | "send" | "dismiss" | "auto" | "pause";
type CrewNote = MaestroNote & { kind: "status" | "question" };

interface Link {
  pty: string;
  token: string;
  session: string;
  thread: string;
  assignment: string;
  history: string[];
  count: number;
  auto?: string;
  latest?: string;
  waiting?: {
    note: CrewNote;
    complete: (answer: Result) => void;
    controller?: AbortController;
    draft?: string;
    failed?: boolean;
  };
}

interface Hooks {
  thread: () => string;
  stopped: (pty: string) => boolean;
  post: (session: LiveSession, kind: CrewNote["kind"], body: string) => { id: string; note: CrewNote };
  save: () => void;
  planner: () => string;
  draft: (text: string, signal: AbortSignal, planner: string) => Promise<string | null>;
}

function identity(s: LiveSession): string {
  return JSON.stringify([s.startedAt, s.workspaceId, s.kind === "run" ? s.runId : [s.programEngineId, s.cliSince, s.programCwd]]);
}

const refuse = (error: string): Result => ({ ok: false, error });
const flagged = (value: string) => memoryLineFlags(value).length || /\b(?:approv(?:al|e|ed)|permission|deploy|publish|sudo|git push)\b/i.test(value);
const CLOSED = "This Viby conversation is no longer accepting messages from this CLI.";

/** The only return path is the authenticated socket that asked. No prompt injection into
 * a terminal, no delivery by name, and no saved conversation can restore a live link. */
export class CrewChannel {
  private readonly links = new Map<string, Link>();
  private locked = false;
  private closed = false;

  constructor(private readonly core: ServiceCore, private readonly hooks: Hooks) {}

  private clean(raw: string): string | null {
    if (typeof raw !== "string" || raw.length > 1200 || /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/u.test(raw.trim())) return null;
    const text = raw.trim();
    if (!text || looksLikeSecret(text) || containsSecret(text) || textTouchesProtectedPath(text, this.core.store.readSettings().security.protectedPaths)) return null;
    for (const token of this.core.ptyTokens.values()) if (token && text.includes(token)) return null;
    return text;
  }

  /** Bind only after a launch or actual message delivery, never from a claimed handle. */
  connect(pty: string, thread: string, assignment: string): void {
    const session = this.core.live.get(pty);
    const token = this.core.ptyTokens.get(pty);
    const { agentTalk, security } = this.core.store.readSettings();
    if (!agentTalk.on || security.controlSocketPolicy !== "full" || this.hooks.stopped(pty)) return;
    if (this.closed || this.locked || !session || !token || !isCodingCli(session) || thread !== this.hooks.thread()) return;
    this.disconnect(pty);
    this.links.set(pty, {
      pty, token, thread, session: identity(session), assignment: this.clean(assignment) ?? "",
      count: 0, history: [],
    });
  }

  private current(link: Link): LiveSession | null {
    const s = this.core.live.get(link.pty);
    const settings = this.core.store.readSettings();
    if (this.closed || this.locked || !settings.agentTalk.on || settings.security.controlSocketPolicy !== "full" ||
        this.links.get(link.pty) !== link || this.hooks.stopped(link.pty) || link.thread !== this.hooks.thread() ||
        this.core.ptyTokens.get(link.pty) !== link.token || !s || !isCodingCli(s) || identity(s) !== link.session) return null;
    return s;
  }

  private forgetCard(turn: OrchestratorTurn): void {
    const link = turn.note && this.links.get(turn.note.ptyId);
    if (link?.latest === turn.id) {
      link.latest = undefined;
      link.auto = undefined;
    }
  }

  /** Keep open questions addressable even while other CLIs send updates. */
  trim(turns: OrchestratorTurn[], limit: number): void {
    const reports = turns.filter(t => t.note?.kind === "status" || t.note?.kind === "question");
    if (reports.length <= 40 && turns.length <= limit) return;
    const pending = new Set([...this.links.values()].filter(l => l.waiting).map(l => l.latest));
    for (const t of reports.filter(t => !pending.has(t.id)).slice(0, Math.max(0, reports.length - 40))) {
      this.forgetCard(t);
      turns.splice(turns.indexOf(t), 1);
    }
    while (turns.length > limit) {
      const index = turns.findIndex(t => !pending.has(t.id) && t.plan !== "running" && t.plan !== "waiting");
      this.forgetCard(turns.splice(Math.max(0, index), 1)[0]);
    }
  }

  /** Only the most recent card can control a link. Socket state never goes to disk. */
  visible(turn: OrchestratorTurn, canDraft: () => boolean): OrchestratorTurn {
    const note = turn.note;
    if (!note || (note.kind !== "question" && note.kind !== "status")) return turn;
    const link = this.links.get(note.ptyId);
    if (!link || link.latest !== turn.id || !this.current(link)) return turn;
    const w = link.waiting;
    const crew = {
      id: turn.id, auto: !!link.auto, canDraft: canDraft(), pending: Boolean(w), drafting: Boolean(w?.controller), draft: w?.draft, failed: w?.failed,
      review: this.core.store.readSettings().orchestrator.mode === "plan",
    };
    return { ...turn, note: { ...note, crew } };
  }

  async receive(pty: string, kind: "status" | "ask", raw: string, timeoutMs: number | undefined, gone: AbortSignal): Promise<Result> {
    const link = this.links.get(pty);
    if (!link || gone.aborted || !this.current(link) || !(await this.core.refreshShellForeground(pty, true))) return refuse(CLOSED);
    const session = this.current(link);
    if (!session || gone.aborted) return refuse(CLOSED);
    const text = this.clean(raw);
    if (!text) return refuse("Use one short line without secrets, hidden characters or protected paths.");
    if (link.waiting) return refuse("This CLI already has a question waiting for Viby.");
    if (link.count >= this.core.store.readSettings().agentTalk.maxMessages) return refuse("Viby's message limit was reached. Wait for a person to send a message.");
    if (kind === "ask" && [...this.links.values()].filter(l => l.waiting).length >= 8) return refuse("Viby has too many open questions. Try again later.");
    link.count++;
    const { id, note } = this.hooks.post(session, kind === "ask" ? "question" : "status", text);
    link.latest = id;
    if (kind === "status") {
      this.remember(link, "Status", text);
      this.hooks.save();
      return { ok: true };
    }
    return new Promise<Result>((resolve) => {
      const stop = () => complete(refuse(CLOSED));
      const ms = Math.max(1000, Math.min(timeoutMs ?? 120_000, 540_000));
      const timer = setTimeout(() => complete(refuse("Timed out waiting for a reply from Viby.")), ms);
      timer.unref();
      const complete = (answer: Result) => {
        const w = link.waiting;
        if (w?.complete !== complete) return;
        clearTimeout(timer);
        gone.removeEventListener("abort", stop);
        link.waiting = undefined;
        w.controller?.abort();
        if (answer.ok && answer.reply && answer.by) {
          note.answer = { text: answer.reply, by: answer.by };
          this.remember(link, "Question", text);
          this.remember(link, answer.by === "person" ? "Person" : "Viby", answer.reply);
        }
        resolve(answer);
        this.hooks.save();
      };
      link.waiting = { note, complete };
      gone.addEventListener("abort", stop, { once: true });
      if (gone.aborted) stop();
      else if (link.auto) this.startDraft(link, true);
      else this.hooks.save();
    });
  }

  private remember(link: Link, role: string, text: string): void {
    link.history = [...link.history, role + ": " + text].slice(-6);
  }

  /** No automatic call to a planner until a person opts this specific CLI in.
   * A draft may only answer the socket that requested it, even if the CLI asks again. */
  private startDraft(link: Link, automatic = false): void {
    const w = link.waiting;
    if (!w || w.controller) return;
    const planner = this.hooks.planner();
    if (!planner || (automatic && planner !== link.auto)) {
      link.auto = undefined;
      w.failed = true;
      this.hooks.save();
      return;
    }
    const review = this.core.store.readSettings().orchestrator.mode === "plan";
    const controller = new AbortController();
    w.controller = controller;
    w.failed = false;
    const text = JSON.stringify({
      assignment: this.clean(link.assignment) ?? "",
      recent: link.history.filter(line => this.clean(line)),
      question: w.note.reply,
    });
    this.hooks.save();
    void this.hooks.draft(text, controller.signal, planner).catch(() => null).then(async result => {
      if (controller.signal.aborted || link.waiting !== w) return;
      const draft = result && this.clean(result);
      if (automatic && draft && !review && !flagged(draft) && !flagged(w.note.reply ?? "")) {
        if (await this.send(link, draft, "viby", controller.signal)) return;
      }
      if (controller.signal.aborted || link.waiting !== w) return;
      w.controller = undefined;
      w.draft = draft || undefined;
      w.failed = !draft;
      this.hooks.save();
    });
  }

  private async send(link: Link, raw: string, by: "person" | "viby", signal?: AbortSignal): Promise<boolean> {
    const w = link.waiting;
    const text = this.clean(raw);
    if (!w || !text || !(await this.core.refreshShellForeground(link.pty, true))) return false;
    if (link.waiting !== w || signal?.aborted || !this.current(link)) return false;
    if (by === "viby" && (!link.auto || link.auto !== this.hooks.planner() || this.core.store.readSettings().orchestrator.mode === "plan")) return false;
    if (by === "person") link.count = 0;
    w.complete({ ok: true, by, reply: text });
    return true;
  }

  async respond(id: string, action: Action, text?: string): Promise<boolean> {
    if (!id || typeof id !== "string") return false;
    const link = [...this.links.values()].find(l => l.latest === id);
    if (!link || !this.current(link)) return false;
    const w = link.waiting;
    switch (action) {
      case "send": return this.send(link, text ?? "", "person");
      case "dismiss":
        if (!w) return false;
        w.complete(refuse("The question was dismissed in Viby."));
        return true;
      case "pause":
        link.auto = undefined;
        w?.controller?.abort();
        if (w) w.controller = undefined;
        this.hooks.save();
        return true;
      case "auto":
        link.auto = this.hooks.planner();
        if (!link.auto) return false;
        if (!w || w.draft || w.controller) this.hooks.save();
        else this.startDraft(link, true);
        return true;
      case "draft":
        if (!w || w.controller) return false;
        this.startDraft(link);
        return true;
      default: return false;
    }
  }

  personTyped(pty: string): void {
    const link = this.links.get(pty);
    if (link) link.count = 0;
  }

  disconnect(pty: string): void {
    const link = this.links.get(pty);
    if (!link) return;
    this.links.delete(pty);
    link.waiting?.complete(refuse(CLOSED));
    if (link.latest) this.core.emit("orchestrator");
  }

  recheck(pty: string): void {
    const link = this.links.get(pty);
    if (link && !this.current(link)) this.disconnect(pty);
  }

  reset(): void {
    for (const pty of this.links.keys()) this.disconnect(pty);
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    if (locked) this.reset();
  }

  close(): void {
    this.closed = true;
    this.reset();
    this.links.clear();
  }
}
