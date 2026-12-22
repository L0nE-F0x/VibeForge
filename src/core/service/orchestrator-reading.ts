// What Viby has read, and what that lets it do without Go.
//
// Two questions are answered here, both about text a stranger may have written (a web page, a
// search result, a terminal's screen, a file):
// - Which web addresses a fetch may open by itself: ones the person said, and ones that came from
//   outside. Never one Viby wrote first and then got said back to it.
// - Whether a plan is still made from what Viby read, a few messages after it read it.

import { createHash } from "node:crypto";
import type { OrchestratorStep, OrchestratorTurn } from "../../shared/orchestrator.js";
import { isAnswerStep, normalizeTalkAction, normalizeWatchAction } from "../../shared/orchestrator-actions.js";
import { isComputerInputStep, isPersonLedComputerStep, needsPersonsWords, saidExactly } from "../../shared/orchestrator-risk.js";
import { addressesIn, addressWrittenIn, cleanWebUrl, comparableUrl } from "../../shared/web.js";

/** How far back an address counts as read lately (turns: the person's and Viby's). */
const RECENT_TURNS = 12;
/** The most addresses one finding is remembered for on its check, and the longest of them: a check is kept, and shown, for a long time. */
const MAX_SEEN_PER_FINDING = 80;
const MAX_SEEN_LENGTH = 400;

/** What a check keeps of the addresses its finding brought. All of them count in the turn itself. */
function kept(addresses: readonly string[]): string[] {
  return addresses.filter((address) => address.length <= MAX_SEEN_LENGTH).slice(0, MAX_SEEN_PER_FINDING);
}

/** The planner can remember a finding even when an interruption leaves no answer to carry its check. */
export interface ConversationTurn extends OrchestratorTurn {
  /** On the original request until answered. Keep only fingerprints, never the unfinished answer or web text. */
  pendingWeb?: string[];
  /** On a request: the planner was given open messages between CLIs with it. Those are the CLIs' words. */
  toldMessages?: boolean;
}

function fingerprint(address: string): string {
  return createHash("sha256").update(address).digest("base64url");
}

/** Keep fingerprints out of both the desktop and companion transcripts. */
export function visibleTurn(turn: ConversationTurn): OrchestratorTurn {
  if (turn.from !== "you") return turn;
  const { pendingWeb, toldMessages, ...visible } = turn;
  return visible;
}

/** Once a request ages out, its interrupted findings have no further use. */
export function forgetOldWebFindings(turns: readonly ConversationTurn[]): void {
  for (const turn of turns.slice(0, -RECENT_TURNS)) {
    if (turn.pendingWeb) delete turn.pendingWeb;
  }
}

/** Every string in a value, whatever field it is in. */
function stringsIn(value: unknown): string[] {
  const out: string[] = [];
  const walk = (item: unknown) => {
    if (typeof item === "string") out.push(item);
    else if (Array.isArray(item)) item.forEach(walk);
    else if (item && typeof item === "object") Object.values(item).forEach(walk);
  };
  walk(value);
  return out;
}

/**
 * The web addresses a `web` step may open without Go: those in the person's own words, and those
 * that came from outside, lately.
 *
 * - The person's words always count.
 * - What the web itself said counts: a search's results, a page's address, text and links. The
 *   web step hands those over itself (`WebFindings.seen`): the query or address Viby wrote for it,
 *   and VibeForge's own refusals and failures, are never among them.
 * - What a lookup or an inspection read counts too (a terminal, a file, a diff), with one
 *   exception: an address Viby's own side of the conversation had already written (what the
 *   planner said, put in a step, searched for, or was refused). Such an address read back, from
 *   the echo of a query, a folder or branch the planner named, or Viby's own words on the screen,
 *   is still the planner's: it stays unseen until the person says it or the web holds it.
 */
export class SeenAddresses {
  private readonly recent = new Set<string>();
  private readonly interrupted = new Set<string>();
  private readonly turns: readonly ConversationTurn[];
  private readonly writing: string[] = [];
  /** Lazily: every address ever seen in this conversation, and everything Viby's side wrote, lower-case. */
  private ever: Set<string> | null = null;
  private written: string | null = null;

  constructor(said: readonly string[], turns: readonly ConversationTurn[]) {
    this.turns = turns;
    for (const text of said) for (const address of addressesIn(text, Number.POSITIVE_INFINITY)) this.recent.add(address);
    for (const turn of turns.slice(-RECENT_TURNS)) {
      if (turn.from === "you") {
        for (const address of addressesIn(turn.text, Number.POSITIVE_INFINITY)) this.recent.add(address);
        for (const digest of turn.pendingWeb ?? []) this.interrupted.add(digest);
      }
      for (const check of turn.checks ?? []) for (const address of check.seen ?? []) this.recent.add(address);
    }
  }

  /** Whether a page at this address may be opened without Go. */
  has(address: string): boolean {
    const clean = cleanWebUrl(address).url ?? address;
    return this.known(comparableUrl(clean));
  }

  private known(key: string): boolean {
    return this.recent.has(key) || (this.interrupted.size > 0 && this.interrupted.has(fingerprint(key)));
  }

  /** What the planner just answered: its words and its steps, as it wrote them and as they were read. Nothing in it becomes seen by being read back. */
  wrote(...answer: unknown[]): void {
    this.writing.push(...stringsIn(answer));
    this.written = null;
  }

  /** The addresses a web step brought back from the web. All of them count; what comes back is what its check keeps. */
  fromWeb(addresses: readonly string[] | undefined, request?: ConversationTurn): string[] {
    for (const address of addresses ?? []) this.recent.add(address);
    const saved = kept(addresses ?? []);
    if (request && addresses) {
      request.pendingWeb ??= [];
      request.pendingWeb.push(...saved.map(fingerprint));
    }
    return saved;
  }

  /** What a lookup or an inspection read. Its addresses count, but for those Viby's side wrote first. */
  fromReading(details: string): string[] {
    const counted: string[] = [];
    for (const address of addressesIn(details)) {
      if (!this.known(address)) {
        if (!this.everSeen().has(address) && addressWrittenIn(address, this.writtenSoFar())) continue;
        this.recent.add(address);
      }
      counted.push(address);
    }
    return kept(counted);
  }

  private everSeen(): Set<string> {
    if (this.ever) return this.ever;
    const ever = new Set<string>(this.recent);
    for (const turn of this.turns) {
      if (turn.from === "you") for (const address of addressesIn(turn.text, Number.POSITIVE_INFINITY)) ever.add(address);
      for (const check of turn.checks ?? []) for (const address of check.seen ?? []) ever.add(address);
    }
    this.ever = ever;
    return ever;
  }

  /**
   * Everything on Viby's side of the conversation: its words, its steps, and its findings as they
   * stand on the checks (a refusal or a query's echo is only kept there).
   */
  private writtenSoFar(): string {
    if (this.written !== null) return this.written;
    const parts: string[] = [...this.writing];
    for (const turn of this.turns) {
      if (turn.from !== "vibeforge") continue;
      parts.push(turn.text, ...stringsIn(turn.steps ?? []));
      for (const check of turn.checks ?? []) parts.push(check.label, check.summary, check.details);
    }
    this.written = parts.join("\n").toLowerCase();
    return this.written;
  }
}

/**
 * How many of the person's messages after a reading a plan can still count as made from it: all of
 * them in the conversation, for the planner's session keeps what it read for as long as it lasts
 * (M-18). A new conversation starts a new session.
 */
export const READING_LINGERS = Number.POSITIVE_INFINITY;

/** Recent answers, and requests that brought the planner something to read by themselves, before the current message, newest first. */
function lately(turns: readonly ConversationTurn[], messages: number): ConversationTurn[] {
  const out: ConversationTurn[] = [];
  let passed = 0;
  for (let i = turns.length - 2; i >= 0 && passed < messages; i -= 1) {
    if (turns[i].from === "you") passed += 1;
    if (turns[i].from === "vibeforge" || turns[i].pendingWeb || turns[i].toldMessages) out.push(turns[i]);
  }
  return out;
}

/**
 * Whether Viby read something (a screen, a file, a page, a lookup, a window's title or a CLI's words)
 * in answer to one of the person's earlier messages in this conversation.
 */
export function readLately(turns: readonly ConversationTurn[], messages = READING_LINGERS): boolean {
  return lately(turns, messages).some((turn) => Boolean(turn.checks?.length || turn.pendingWeb || turn.toldMessages || turn.fromReading));
}

/**
 * Whether a plan Viby made from what it read was left without the person's Go lately: it still
 * waits, another plan took its place, or it was cancelled.
 */
export function heldBackLately(turns: readonly OrchestratorTurn[], messages = READING_LINGERS): boolean {
  return lately(turns, messages).some(
    (turn) => (turn.plan === "waiting" || turn.plan === "replaced" || turn.plan === "cancelled") && Boolean(turn.steps?.length) && Boolean(turn.checks?.length || turn.fromReading || turn.confirmed === "read"),
  );
}

/** Words that say nothing of which step is meant. */
const PLAIN_WORDS = new Set([
  "that", "this", "these", "those", "there", "here", "them", "they", "then", "than", "what", "which", "where", "when", "with", "from", "into", "onto", "over", "your", "mine", "have", "does", "will",
  "would", "could", "should", "about", "like", "want", "need", "please", "just", "also", "again", "some", "more", "most", "very", "much", "make", "turn", "switch", "change", "mode", "viby",
  "vibeforge", "yeah", "okay", "thanks", "thank", "great", "good", "nice", "cool", "sure", "fine", "perfect", "awesome", "true", "false", "null", "danke", "merci", "gracias", "obrigado", "obrigada",
]);

/** The words of a text that could name a thing: lower-case, camelCase taken apart, four letters or more, not everyday ones. */
function namingWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (word.length >= 4 && !PLAIN_WORDS.has(word)) out.add(word);
  }
  return out;
}

/** Whether a message asks for nothing: a thanks, a yes, an "ok cool". No word in it could name a step. */
export function asksNothing(words: string): boolean {
  return namingWords(words).size === 0;
}

const KIND_VERB_SYNONYMS: Partial<Record<OrchestratorStep["kind"], string>> = {
  start: "open launch",
  tell: "send message",
  computer: "focus click scroll",
};

/**
 * Whether the person's own words name what a step does: one of their words (four letters or more,
 * not an everyday one) is in what says which step it is, or holds a word of it. That is the step's
 * kind (a `settings` step's is its key instead), safe verb synonyms, its action, target, engineId,
 * name, view, and a prompt of one word (a verb like "split-right"); never its free text, which the
 * planner could fill with a word the person happened to say. "turn local mode off" names
 * `settings localmode off`; "thanks" names nothing.
 */
export function namedInWords(step: OrchestratorStep, words: string): boolean {
  // What Viby types, the keys it presses and what it tells a CLI carry what is in them: naming the
  // step ("type it in the terminal", "ask Claude") doesn't make its words the person's (M-18).
  if (isComputerInputStep(step)) return isPersonLedComputerStep(step, words);
  if (tells(step)) return contentInWords(step.prompt, words);
  if (step.kind === "key") return saidExactly(step.prompt, words);
  // "What does the watch say?" names it, and asks for nothing of it.
  if (setsWatch(step)) return watchInWords(step, words);
  const said = namingWords(words);
  if (!said.size) return false;
  const verb = /^[\p{L}-]{1,24}$/u.test(step.prompt.trim()) ? step.prompt : "";
  const of = namingWords(
    [
      step.kind === "settings" ? "" : step.kind,
      KIND_VERB_SYNONYMS[step.kind] ?? "",
      step.action ?? "",
      step.target,
      step.engineId,
      step.name ?? "",
      step.view ?? "",
      verb,
    ].join(" "),
  );
  for (const word of said) {
    for (const mine of of) if (mine === word || mine.includes(word) || word.includes(mine)) return true;
  }
  return false;
}

const WATCH = /\bwatch\b|\bwache\b|\bguardia\b|\bgarde\b|plantão|見守|值守/i;
const TIME = /\d|\b(?:noon|midnight|hours?|tonight|tomorrow|morning|evening)\b/i;

/** Whether a watch begins or changes by the person's words: they name it, or the time that is all it changes. Leave alone always takes a Go, for that reason and no other. */
function watchInWords(step: OrchestratorStep, words: string): boolean {
  const rest = Boolean(step.prompt.trim() || step.agents?.length);
  if (!rest && !step.schedule) return true;
  if (/\?\s*$/.test(words) || !(WATCH.test(words) || (!rest && TIME.test(words)))) return false;
  return !step.prompt.trim() || contentInWords(step.prompt, words);
}

/** What begins a sentence that says yes or no. */
const YES_OR_NO = new Set(["yes", "yeah", "yep", "ok", "okay", "sure", "no", "nope", "ja", "nein", "sí", "si", "oui", "non", "sim", "não"]);

/**
 * Whether what a step tells a CLI comes from the person's words. A CLI is told in sentences the planner
 * may put its own way, so a prose word counts when the person said it (or a form of it) and short or
 * everyday words don't count at all; anything with a symbol in it (a flag, a path, a pipe, a URL) must
 * be exactly as they said it, case and spacing aside. So must a yes or a no it begins with, and all of
 * it when it names nothing ("Go on."): there is no other word to tell whose it is.
 */
function contentInWords(content: string, words: string): boolean {
  const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const heard = fold(words);
  const said = namingWords(words);
  const tokens = fold(content).split(" ").map((token) => token.replace(/^[("'“‘[]+|[)"'”’\].,!?:;]+$/gu, "")).filter(Boolean);
  if (!tokens.length) return false;
  const nameless = asksNothing(content);
  return tokens.every((token, at) => {
    if (!/^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*$/u.test(token)) return heard.includes(token);
    const own = namingWords(token);
    if (!own.size) return (!nameless && !(at === 0 && YES_OR_NO.has(token))) || saidExactly(token, words);
    for (const mine of own) {
      let found = false;
      for (const word of said) if (mine === word || mine.includes(word) || word.includes(mine)) found = true;
      if (!found) return false;
    }
    return true;
  });
}

/**
 * Whether a plan with no reading of its own is still made from what Viby read (decision D1). What
 * it read stays in the planner's mind after the turn it read it in, so a step it led to can come
 * back later, reworded. For the person's next few messages after a reading, a plan that changes
 * something still counts as made from it when:
 * - the message asks for nothing (a "thanks", a "yes"): the plan is the planner's idea, or
 * - a plan made from the reading was left without Go, and this plan has a changing step the
 *   person's own words don't name: it may be that plan again, in other words.
 * A new instruction of the person's own otherwise runs as it always did.
 */
export function stillFromReading(
  steps: readonly OrchestratorStep[],
  words: string,
  turns: readonly OrchestratorTurn[],
  readOnly: (step: OrchestratorStep) => boolean,
  /** The planner was just shown something it didn't look up: a CLI's words, window titles (M-18). */
  readNow = false,
): boolean {
  const changing = steps.filter((step) => !readOnly(step));
  if (!changing.length || !(readNow || readLately(turns))) return false;
  if (asksNothing(words)) return true;
  // What a step types, presses or tells a CLI carries words: after a reading they are the person's (M-18).
  if (changing.some((step) => carriesWords(step) && !namedInWords(step, words))) return true;
  return heldBackLately(turns) && changing.some((step) => !namedInWords(step, words));
}

/** A watch goes on with nobody there: after a reading it begins, and changes, by the person's words only. */
function setsWatch(step: OrchestratorStep): boolean {
  return step.kind === "watch" && normalizeWatchAction(step.action, false) !== "stop";
}

/** A message to a CLI: a new one, the answer to a question it has open, or new words for one that waits. */
function tells(step: OrchestratorStep): boolean {
  return step.kind === "tell" || isAnswerStep(step) || (step.kind === "talk" && normalizeTalkAction(step.action) === "edit");
}

/** A step whose words could reach a CLI, a terminal or VibeForge: not a game's shortcut in its own window. */
function carriesWords(step: OrchestratorStep): boolean {
  return (isComputerInputStep(step) && needsPersonsWords(step)) || tells(step) || setsWatch(step) || step.kind === "key";
}
