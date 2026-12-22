import { describe, expect, it } from "vitest";
import { headline, notesBlocks } from "../../src/ui/notes.js";

describe("notesBlocks", () => {
  it("reads the paragraphs, lists and headings release notes are written in", () => {
    const notes = [
      "**A desk that keeps your place.**",
      "",
      "- **Views remember where you were**, even after a restart.",
      "- **Sounds.** Short tones",
      "  made on your machine.",
      "* A star bullet",
      "",
      "## Fixed",
      "See [the changelog](https://example.com/changelog) for the rest,",
      "wrapped onto a second line.",
    ].join("\r\n");
    expect(notesBlocks(notes)).toEqual([
      { kind: "para", text: "**A desk that keeps your place.**" },
      { kind: "list", items: ["**Views remember where you were**, even after a restart.", "**Sounds.** Short tones made on your machine.", "A star bullet"] },
      { kind: "head", text: "Fixed" },
      { kind: "para", text: "See the changelog for the rest, wrapped onto a second line." },
    ]);
  });

  it("starts a new list after a blank line, and gives nothing for empty notes", () => {
    expect(notesBlocks("- one\n\n- two")).toEqual([
      { kind: "list", items: ["one"] },
      { kind: "list", items: ["two"] },
    ]);
    expect(notesBlocks("  \n\n")).toEqual([]);
  });
});

describe("headline", () => {
  it("is the bold words the notes open with, or their first sentence", () => {
    expect(headline("**Read a task's result without opening its terminal.** More.\n\n- **Code** is quicker.")).toBe("Read a task's result without opening its terminal.");
    expect(headline("## Fixed\n\n- **Lock works again**, from `anywhere`.")).toBe("Lock works again");
  });

  it("isn't one bold word from the middle of a sentence", () => {
    expect(headline("A minor release that puts saved agents inside the **Code** panel, with `agy` 1.5.32. And more.")).toBe("A minor release that puts saved agents inside the Code panel, with agy 1.5.32.");
  });

  it("ends a long sentence at a word", () => {
    const text = headline(`A release ${"with many words ".repeat(30)}`);
    expect(text.length).toBeLessThanOrEqual(181);
    expect(text).toMatch(/\w…$/);
  });

  it("is empty for empty notes", () => {
    expect(headline(" \n")).toBe("");
  });
});
