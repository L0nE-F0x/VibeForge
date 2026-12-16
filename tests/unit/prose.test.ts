import { describe, expect, it } from "vitest";
import { proseBlocks, proseSpans } from "../../src/ui/prose.js";

describe("a CLI's answer, read as text", () => {
  it("splits headings, paragraphs, lists, code, quotes and tables", () => {
    const blocks = proseBlocks(
      ["# Done", "Two lines", "of one thought.", "", "- first", "  goes on", "- [x] ticked", "  - inside", "", "1. one", "2) two", "", "```ts", "# not a heading", "- not a list", "```", "> quoted", "", "| a | b |", "|---|:-:|", "| 1 | x \\| y |", "", "---", "end"].join("\n"),
    );
    expect(blocks).toEqual([
      { kind: "head", level: 1, text: "Done" },
      { kind: "para", text: "Two lines\nof one thought." },
      { kind: "list", ordered: false, items: [{ text: "first\ngoes on", depth: 0 }, { text: "ticked", depth: 0, done: true }, { text: "inside", depth: 1 }] },
      { kind: "list", ordered: true, items: [{ text: "one", depth: 0, n: "1" }, { text: "two", depth: 0, n: "2" }] },
      { kind: "code", text: "# not a heading\n- not a list" },
      { kind: "quote", text: "quoted" },
      { kind: "table", head: ["a", "b"], rows: [["1", "x | y"]] },
      { kind: "rule" },
      { kind: "para", text: "end" },
    ]);
  });

  it("keeps a numbered list one list around its nested points, and a fence that never closes", () => {
    expect(proseBlocks("1. a\n   - b\n2. c")).toEqual([{ kind: "list", ordered: true, items: [{ text: "a", depth: 0, n: "1" }, { text: "b", depth: 1 }, { text: "c", depth: 0, n: "2" }] }]);
    expect(proseBlocks("~~~\nstill going")).toEqual([{ kind: "code", text: "still going" }]);
    expect(proseBlocks("")).toEqual([]);
  });

  it("finds bold, code and web links in a line, and nothing else to click", () => {
    expect(proseSpans("**Run** `npm test`, see [docs](https://example.com/a) or https://example.com/b.")).toEqual([
      { kind: "bold", text: "Run" },
      { kind: "text", text: " " },
      { kind: "code", text: "npm test" },
      { kind: "text", text: ", see " },
      { kind: "link", text: "docs", href: "https://example.com/a" },
      { kind: "text", text: " or " },
      { kind: "link", text: "https://example.com/b", href: "https://example.com/b" },
      { kind: "text", text: "." },
    ]);
    // A file, a script address: the words, not something that opens.
    expect(proseSpans("[app.ts](src/app.ts)")).toEqual([{ kind: "code", text: "app.ts" }]);
    expect(proseSpans("[x](javascript:alert)")).toEqual([{ kind: "code", text: "x" }]);
    expect(proseSpans("<b>2 * 3 * 4</b>")).toEqual([{ kind: "text", text: "<b>2 * 3 * 4</b>" }]);
  });
});
