// What a coding CLI wrote as its answer, in blocks: CLIs write Markdown, and a page of raw stars and
// pound signs is hard to read. Only what they commonly use is recognised; the rest stays as written.
// components/Prose.tsx draws the blocks as plain elements, never as HTML.

export type ProseBlock =
  | { kind: "head"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; items: ProseItem[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "rule" };

export interface ProseItem {
  text: string;
  /** How far in it sits: 0 for the outer list. */
  depth: number;
  /** Its number, in an ordered list. */
  n?: string;
  /** A task list's box: ticked, empty, or no box. */
  done?: boolean;
}

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/;
const ITEM = /^(\s*)(?:([-*+•])|(\d{1,3})[.)])\s+(.*)$/;
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_LINE = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));

export function proseBlocks(text: string): ProseBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ProseBlock[] = [];
  /** The last block goes on with the next line: no blank line since. */
  let open = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const last = blocks[blocks.length - 1];
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      const closes = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`);
      for (index += 1; index < lines.length && !closes.test(lines[index]); index += 1) body.push(lines[index]);
      blocks.push({ kind: "code", text: body.join("\n") });
      open = false;
      continue;
    }
    if (!line.trim()) {
      open = false;
      continue;
    }
    const head = HEAD.exec(line);
    if (head) {
      blocks.push({ kind: "head", level: head[1].length, text: head[2] });
      open = false;
      continue;
    }
    if (TABLE_LINE.test(line) && TABLE_RULE.test(lines[index + 1] ?? "")) {
      const rows: string[][] = [];
      const top = cells(line);
      for (index += 2; index < lines.length && TABLE_LINE.test(lines[index]); index += 1) rows.push(cells(lines[index]));
      index -= 1;
      blocks.push({ kind: "table", head: top, rows });
      open = false;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      open = false;
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const ordered = item[3] !== undefined;
      const box = /^\[([ xX])\]\s+/.exec(item[4]);
      const entry: ProseItem = {
        text: box ? item[4].slice(box[0].length) : item[4],
        depth: Math.min(3, Math.floor(item[1].replace(/\t/g, "  ").length / 2)),
        ...(ordered ? { n: item[3] } : {}),
        ...(box ? { done: box[1] !== " " } : {}),
      };
      // A blank line between two items doesn't end their list, and neither does a nested one.
      if (last?.kind === "list" && (last.ordered === ordered || entry.depth > 0)) last.items.push(entry);
      else blocks.push({ kind: "list", ordered, items: [entry] });
      open = true;
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      if (open && last?.kind === "quote") last.text += `\n${quote[1]}`;
      else blocks.push({ kind: "quote", text: quote[1] });
      open = true;
      continue;
    }
    // An indented line after an item, or the next line of a paragraph, goes on with it.
    if (open && last?.kind === "list") last.items[last.items.length - 1].text += `\n${line.trim()}`;
    else if (open && (last?.kind === "para" || last?.kind === "quote")) last.text += `\n${line.trim()}`;
    else blocks.push({ kind: "para", text: line.trim() });
    open = true;
  }
  return blocks;
}

export type ProseSpan = { kind: "text" | "code" | "bold"; text: string } | { kind: "link"; text: string; href: string };

/** A line's bold, code and links. A link to anything but the web keeps its words only. */
export function proseSpans(text: string): ProseSpan[] {
  const spans: ProseSpan[] = [];
  // Bounded, so a long text of unmatched marks isn't searched to its end for each one.
  const pattern = /(`+)(.{1,1000}?)\1|\*\*(.{1,1000}?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])/gs;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) spans.push({ kind: "text", text: text.slice(last, match.index) });
    if (match[2] !== undefined) spans.push({ kind: "code", text: match[2].trim() });
    else if (match[3] !== undefined) spans.push({ kind: "bold", text: match[3].replace(/`([^`]+)`/g, "$1") });
    else if (match[4] !== undefined) spans.push(/^https?:\/\//.test(match[5]) ? { kind: "link", text: match[4].replace(/`/g, ""), href: match[5] } : { kind: "code", text: match[4].replace(/`/g, "") });
    else spans.push({ kind: "link", text: match[6], href: match[6] });
    last = match.index + match[0].length;
  }
  if (last < text.length) spans.push({ kind: "text", text: text.slice(last) });
  return spans;
}
