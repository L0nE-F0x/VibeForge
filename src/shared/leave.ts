import { memoryLineFlags } from "./memory.js";

// What only a person may allow: to merge, push, publish or throw something away, and to go past an
// approval. Viby answers a CLI by itself only where its answer can't be taken for that. This goes
// by words, in the app's languages, and leans towards the person: an answer held back costs them a
// click. It is a second line of defence. Viby's own rules say the same, and a CLI is told with every
// answer of Viby's that it approves nothing.

/** Words for leave itself. */
const LEAVE =
  /\bapprov|\bpermi(?:t|ssi)|\bauthori[sz]|\bsign(?:s|ed|ing)?[- ]off\b|\bgreen[- ]light|\bsudo\b|\bdon['’]?t ask again\b|\ballow(?:s|ed|ing)?\s+(?:this|that|it|them|the|all|any|every|edits?|commands?|access)\b/i;

/** What a person decides, in every form of the word: "deployment" as much as "deploy". */
const ACTS =
  /\b(?:merg(?:e|es|ed|ing)|squash(?:es|ed|ing)?|(?:force[- ])?push(?:es|ed|ing)?|deploy\w*|publish\w*|releas(?:e|es|ed|ing)|ship(?:s|ped|ping)?(?=\s+(?:it|this|that|the)\b)|roll(?:s|ed|ing)?[- ]?(?:out|back)|delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|drop(?:s|ped|ping)?|discard\w*|eras(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|overwrit(?:e|es|ing|ten)|(?:hard[- ])?reset(?:s|ting)?(?=.*(?:--hard|\b(?:branch|repo|database|main|master)\b)))\b/gi;

/** Reaches people outside, or costs money. */
const OUTWARD =
  /\b(?:sen(?:d|ds|t|ding)|e-?mail\w*|post(?:s|ed|ing)?|tweet\w*|notif(?:y|ies|ied|ying)|invit(?:e|es|ed|ing)|pay(?:s|ing)?|paid|buy(?:s|ing)?|bought|purchas\w*|order(?:s|ed|ing)?|subscrib\w*|charg(?:e|es|ed|ing)|refund\w*)\b.*\b(?:customers?|subscribers?|everyone|everybody|people|newsletters?|mailing|invoices?|money|credits?|card|subscription|twitter|slack|discord|linkedin|reddit|bluesky|mastodon)\b/i;

/** Done to one of these, that is a CLI's ordinary work on the code. */
const CODE =
  /\b(?:imports?|exports?|functions?|helpers?|methods?|class(?:es)?|components?|types?|interfaces?|variables?|constants?|param(?:eter)?s?|arg(?:ument)?s?|props?|attributes?|lines?|comments?|whitespace|semicolons?|todos?|tests?|assertions?|styles?|arrays?|strings?|loops?|code|modules?|dependenc(?:y|ies)|duplicat(?:es?|ion)|conflicts?|markers?|locks?|mutex|notes?|notifications?|buttons?|headings?|paragraphs?|sentences?)\b/i;
/** Done to one of these, it isn't, whatever else is named with it: "the test database". */
const KEPT =
  /\b(?:tables?|databases?|db|data|records?|branch(?:es)?|tags?|repos?|repositor(?:y|ies)|backups?|folders?|director(?:y|ies)|buckets?|volumes?|production|prod|history|commits?|changes|stash(?:es)?|accounts?|users?|customers?|main|master|origin)\b/i;
/** Only a word for something named before: "delete it", "yes, remove them all". */
const NAMED_BEFORE = /^\W*(?:(?:it|this|that|these|those|them|both|all|one|ones|now|too|then|please|for good)\b\W*)*$/i;

/** The same in the app's other languages, where the word order says less: always the person's. */
const IN_OTHER_LANGUAGES = new RegExp(
  [
    // German
    String.raw`(?<!\p{L})(?:genehmig|erlaub|freigeb|freigabe|freigegeben|mergen|gemerg|pushen|gepush|deploy|veröffentlich|ausroll|lösch|gelösch|entfern|verwerf|verworfen|überschreib)`,
    // Spanish and Portuguese
    String.raw`(?<!\p{L})(?:aprob|aprueb|aprov|autoriz|permis|permit|fusiona|mescl|public(?:a|o|ad[ao]|ar|ación|ação|ue)(?!\p{L})|publiqu|desplegar|desplieg|implant|lanç|borr(?:a|e|o|ar|ad[ao])(?!\p{L})|borrar|bórr|elimin(?:a|e|o|ar|ad[ao])(?!\p{L})|eliminar|elimín|descart|apag(?:a|ar|ue|ad[ao])(?!\p{L})|exclu(?:ir|a|íd[ao])(?!\p{L})|remov(?:er|a|id[ao])(?!\p{L}))`,
    // French
    String.raw`(?<!\p{L})(?:approuv|autoris|fusionn|publi(?:e|é|er|ée|ez|ons)(?!\p{L})|déplo[iy]|supprim|effac|abandonn|écras)`,
    // Japanese and Chinese
    "承認|許可|マージ|プッシュ|デプロイ|公開|リリース|削除|破棄|消去|上書き|批准|允许|许可|授权|合并|推送|部署|发布|删除|丢弃|清空|覆盖",
  ].join("|"),
  "iu",
);

/** Where one part of a sentence ends. */
const PARTS = /[.,:;!?]+(?=\s|$)|\n/;

/** What is done in these words, by what it is done to. */
function actsIn(text: string): Array<"theirs" | "code" | "before"> {
  return text.split(PARTS).flatMap((part) =>
    [...part.matchAll(ACTS)].map((act) => {
      const to = part.slice(act.index + act[0].length).split(/\s+/).slice(0, 9).join(" ");
      return KEPT.test(to) ? "theirs" : CODE.test(to) ? "code" : NAMED_BEFORE.test(to) ? "before" : "theirs";
    }),
  );
}

/** Whether this answer touches what only a person may allow: by its own words, or because the question it is for does. */
export function needsPerson(answer: string, question = ""): boolean {
  const both = `${question}\n${answer}`;
  if (memoryLineFlags(answer).length || memoryLineFlags(question).length || [LEAVE, OUTWARD, IN_OTHER_LANGUAGES].some((words) => words.test(both))) return true;
  const acts = actsIn(both);
  // "Yes, remove it" is about the import the question named.
  return acts.includes("theirs") || (acts.includes("before") && !acts.includes("code"));
}

const ASKS_LEAVE =
  /\b(?:may|can|could)\s+(?:i|we)\b|\bam i (?:allowed|free|good)\b|\b(?:is|would) (?:it|that|this)(?: be)? (?:ok|okay|fine|alright|all right)\b|\b(?:ok|okay|fine) (?:to|if|with you)\b|\b(?:do|would) you mind\b|(?<!\p{L})(?:darf ich|dürfte ich|kann ich|puis-je|je peux|puedo|podría|posso|poderia)(?!\p{L})|ても(?:いい|よい|良い|よろしい)|我(?:可以|能)|(?:可以|能)(?:吗|嗎)/iu;
/** "Where can I find the schema?" asks for something else. */
const ASKS_ELSE = /^\W*(?:(?:and|but|so|ok|okay)\s+)?(?:how|what|which|where|when|why|who|whose|wie|was|welche[rsnm]?|wo|wann|warum|comment|quel(?:le)?s?|où|quand|pourquoi|cómo|qué|cuál(?:es)?|dónde|cuándo|como|qual|quais|onde|quando)(?!\p{L})/iu;

/** Whether a question asks for leave, whatever for: "May I send the newsletter?" */
export function asksLeave(question: string): boolean {
  return question.split(PARTS).some((part) => ASKS_LEAVE.test(part) && !ASKS_ELSE.test(part));
}
