import { backgroundWork, readInputBox } from "../../shared/input-box.js";
import { launchKind, type LaunchKind } from "../../shared/launch-options.js";
import { isSignInLine, openPrompt } from "../../shared/orchestrator-intel.js";
import { promptWords, readPromptMenu } from "../../shared/prompt-menu.js";
import type { TerminalLook } from "../../shared/terminal-look.js";
import { doing, type Doing, type Seen, type Wait } from "../../shared/waits.js";
import { cliIn, isCodingCli } from "../checkout.js";
import { withoutClocks } from "../doing-text.js";
import type { LiveSession, RunMeta } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { Roster } from "./messages-who.js";

/** A CLI at work, or with commands still running, is looked at again this often. */
const LOOK_MS = 60_000;
/** A longer gap than this between two looks: the computer slept, and so did the CLI. */
const SLEPT_MS = 5 * LOOK_MS;
/** Drawing its first screen takes a CLI less than this. Whatever kept it busy for longer was a turn. */
const BOOT_MOST_MS = 30_000;

/** One that does this isn't in a turn, and nothing it started is known to run. */
const AT_REST: ReadonlySet<Doing> = new Set(["ready", "finished", "waiting", "needsYou"]);

/** What a coding CLI is doing, as of the last look at it. */
export interface CliState {
  doing: Doing;
  /** When it came to be doing that (ms). For `stuck`, when anything last came of its turn. */
  since: number;
  /** The approval, the question or the menu open on its screen. */
  prompt: string | null;
  /** How many commands it started still run, as far as it says. */
  background: number;
  /** It has had no turn since it was opened: what it has finished, it finished in the session it goes on with. */
  fresh: boolean;
}

interface Entry extends CliState {
  /** Which CLI this is about: another one in the same terminal starts afresh (see cliIn). */
  cli: string;
  /** When its turn began and when anything last came of it (ms), while it is in one. */
  began: number | null;
  progressAt: number;
  lookedAt: number;
  /** A person sent it a line, or it said itself that it works: what keeps it busy is a turn. */
  given: boolean;
  /** It has had a turn, here or in the session it goes on with. */
  worked: boolean;
  /** It went quiet, and its screen hasn't been looked at since. */
  unseen: boolean;
  /** Its screen at the last look, without clocks and spinners. */
  screen: string;
  /** An interactive prompt menu stands in place of its input box. */
  hasMenu: boolean;
}

interface Hooks {
  /** The questions that are open, between them and to Viby. */
  waits: () => readonly Wait[];
  /** When this run's own log was last written to (ms), when that is known. */
  wroteAt: (runId: string) => number | null;
  /** A terminal's screen from below the last message VibeForge typed there (Delivery.belowMessages). */
  belowMessages: (ptyId: string, screen: string) => string;
  /** Whether a message went into this terminal since then (ms). */
  wroteTo: (ptyId: string, since: number) => boolean;
  /** A CLI does something else now. */
  changed: (ptyId: string, now: CliState, before: Doing) => void;
}

/**
 * What every coding CLI is doing, kept up to date from what costs nothing: whether its screen
 * moves, what it says about itself, the end of its screen, and when it last wrote to its log. The
 * pane, `vibeforge who`, Viby and a watch all read it here, so they say the same.
 */
export class Doings {
  private readonly entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | null = null;
  private shut = false;

  constructor(
    private readonly core: ServiceCore,
    private readonly roster: Roster,
    private readonly hooks: Hooks,
  ) {}

  close(): void {
    this.shut = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private nowMs(): number {
    return this.core.now().getTime();
  }

  /** What the CLI in this terminal is doing; null when there is none. */
  of(ptyId: string, waits: readonly Wait[] = this.hooks.waits()): CliState | null {
    const session = this.core.live.get(ptyId);
    if (!session || !isCodingCli(session)) return null;
    const entry = this.entry(session);
    this.settle(session, entry, waits);
    return entry;
  }

  /** Something changed in this terminal: it went busy or quiet, or said something about itself. */
  noticed(ptyId: string): void {
    void this.look([ptyId]);
  }

  /** A person sent a line in this terminal. */
  given(ptyId: string): void {
    const session = this.core.live.get(ptyId);
    if (!session || !isCodingCli(session)) return;
    const entry = this.entry(session);
    // The answer to what it asks as it opens (whether it may trust the folder) gives it nothing to do.
    if (entry.doing !== "needsYou") entry.given = true;
  }

  /** Looks at these terminals now, or at every CLI. */
  async look(ptyIds?: readonly string[]): Promise<void> {
    if (this.shut) return;
    const sessions = [...this.core.live.values()].filter((session) => isCodingCli(session) && (!ptyIds || ptyIds.includes(session.ptyId)));
    await Promise.all(sessions.map((session) => this.lookAt(session)));
    for (const ptyId of this.entries.keys()) if (!this.core.live.has(ptyId)) this.entries.delete(ptyId);
    this.plan();
  }

  /** Runs only while one of them is at something that can change without a sign. */
  private plan(): void {
    const changing = () => [...this.entries].filter(([, entry]) => entry.began !== null || entry.doing === "background" || entry.doing === "needsYou").map(([ptyId]) => ptyId);
    const needed = !this.shut && changing().length > 0;
    if (needed && !this.timer) {
      this.timer = setInterval(() => void this.look(changing()), LOOK_MS);
      this.timer.unref();
    } else if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private entry(session: LiveSession): Entry {
    const cli = cliIn(session);
    const known = this.entries.get(session.ptyId);
    if (known?.cli === cli) return known;
    const now = this.nowMs();
    const since = Date.parse(session.cliSince ?? session.startedAt) || now;
    const entry: Entry = { cli, doing: "ready", since, prompt: null, background: 0, began: null, progressAt: now, lookedAt: now, given: false, worked: Boolean(session.quietAt), fresh: !session.quietAt, unseen: false, screen: "", hasMenu: false };
    this.entries.set(session.ptyId, entry);
    return entry;
  }

  private async lookAt(session: LiveSession): Promise<void> {
    const { ptyId, working } = session;
    const { host } = this.core.options;
    const entry = this.entry(session);
    const look = host.look ? await host.look(ptyId).catch(() => null) : null;
    const text = look ? look.rows.join("\n") : ((await host.screen?.(ptyId).catch(() => "")) ?? "");
    const current = this.core.live.get(ptyId);
    if (this.shut || !current || this.entries.get(ptyId) !== entry) return;
    const now = this.nowMs();
    // Nothing could come of its turn while the computer slept.
    if (now - entry.lookedAt > SLEPT_MS) entry.progressAt = Math.min(now, entry.progressAt + (now - entry.lookedAt));
    entry.lookedAt = now;
    const still = withoutClocks(text);
    if (still !== entry.screen) entry.progressAt = now;
    entry.screen = still;
    const wrote = current.runId ? this.hooks.wroteAt(current.runId) : null;
    if (wrote !== null) entry.progressAt = Math.max(entry.progressAt, wrote);
    const engine = this.roster.engineOf(current);
    const kind = engine ? launchKind(engine) : null;
    const foundPrompt = this.promptOn(ptyId, text, look, kind);
    entry.prompt = foundPrompt.prompt;
    entry.hasMenu = foundPrompt.hasMenu;
    entry.background = look && kind ? backgroundWork(kind, look) : 0;
    this.settle(current, entry, this.hooks.waits(), { quiet: !working });
  }

  /** What this screen asks a person. */
  private promptOn(ptyId: string, text: string, look: TerminalLook | null, kind: LaunchKind | null): { prompt: string | null; hasMenu: boolean } {
    const prompt = openPrompt(this.hooks.belowMessages(ptyId, text));
    const box = look && kind ? readInputBox(kind, look) : null;
    // With its input box open it asks nothing: what reads like a prompt above that is how its answer ends. Only a sign-in stands there as well.
    if (box && box.state !== "none" && !(box.state === "other" && box.why === "menu")) {
      return { prompt: prompt && isSignInLine(prompt) ? prompt : null, hasMenu: false };
    }
    const menu = look ? readPromptMenu(look.rows) : null;
    if (menu) return { prompt: prompt ?? promptWords(menu, 140), hasMenu: true };
    return { prompt, hasMenu: false };
  }

  private runOf(session: LiveSession): RunMeta | null {
    return session.runId ? this.core.store.getRun(session.runId) : null;
  }

  /** Whether what just kept it busy was a turn, and not only its first screen being drawn. */
  private hadTurn(session: LiveSession, entry: Entry, now: number): boolean {
    if (entry.given || now - (entry.began ?? now) >= BOOT_MOST_MS) return true;
    // It was opened with something to do.
    if (this.runOf(session)?.prompt) return true;
    // Typed into a shell with something to do: one of its arguments is several words.
    if (this.core.shellArgv.get(session.ptyId)?.slice(1).some((arg) => /\S\s+\S/.test(arg))) return true;
    return this.hooks.wroteTo(session.ptyId, Date.parse(session.cliSince ?? session.startedAt) || 0);
  }

  /** Takes in what is so now, and remembers since when. `look`: its screen was just compared with the last one, and it was quiet as that was read or not. */
  private settle(session: LiveSession, entry: Entry, waits: readonly Wait[], look: { quiet: boolean } | null = null): void {
    const now = this.nowMs();
    const working = Boolean(session.working);
    if (working && entry.began === null) Object.assign(entry, { began: now, progressAt: now, lookedAt: now });
    if (working && session.status?.state === "working") entry.given = true;
    if (!working && entry.began !== null) {
      if (this.hadTurn(session, entry, now)) entry.fresh = false;
      entry.worked ||= !entry.fresh || Boolean(this.runOf(session)?.continuedFrom);
      Object.assign(entry, { began: null, unseen: true });
    }
    if (working || look?.quiet) entry.unseen = false;
    // Whether its turn is over, or an approval is open, only its screen says: a moment more, and it is known.
    if (entry.unseen) return;
    if (!working && !entry.background && session.status?.state === "working") {
      // One at rest that says it works has begun a turn: a moment more, and its screen moves.
      if (AT_REST.has(entry.doing)) return;
      // One that still says so after its turn has at least one command left.
      entry.background = 1;
    }
    const asked = waits.filter((wait) => wait.from === session.ptyId);
    const seen: Seen = {
      working,
      status: session.status ?? null,
      prompt: entry.prompt,
      hasMenu: entry.hasMenu,
      background: entry.background,
      asks: asked.length > 0,
      holds: asked.some((wait) => wait.held),
      worked: entry.worked,
      progressAt: working ? entry.progressAt : null,
    };
    const found = doing(seen, now);
    const { doing: before } = entry;
    // The clock alone doesn't tell: right after the computer slept it would call every CLI at work stuck.
    const next = found === "stuck" && before !== "stuck" && !look ? "working" : found;
    if (next === before) return;
    entry.doing = next;
    const quiet = Date.parse(session.quietAt ?? "") || now;
    entry.since = { working: entry.began ?? now, stuck: entry.progressAt, needsYou: now, waiting: asked[0]?.since ?? now, background: quiet, finished: quiet, ready: entry.since }[next];
    this.hooks.changed(session.ptyId, entry, before);
  }
}
