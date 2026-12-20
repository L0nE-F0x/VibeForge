import { describe, expect, it } from "vitest";
import { applyToast } from "../../src/ui/apply-note.js";
import { translate, translateCount, type Key, type Translator } from "../../src/ui/i18n/index.js";
import { matchCoreText } from "../../src/ui/core-match.js";

// What the Apply toast says about files kept as the workspace had them and files that changed in
// the workspace while Apply ran, and the main process's new messages about copies.

const t: Translator = Object.assign((key: Key, values?: Record<string, string | number>) => translate("en", key, values), {
  language: "en" as const,
  count: (base: Parameters<typeof translateCount>[1], n: number, values?: Record<string, string | number>) => translateCount("en", base, n, values),
});

describe("the Apply toast", () => {
  it("names files kept and files changed meanwhile apart from files with conflict markers", () => {
    const toast = applyToast(t, { files: ["a.txt", "b.txt", "lib/new.ts"], conflicts: ["a.txt", "b.txt", "lib/new.ts"], kept: ["lib/new.ts"], changed: ["b.txt"] }, "site", "/home/me");
    expect(toast).toEqual({
      tone: "error",
      title: "Applied, with conflicts to resolve",
      body: [
        "a.txt changed in the workspace too. They now have conflict markers; the copy stays until you discard it. Discarding it won't remove the markers.",
        "lib/new.ts couldn't be brought in safely (a binary file both sides changed, a file one side deleted, a file or folder in the way, or a name that isn't UTF-8), so the workspace's version was kept as it was. The copy's version stays in the copy until you discard it.",
        "b.txt changed in the workspace while Apply ran, so they were left as they are now. Apply again to bring in the copy's version; the copy stays until then.",
      ].join(" "),
    });
  });
});

describe("messages about copies from the main process", () => {
  it("are recognised, so they show in the person's language", () => {
    expect(matchCoreText("Wait for this task's Apply or Discard to finish.")?.key).toBe("core.copyBusy");
    expect(matchCoreText("The copy couldn't go back to its folder, as a new copy is there now. Its files are in /data/worktrees/fix.kept-20261220-101500.")).toEqual({ key: "core.copyKeptAside", vars: { folder: "/data/worktrees/fix.kept-20261220-101500" } });
    expect(matchCoreText("mine is checked out in /mnt/usb/mine, which isn't there any more. If that folder is gone for good, run git worktree prune in the repository, then open the branch again.")).toEqual({
      key: "core.branchCheckoutMissing",
      vars: { branch: "mine", path: "/mnt/usb/mine" },
    });
  });
});
