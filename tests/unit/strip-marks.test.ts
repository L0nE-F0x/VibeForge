import { describe, expect, it } from "vitest";
import { stripMarks } from "../../src/ui/strip-marks.js";

describe("the letters a folded list shows for each item", () => {
  it("takes the first letters of the words in a name", () => {
    expect(stripMarks(["release-notes", "check-links", "tidyBranches", "Regex for ISO dates"])).toEqual(["RN", "CL", "TB", "RI"]);
  });

  it("gives two names that start the same way different letters", () => {
    const marks = stripMarks(["orchard-site", "orchard-api", "orchard-docs"]);
    expect(marks).toEqual(["OS", "OA", "OD"]);
    expect(stripMarks(["northwind", "northstar"])).toEqual(["NO", "NR"]);
  });

  it("never gives two items the same mark, even for the same name", () => {
    const marks = stripMarks(["New chat", "New chat", "New chat", "x", "x"]);
    expect(new Set(marks).size).toBe(marks.length);
  });

  it("skips words that say nothing, and keeps names in other scripts", () => {
    expect(stripMarks(["review-a-diff", "テスト作成", "a"])).toEqual(["RD", "テス", "A"]);
  });
});
