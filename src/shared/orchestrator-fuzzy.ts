// Pure fuzzy, phonetic, homophone, acronym, and @mention matching for Viby's entity names.
// No Node imports so both main process, desktop UI, and phone companion can share it.

/** Frequent speech-to-text slips and homophones mapped to canonical spellings (safe for all entity kinds). */
export const CANONICAL_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["claud", "claude"],
  ["clawd", "claude"],
  ["clawed", "claude"],
  ["clod", "claude"],
  ["claudecode", "claudecode"],
  ["cloudcode", "claudecode"],
  ["claudcode", "claudecode"],
  ["clawdcode", "claudecode"],
  ["codex", "codex"],
  ["codecs", "codex"],
  ["codeex", "codex"],
  ["kodex", "codex"],
  ["kodeks", "codex"],
  ["grok", "grok"],
  ["groc", "grok"],
  ["grock", "grok"],
  ["grockbuild", "grokbuild"],
  ["kimi", "kimi"],
  ["kimmy", "kimi"],
  ["copilot", "copilot"],
  ["copilet", "copilot"],
  ["cursor", "cursor"],
  ["curser", "cursor"],
  ["opencode", "opencode"],
  ["openkode", "opencode"],
  ["antigravity", "antigravity"],
  ["antigrav", "antigravity"],
  ["antigravitycli", "antigravitycli"],
  ["agy", "agy"],
  ["aggie", "agy"],
  ["omarchy", "omarchy"],
  ["ohmarchy", "omarchy"],
  ["omachi", "omarchy"],
  ["omarki", "omarchy"],
  ["hyprland", "hyprland"],
  ["hyperland", "hyprland"],
  ["vibeforge", "vibeforge"],
  ["vibeforje", "vibeforge"],
  ["vibeforg", "vibeforge"],
  ["viby", "viby"],
  ["vibey", "viby"],
  ["vibie", "viby"],
  ["vybe", "viby"],
  ["ledger", "ledger"],
  ["leger", "ledger"],
];

/**
 * Extra STT aliases valid ONLY when matching coding CLIs / engines (never workspaces or Cloud/Local settings).
 * Keeps bare `"cloud"` from hijacking `"Cloud"` workspaces or `"use cloud"` mode switches.
 */
export const ENGINE_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["cloud", "claude"],
];

const ALIAS_MAP = new Map<string, string>(CANONICAL_ALIASES);
const ENGINE_ALIAS_MAP = new Map<string, string>([...CANONICAL_ALIASES, ...ENGINE_ALIASES]);

export interface FuzzyMatchOptions {
  /** Enable CLI/engine-only aliases such as `"cloud"` -> `"claude"`. */
  engineAliases?: boolean;
  /** Require stronger phonetic evidence and all meaningful words for desktop input. */
  strictTarget?: boolean;
}

/** Strip `@mention` sigils (per token), outer quotes, and combining diacritics while preserving non-Latin scripts. */
export function cleanQuery(raw: string | undefined): string {
  if (!raw) return "";
  if (!/[@'"`\u0080-\uffff]/.test(raw)) return raw.trim();
  return raw
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .replace(/(^|\s)@+(?=[\p{L}\p{N}])/gu, "$1")
    .replace(/^@+/, "")
    .trim();
}

/** Numeric identifiers must agree exactly, even when the surrounding words are misspelled. */
export function numbersMatch(wanted: string, candidate: string): boolean {
  const numbers = wanted.match(/\p{Nd}+/gu);
  if (!numbers) return true;
  const found = candidate.match(/\p{Nd}+/gu);
  if (!found || found.length < numbers.length) return false;
  if (found.length === numbers.length) return numbers.every((n, i) => found[i] === n);
  // With extra numbers, match the phrase around the requested number too. An unrelated
  // revision count in "Issue 10 — rev 1" must not turn it into a match for "Issue 1".
  const phrase = (s: string) => s.split(/(\p{Nd}+)/u).map((part, i) => i % 2 ? `[${part}]` : squashClean(part)).join("");
  return phrase(candidate).includes(phrase(wanted));
}

function squashClean(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function squashName(value: string): string {
  return squashClean(cleanQuery(value));
}

function splitClean(value: string): string[] {
  const spaced = value.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2");
  return spaced.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export function splitWords(value: string): string[] {
  return splitClean(cleanQuery(value));
}

/**
 * Expand a squashed or multi-word string through canonical STT alias substitutions,
 * including sliding-window bigram canonicalization (e.g. `"vibe forje app"` -> `"vibeforgeapp"`,
 * `"oh marchy workspace"` -> `"omarchyworkspace"`).
 */
export function canonicalizeName(value: string, opts?: FuzzyMatchOptions): string {
  return canonicalWords(splitWords(value), opts);
}

function canonicalWords(words: string[], opts?: FuzzyMatchOptions): string {
  const map = opts?.engineAliases ? ENGINE_ALIAS_MAP : ALIAS_MAP;
  if (!words.length) return "";
  if (words.length === 1) return map.get(words[0]) ?? words[0];
  const joined = words.join("");
  const whole = map.get(joined);
  if (whole !== undefined) return whole;
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (i + 1 < words.length) {
      const bigram = map.get(words[i] + words[i + 1]);
      if (bigram !== undefined) {
        out.push(bigram);
        i += 1;
        continue;
      }
    }
    out.push(map.get(words[i]) ?? words[i]);
  }
  return out.join("");
}

function phoneticWord(word: string, opts?: FuzzyMatchOptions): string {
  const map = opts?.engineAliases ? ENGINE_ALIAS_MAP : ALIAS_MAP;
  const canonical = map.get(word) ?? word;
  if (/^\d+$/.test(canonical)) return canonical;
  // Non-Latin scripts keep their normalized characters untouched.
  if (/[^\x00-\x7f]/.test(canonical)) return canonical;
  let w = canonical
    .replace(/^(?:kn|gn)/, "n")
    .replace(/^wr/, "r")
    .replace(/^wh/, "w")
    .replace(/ph/g, "f")
    .replace(/qu/g, "kw")
    .replace(/ck/g, "k")
    .replace(/dg([eiy])/g, "j$1")
    .replace(/g([eiy])/g, "j$1")
    .replace(/c([eiy])/g, "s$1")
    .replace(/c/g, "k")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/z/g, "s")
    .replace(/(?:ea|ee|ie)/g, "i")
    .replace(/(?:au|aw|oa|ow|ou)/g, "o")
    .replace(/(?:ai|ay|ei|ey)/g, "e")
    .replace(/oo/g, "u")
    .replace(/(.)\1+/g, "$1");
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** Phonetic skeleton of a name for matching spoken homophones and minor misspellings. */
export function phoneticKey(value: string, opts?: FuzzyMatchOptions): string {
  return splitWords(value).map((w) => phoneticWord(w, opts)).join("");
}

/** Optimal string alignment (Damerau-Levenshtein) similarity in [0, 1]. */
export function damerauSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  // Only the last two rows can contribute to the next one, including a transposition.
  if (a.length < b.length) [a, b] = [b, a];
  let twoBack = new Uint32Array(b.length + 1);
  let prev = new Uint32Array(b.length + 1);
  let row = new Uint32Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, twoBack[j - 2] + 1);
      }
      row[j] = val;
    }
    const reusable = twoBack;
    twoBack = prev;
    prev = row;
    row = reusable;
  }
  return 1 - prev[b.length] / a.length;
}

function possibleSimilarity(a: string, b: string, floor: number): boolean {
  // Even equal prefixes require at least the length difference in insertions/deletions.
  return Math.min(a.length, b.length) >= Math.max(a.length, b.length) * floor;
}

const GENERIC_AND_STOPWORDS = new Set([
  "in",
  "on",
  "at",
  "to",
  "of",
  "by",
  "as",
  "is",
  "it",
  "or",
  "an",
  "be",
  "do",
  "go",
  "me",
  "my",
  "no",
  "so",
  "up",
  "us",
  "we",
  "if",
  "the",
  "and",
  "for",
  "are",
  "but",
  "not",
  "you",
  "all",
  "can",
  "was",
  "our",
  "out",
  "has",
  "how",
  "its",
  "who",
  "did",
  "get",
  "let",
  "put",
  "say",
  "use",
  "with",
  "from",
  "this",
  "that",
  "into",
  "app",
  "cli",
  "code",
  "agent",
  "skill",
  "task",
  "routine",
  "workspace",
  "project",
  "branch",
  "file",
  "chat",
  "run",
  "new",
]);

/** Keep meaningful 2+ char discriminators (`api`, `ui`, `web`, `db`, `ios`, `qa`, `ops`) while dropping stopwords. */
function meaningfulWord(word: string): boolean {
  return word.length >= 2 && !GENERIC_AND_STOPWORDS.has(word);
}

/** Prepare the query once. Only share phonetics within this lookup, never across desktop snapshots. */
function nameScorer(query: string, byWord: boolean, opts?: FuzzyMatchOptions): (name: string) => number {
  const aliases = opts?.engineAliases ? ENGINE_ALIAS_MAP : ALIAS_MAP;
  const phonetics = new Map<string, string>();
  const phonetic = (word: string): string => {
    let key = phonetics.get(word);
    if (key === undefined) {
      key = phoneticWord(word, opts);
      phonetics.set(word, key);
    }
    return key;
  };
  const wanted = squashClean(query);
  const words = splitClean(query);
  const canonWanted = canonicalWords(words, opts);
  const qWords = byWord ? words.filter(meaningfulWord) : [];
  const numbered = /\p{Nd}/u.test(query);
  const phoneticFloor = opts?.strictTarget ? 0.72 : 0.6;
  let phWanted: string | undefined;

  return (candidate: string): number => {
    const clean = cleanQuery(candidate);
    if (numbered && !numbersMatch(query, clean)) return 0;
    const cand = squashClean(clean);
    if (!wanted || !cand) return 0;
    if (cand === wanted) return 1;

    const candidateWords = splitClean(clean);
    const canonCand = canonicalWords(candidateWords, opts);
    if (canonWanted && canonCand) {
      if (canonCand === canonWanted) return 0.98;
      if (byWord && canonWanted.length >= 4 && canonCand.length >= 4 &&
          (canonCand.includes(canonWanted) || (!opts?.strictTarget && canonWanted.includes(canonCand)))) {
        return 0.89;
      }
    }

    const longEnough = wanted.length >= 4 && cand.length >= 4;
    let similarity: number | undefined;
    if (longEnough && possibleSimilarity(wanted, cand, phoneticFloor)) {
      phWanted ??= words.map(phonetic).join("");
      if (phWanted.length >= 4 && phWanted === candidateWords.map(phonetic).join("")) {
        similarity = damerauSimilarity(wanted, cand);
        if (similarity >= phoneticFloor) return 0.95 + Math.min(0.015, (similarity - 0.6) * 0.03);
      }
    }

    if (wanted.length >= 2 && wanted.length === candidateWords.length &&
        candidateWords.every((word, i) => word[0] === wanted[i])) return 0.88;

    if (qWords.length) {
      const cWords = candidateWords.filter(meaningfulWord);
      let bestWord = 0;
      let matchedCount = 0;
      for (const qw of qWords) {
        const qCanon = aliases.get(qw) ?? qw;
        let wordMatched = false;
        for (const cw of cWords) {
          if (qw === cw || (qCanon.length >= 4 && qCanon === (aliases.get(cw) ?? cw))) {
            bestWord = Math.max(bestWord, qWords.length > 1 ? 0.83 : 0.86);
            wordMatched = true;
            continue;
          }
          if (!possibleSimilarity(qw, cw, 0.72)) continue;
          const qPhon = phonetic(qw);
          const sameSound = qPhon.length >= 4 && qPhon === phonetic(cw);
          const typo = qw.length >= 5 && cw.length >= 5 && possibleSimilarity(qw, cw, 0.82);
          if (!sameSound && !typo) continue;
          const wSim = damerauSimilarity(qw, cw);
          if (sameSound && wSim >= 0.72) {
            bestWord = Math.max(bestWord, 0.82);
            wordMatched = true;
          } else if (typo && wSim >= 0.82) {
            bestWord = Math.max(bestWord, 0.8 + (wSim - 0.82) * 0.35);
            wordMatched = true;
          }
        }
        if (wordMatched) matchedCount += 1;
      }
      if (matchedCount === qWords.length && qWords.length > 1) {
        return cWords.length === qWords.length ? 0.91 : 0.85;
      }
      if (bestWord > 0) return opts?.strictTarget && matchedCount < qWords.length ? 0 : bestWord;
    }

    const threshold = wanted.length <= 5 ? 0.78 : 0.75;
    if (longEnough && possibleSimilarity(wanted, cand, threshold)) {
      similarity ??= damerauSimilarity(wanted, cand);
      if (similarity >= threshold) return 0.78 + (similarity - threshold) * 0.5;
    }
    return 0;
  };
}

/** Minimum score difference required between top-1 and top-2 candidates to avoid ambiguous auto-matching. */
export const FUZZY_AMBIGUITY_MARGIN = 0.06;

/** Keep close contenders for callers that can ask the user to disambiguate. */
export function fuzzyMatchNameDetailed<T>(
  asked: string | undefined,
  items: readonly T[],
  names: (item: T) => string[],
  byWord = false,
  opts?: FuzzyMatchOptions,
): { match: T | null; ambiguous: T[] } {
  const cleanAsked = cleanQuery(asked);
  if (!cleanAsked || !items.length) return { match: null, ambiguous: [] };
  const score = nameScorer(cleanAsked, byWord, opts);
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    let best = 0;
    for (const rawName of names(item)) {
      if (!rawName) continue;
      best = Math.max(best, score(rawName));
      if (best === 1) break;
    }
    if (best >= 0.78) scored.push({ item, score: best });
  }
  if (!scored.length) return { match: null, ambiguous: [] };
  scored.sort((a, b) => b.score - a.score);
  const close = (entry: { score: number }) => scored[0].score - entry.score < FUZZY_AMBIGUITY_MARGIN - 1e-9;
  if (scored.length > 1 && close(scored[1])) {
    return { match: null, ambiguous: scored.filter(close).map((entry) => entry.item) };
  }
  return { match: scored[0].item, ambiguous: [] };
}

/** Return null for both weak matches and ambiguous candidates. */
export function fuzzyMatchName<T>(
  asked: string | undefined,
  items: readonly T[],
  names: (item: T) => string[],
  byWord = false,
  opts?: FuzzyMatchOptions,
): T | null {
  return fuzzyMatchNameDetailed(asked, items, names, byWord, opts).match;
}
