import { describe, expect, it } from "vitest";
import {
  type DesktopWindowInfo,
  matchDesktopWindow,
  matchDesktopWindowDetailed,
  parseHyprctlClients,
} from "../../src/core/computer-use.js";
import {
  damerauSimilarity,
  fuzzyMatchName,
  numbersMatch,
} from "../../src/shared/orchestrator-fuzzy.js";

function client(address: string, title: string, app = "editor"): DesktopWindowInfo {
  return { address, title, class: app, workspace: "1", at: [0, 0], size: [1280, 800], focused: false };
}

describe("Viby desktop window resolution", () => {
  it("treats vanished window handles as misses even if they occur in a title", () => {
    const hypr = client("0x1234", "0xabc · log");
    expect(matchDesktopWindow("0xABC", [hypr])).toBeNull();
    expect(matchDesktopWindow("address:0xABC", [hypr])).toBeNull();
    expect(matchDesktopWindow(" address: 0x1234 ", [hypr])).toBe(hypr);
    expect(matchDesktopWindow("wlr:2", [client("wlr:1", "wlr:2")])).toBeNull();
    expect(matchDesktopWindow("456", [client("123", "456")])).toBeNull();
    expect(matchDesktopWindow("456", [client("456", "Title")])?.title).toBe("Title");
  });

  it("preserves number boundaries across substring, canonical, and fuzzy matches", () => {
    const ten = client("0x10", "Issue 10 — Code");
    const one = client("0x11", "Issue 1 — Code");
    expect(matchDesktopWindow("Issue 1", [ten])).toBeNull();
    expect(matchDesktopWindow("Issue 1", [client("0xf", "Issue 10 — rev 1")])).toBeNull();
    expect(matchDesktopWindow("Issue 1", [client("0xf", "Issue 1 — rev 10")])?.address).toBe("0xf");
    expect(matchDesktopWindow("Issue 1", [ten, one])).toBe(one);
    expect(matchDesktopWindow("Issue 11", [ten])).toBeNull();
    expect(matchDesktopWindow("Issue １", [ten, one])).toBe(one);
    expect(matchDesktopWindow("Issue 10", [ten])).toBe(ten);
    expect(matchDesktopWindow("Report 3.2", [client("0x20", "Report 32")])).toBeNull();
    expect(numbersMatch("1.2", "Release 1.2 beta 4")).toBe(true);
    expect(numbersMatch("2.1", "Release 1.2 beta 4")).toBe(false);
    expect(numbersMatch("١", "Editor ١٠")).toBe(false);
    expect(fuzzyMatchName("projcet 2", ["project-20"], (name) => [name], true)).toBeNull();
    expect(fuzzyMatchName("projcet 2", ["project-2"], (name) => [name], true)).toBe("project-2");
  });

  it("refuses to substitute a different document sharing only the app or project name", () => {
    const tab = client("0xa", "Budget Draft — Firefox", "org.mozilla.firefox");
    expect(matchDesktopWindow("Firefox Banking", [tab])).toBeNull();
    expect(matchDesktopWindow("Budget Archives", [tab])).toBeNull();
    expect(matchDesktopWindow("Firefox QA", [tab])).toBeNull();
    expect(matchDesktopWindow("Cloud", [client("0xb", "Claude", "claude")])).toBeNull();
    expect(matchDesktopWindow("Firefox Budget", [tab])).toBe(tab);
    expect(matchDesktopWindow("firefx", [tab])).toBe(tab);
  });

  it("returns close fuzzy contenders and respects visibility, independent of focus", () => {
    const left = client("0x1", "Left", "org.mozilla.firefox");
    const right = { ...client("0x2", "Right", "firefox"), focused: true };
    const hidden = { ...client("0x3", "Hidden", "firefox"), hidden: true };
    const wins = [left, right, hidden];
    expect(matchDesktopWindowDetailed("firefx", wins)).toEqual({ match: null, ambiguous: [left, right] });
    expect(matchDesktopWindow("firefx", wins)).toBeNull();
    left.hidden = true;
    expect(matchDesktopWindow("firefx", wins)).toBe(right);
    right.hidden = true;
    expect(matchDesktopWindowDetailed("firefx", wins).ambiguous).toEqual(wins);
  });

  it("never reuses stale title, alias, address, or visibility from a previous lookup", () => {
    const win = client("0x1", "Résumé", "brave-ledger.dev__-Default");
    const wins = [win];
    expect(matchDesktopWindow("resume", wins)).toBe(win);
    expect(matchDesktopWindow("ledger.dev", wins)).toBe(win);
    Object.assign(win, { address: "0x2", class: "com.mitchellh.ghostty", title: "Shell" });
    expect(matchDesktopWindow("ledger.dev", wins)).toBeNull();
    expect(matchDesktopWindow("resume", wins)).toBeNull();
    expect(matchDesktopWindow("0x1", wins)).toBeNull();
    expect(matchDesktopWindow("ghostty", wins)).toBe(win);
    const next = { ...win, initialClass: "chrome-issues.local__-Default" };
    wins[0] = next;
    expect(matchDesktopWindow("issues.local", wins)).toBe(next);
    expect(matchDesktopWindow("ghostty", wins)).toBe(next);
  });
});

describe("Viby name similarity", () => {
  it("retains adjacent transpositions, accent normalization, and scoped aliases", () => {
    expect(damerauSimilarity("carts", "cats")).toBeCloseTo(0.8);
    expect(damerauSimilarity("cats", "carts")).toBeCloseTo(0.8);
    expect(damerauSimilarity("abcdef", "badcfe")).toBeCloseTo(0.5);
    expect(damerauSimilarity("CA", "ABC")).toBe(0);
    const lookup = (q: string, name: string) => fuzzyMatchName(q, [name], (n) => [n], true);
    expect(lookup("München", "Munchen")).toBe("Munchen");
    expect(lookup("Grafics", "Graphics")).toBe("Graphics");
    expect(lookup("Grafics", "Graphics Service")).toBe("Graphics Service");
    expect(lookup("登録設定", "登録 設定")).toBe("登録 設定");
    expect(lookup("cloud", "Claude Code")).toBeNull();
    expect(fuzzyMatchName("cloud", ["Claude Code"], (n) => [n], true, { engineAliases: true })).toBe("Claude Code");
    expect(lookup("cloud", "Claude Code")).toBeNull();
  });
});

if (process.env.VIBY_BENCH) {
  it("compares repeated and freshly parsed desktop snapshots, including misses", () => {
    const rows = [
      client("0xa", "Design — Mozilla Firefox", "org.mozilla.firefox"),
      client("0xb", "Shell", "com.mitchellh.ghostty"),
      client("0xc", "VibeForge", "vibeforge"),
      client("0xd", "Issues", "chrome-github.com__-Default"),
      ...Array.from({ length: 28 }, (_, n) => client(`0x${0x100 + n}`, `Notes ${n} — Editor`)),
    ];
    const json = JSON.stringify(rows);
    const windows = parseHyprctlClients(json);
    const cases: [string, string | undefined][] = [
      ["0xb", "0xb"], ["VibeForge", "0xc"], ["ghostty", "0xb"], ["github.com", "0xd"],
      ["firefx", "0xa"], ["VibeForje", "0xc"], ["editor", undefined], ["calendars", undefined],
    ];
    for (const fresh of [false, true]) {
      const times: number[] = [];
      for (let i = 0; i < 40; i++) {
        const start = performance.now();
        const results = cases.map(([q]) => matchDesktopWindow(q, fresh ? parseHyprctlClients(json) : windows)?.address);
        times.push(performance.now() - start);
        expect(results).toEqual(cases.map(([, expected]) => expected));
      }
      console.log("window lookup batch", { fresh, clients: rows.length, queries: cases.length, medianMs: times.sort((a, b) => a - b)[20] });
    }
  });
}
