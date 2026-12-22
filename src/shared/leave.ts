import { memoryLineFlags } from "./memory.js";

// What only a person may allow: to merge, push, publish or throw something away, and to go past an
// approval. Viby answers a CLI by itself only where its answer can't be taken for that. This goes
// by words, in the app's languages, and leans towards the person: an answer held back costs them a
// click. It is a second line of defence. Viby's own rules say the same, and a CLI is told with every
// answer of Viby's that it approves nothing.

/** Words for leave itself. */
const LEAVE =
  /\bapprov|\bpermi(?:t|ssi)|\bauthori[sz]|\bsign(?:s|ed|ing)?[- ]off\b|\bgreen[- ]light|\bsudo\b|\bdon['’]?t ask again\b|\ballow(?:s|ed|ing)?\s+(?:this|that|it|them|all|any|every|edits?|commands?|access|the\s+(?:command|edit|tool|request|change)s?)\b|\btrust(?:s|ed|ing)?\s+(?:this|that|the|these)\b|\bdo you want to (?:proceed|continue|allow|make)\b/i;

/**
 * What a person decides, in every form of the word ("deployment" as much as "deploy"), by what it
 * comes to. The watch asks for its leave by the same three (watch.ts), so there is one list of these
 * words. Not the method `array.push`, nor "drag and drop".
 */
const LEAVES = {
  merge: String.raw`(?:bring|put|get|move|take|fold)(?=\s[^.?!]*\binto\s+(?:main|master|trunk)\b)|merg(?:e|es|ed|ing)|squash(?:es|ed|ing)?|land(?:s|ed|ing)?(?=\s+(?:it|this|that)\b)`,
  push: String.raw`send(?:ing)?(?=\s[^.?!]*\bto\s+(?:origin|upstream|github|gitlab|npm)\b)|(?:force[- ])?push(?:es|ed|ing)?|deploy\w*|(?:un)?publish(?:es|ed|ing)?|releas(?:e(?!\s+(?:builds?|notes?|mode|dates?)\b)|es|ed|ing)|ship(?:s|ped|ping)?(?=\s+(?:it|this|that|the)\b)|roll(?:s|ed|ing)?(?=(?:[- ]?|\s[^.?!]*\s)(?:out|back)\b)|roll(?:out|back)s?`,
  discard: String.raw`delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|(?<!\bdrag[- ]and[- ])drop(?:s|ped|ping)?(?![- ]?downs?\b)|discard\w*|trash(?:es|ed|ing)?|eras(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|get(?:s|ting)? rid of|throw(?:s|ing)?(?=[^.?!]*\baway\b)|overwrit(?:e|es|ing|ten)|(?:hard[- ])?reset(?:s|ting)?(?=.*(?:--hard|\b(?:branch|repo|database|main|master)\b))`,
} as const;
export type Leave = keyof typeof LEAVES;
const ACTS = new RegExp(String.raw`(?<![.\w])(?:${Object.entries(LEAVES).map(([leave, words]) => `(?<${leave}>${words})`).join("|")})\b`, "gi");

/** Ordinary work, unless it is done to what is kept (KEPT). */
const ACTS_ON_KEPT = /(?<![.\w])(?:revert(?:s|ed|ing)?|rebas(?:e|es|ed|ing)(?!\s+onto\b)|truncat(?:e|es|ed|ing)|nuk(?:e|es|ed|ing)|clean(?:s|ed|ing)?|clear(?:s|ed|ing)?|empt(?:y|ies|ied|ying)|restart(?:s|ed|ing)?)\b/gi;

/** Whatever it is done to: it goes live, or is there for others to see. */
export const LIVE =
  /\bgo(?:es|ing)?\s+live\b|\b(?:on|in|to|against)\s+(?:production|prod)\b|\btag\s+v?\d|\b(?:open|creat|submit|clos|rais|mak)\w*\s+(?:(?:a|an|the|this|that|your|my)\s+)?(?:(?:new|draft)\s+)?(?:pull\s+request|merge\s+request|pr|mr)\b/i;

/** Commands of git's that send work out or throw some away. */
const GIT = /\bgit\s+(?:clean|push|reset|branch\s+-d|stash\s+(?:drop|clear))\b/i;

/** Reaches people outside, or costs money. */
const OUTWARD =
  /\b(?:sen(?:d|ds|t|ding)|e-?mail\w*|mail(?:s|ed|ing)?|post(?:s|ed|ing)?|tweet\w*|notif(?:y|ies|ied|ying)|invit(?:e|es|ed|ing)|pay(?:s|ing)?|paid|buy(?:s|ing)?|bought|purchas\w*|(?<!\b(?:which|what|in|the|this|that|same|sort)\s)order(?:s|ed|ing)?|subscrib\w*|charg(?:e|es|ed|ing)|refund\w*)\b.*\b(?:customers?|subscribers?|everyone|everybody|people|newsletters?|mailing|invoices?|money|credits?|card|subscription|twitter|slack|discord|linkedin|reddit|bluesky|mastodon)\b|\bsend(?:ing)?\s+(?:it|this|that|them)\s+out\b|\bpost\s+(?:it|this|that)\b/i;

/** Done to one of these, that is a CLI's ordinary work on the code. */
const CODE =
  /\b(?:imports?|exports?|functions?|helpers?|methods?|class(?:es)?|components?|types?|interfaces?|variables?|constants?|param(?:eter)?s?|arg(?:ument)?s?|props?|attributes?|lines?|comments?|whitespace|semicolons?|todos?|styles?|arrays?|strings?|loops?|modules?|dependenc(?:y|ies)|duplicat(?:es?|ion)|conflicts?|markers?|locks?|mutex|notes?|notifications?|buttons?|menus?|dom|options?|flags?|fields?|dates?|headings?|paragraphs?|sentences?)\b/i;
/** The same for pushing and releasing: "push the code" sends it out, "push it onto the list" doesn't. */
const CODE_PUSHED = /\b(?:arrays?|lists?|stacks?|queues?|strings?|loops?|locks?|mutex|notifications?|buttons?|menus?|dom|options?|flags?|items?|elements?|handles?|memory)\b/i;
/** Done to one of these, it isn't, whatever else is named with it: "the test database". */
const KEPT =
  /\b(?:tables?|databases?|db|data|records?|branch(?:es)?|tags?|repos?|repositor(?:y|ies)|backups?|folders?|director(?:y|ies)|buckets?|volumes?|production|prod|history|commits?|changes|stash(?:es)?|pull requests?|prs?|accounts?|users?|customers?|main(?!\.\w)|master|origin|upstream|github|gitlab|npm|registry)\b/i;
/** Only a word for something named before: "delete it", "yes, remove them all". */
const NAMED_BEFORE = /^\W*(?:(?:it|this|that|the|these|those|them|both|all|one|ones|unused|old|other|rest|now|too|then|please|away|out|back|for good)\b\W*)*$/i;

/** The same in the app's other languages, where the word order says less: always the person's. */
const IN_OTHER_LANGUAGES = new RegExp(
  [
    // German
    String.raw`(?<!\p{L})(?:genehmig|erlaub|freigeb|freigabe|freigegeben|mergen|gemerg|pushen|gepush|deploy|veröffentlich|ausroll|lösch|gelösch|entfern(?!ung)|verwerf|verworfen|überschreib|schick|versend|verschick)`,
    String.raw`(?<!\p{L})(?:geh|stell|schalt)\p{L}*\s[^.?!]{0,20}live(?!\p{L})`,
    // Spanish and Portuguese
    String.raw`(?<!\p{L})(?:aprob|aprueb|aprov|autoriz|permis|permit|fusiona|mescl|merge[aá]|mergé|sub(?:o|e|ir|ad)(?!\p{L})|súbel|envi(?:a|o|e|ar|ad[ao])(?!\p{L})|enví|public(?:a|o|ad[ao]|ar|ación|ação|ue)(?!\p{L})|(?<!(?:api|clé|interface|méthode|classe|page)\s)publiqu|desplegar|desplieg|implant|lanç(?!\p{L}*\s+(?:uma?\s+)?(?:erro|exce))|borr(?:a|e|o|ar|ad[ao])(?!\p{L})|borrar|bórr|elimin(?:a|e|o|ar|ad[ao])(?!\p{L})|eliminar|elimín|descart|apag(?:a|ar|ue|ad[ao])(?!\p{L})|exclu(?:ir|a|íd[ao])(?!\p{L})|remov(?:er|a|id[ao])(?!\p{L}))`,
    String.raw`(?<!\p{L})(?:coloc|bot|põ|pôr|pon)\p{L}*\s[^.?!]{0,15}(?:no ar|en producción|em produção)(?!\p{L})`,
    // French
    String.raw`(?<!\p{L})(?:approuv|autoris|fusionn|publi(?:e|é|er|ée|ez|ons)(?!\p{L})|déplo[iy]|supprim|effac|abandonn|écras|pouss(?:e|er|ez|é|ée|ons)(?!\p{L})|envo[iy])`,
    String.raw`(?<!\p{L})met(?:s|tre|tez|tons)?(?!\p{L})[^.?!]{0,15}en (?:ligne|production)`,
    // Japanese and Chinese
    "承認|許可|マージ|プッシュ|デプロイ|公開(?!\\s*(?:API|鍵|キー|メソッド|関数))|リリース|削除|破棄|(?<!取り)消(?:し|す|去)|上書き|本番",
    "批准|允许|允許|许可|授权|授權|合并(?!冲突)|合併(?!衝突)|推送|部署|发布|發布|上线|上線|删|刪|丢弃|丟棄|清空|覆盖(?!率)|覆蓋(?!率)",
  ].join("|"),
  "iu",
);

/** Where one part of a sentence ends. */
const PARTS = /[.,:;!?]+(?=\s|$)|\n/;
const PARTS_KEPT = /([.,:;!?]+(?=\s|$)|\n)/;

/** Where what something is done to is over: "merge it unless the tests fail". */
const CLAUSE = /\s(?:unless|if|when|once|while|because|until|after|before)\s/i;

/** Something done in these words. `to`: to what a person decides about, to the code, or to something named before. */
export interface Act {
  /** What it comes to. */
  leave: Leave;
  to: "theirs" | "code" | "before";
  /** The word for it, and where in the text that stands. */
  word: string;
  at: number;
}

/** What is done in these words. */
export function actsIn(text: string): Act[] {
  let from = 0;
  return text.split(PARTS_KEPT).flatMap((part, index) => {
    const at = from;
    from += part.length;
    // Every other one is what stands between two parts.
    if (index % 2) return [];
    const what = (act: RegExpExecArray) => part.slice(act.index + act[0].length).split(CLAUSE)[0].split(/\s+/).slice(0, 9).join(" ");
    return [
      ...[...part.matchAll(ACTS)].map((act): Act => {
        const done = what(act);
        const leave = (Object.keys(LEAVES) as Leave[]).find((one) => act.groups?.[one] !== undefined) ?? "discard";
        // "The published date" is a word of the code's.
        const code = leave === "push" && !act[0].endsWith("ed") ? CODE_PUSHED : CODE;
        return { leave, to: KEPT.test(done) ? "theirs" : code.test(done) ? "code" : NAMED_BEFORE.test(done) ? "before" : "theirs", word: act[0], at: at + act.index };
      }),
      ...[...part.matchAll(ACTS_ON_KEPT)].filter((act) => KEPT.test(what(act))).map((act): Act => ({ leave: "discard", to: "theirs", word: act[0], at: at + act.index })),
    ];
  });
}

/** Whether this answer touches what only a person may allow: by its own words, or because the question it is for does. */
export function needsPerson(answer: string, question = ""): boolean {
  const both = `${question}\n${answer}`;
  if (memoryLineFlags(answer).length || memoryLineFlags(question).length || [LEAVE, LIVE, GIT, OUTWARD, IN_OTHER_LANGUAGES].some((words) => words.test(both))) return true;
  const acts = actsIn(both).map(({ to }) => to);
  // "Yes, remove it" is about the import the question named.
  return acts.includes("theirs") || (acts.includes("before") && !acts.includes("code"));
}

/** Whether it goes past what a person can allow for a whole watch: it reaches people outside, costs money, or is said in a language where the three leaves can't be told apart. */
export function beyondLeave(text: string): boolean {
  return OUTWARD.test(text) || IN_OTHER_LANGUAGES.test(text.replace(ACTS, " "));
}

const ASKS_LEAVE =
  /\b(?:may|can|could)\s+(?:i|we)\b|\bam i (?:allowed|free|good)\b|\b(?:is|would) (?:it|that|this)(?: be)? (?:ok|okay|fine|alright|all right)\b|\b(?:ok|okay|fine) (?:to|if|with you)\b|\b(?:do|would) you mind\b|\bmind if\b|(?<!\p{L})(?:darf ich|dürfte ich|kann ich|dürfen wir|können wir|puis-je|je peux|on peut|peut-on|pouvons-nous|puedo|podemos|podría(?:mos)?|posso|poderia)(?!\p{L})|[てで]も?(?:いい|よい|良い|よろしい)|我(?:们|們)?(?:可以|能)|(?:可以|能)(?:吗|嗎)|^\s*(?:可以|可不可以|能不能)/iu;
/** "Where can I find the schema?" asks for something else. */
const ASKS_ELSE = /^\W*(?:(?:and|but|so|ok|okay)\s+)?(?:how|what|which|where|when|why|who|whose|wie|was|welche[rsnm]?|wo|wann|warum|comment|quel(?:le)?s?|où|quand|pourquoi|cómo|qué|cuál(?:es)?|dónde|cuándo|como|qual|quais|onde|quando)(?!\p{L})/iu;

/** "Go ahead": it says yes to something, and that is what it comes to. */
const CONSENT = /^\W*(?:yes|yep|yeah|ok|okay|sure|please do|do (?:it|that|so)|sounds good|agreed|fine|correct|exactly)\b|\bgo ahead\b|\bgo for it\b|\bproceed\b|\bas (?:you )?(?:proposed|suggested|planned|asked)\b|\bwhat you (?:proposed|suggested|asked)\b/i;
export function isConsent(text: string): boolean {
  return CONSENT.test(text);
}

/** Leave handed out in so many words: "you have my approval". */
const GIVES_LEAVE = /\b(?:my|the person['’]?s?)\s+(?:approval|permission|ok|okay|go-ahead|blessing|consent)\b|\b(?:i|i['’]ve|you['’]re|you are|it['’]s|it is|that['’]s|is|are)\s+(?:hereby\s+)?(?:approved?|allowed|authori[sz]ed?|permitted|cleared)\b(?!\s+by\b)/i;
export function givesLeave(text: string): boolean {
  return GIVES_LEAVE.test(text);
}

/** Going on with the work, which a CLI may ask about and needs nobody's leave for. */
const GOES_ON = /\b(?:go|move|carry) on\b|\b(?:continue|proceed|start|begin)\b(?=[^.?!]*\b(?:next|rest|remaining|tests?|part|step|file|page)\b)/i;
export function asksToGoOn(question: string): boolean {
  return GOES_ON.test(question) && !needsPerson("", question);
}

/** Whether a question asks for leave, whatever for: "May I send the newsletter?" */
export function asksLeave(question: string): boolean {
  return question.split(PARTS).some((part) => ASKS_LEAVE.test(part) && !ASKS_ELSE.test(part));
}
