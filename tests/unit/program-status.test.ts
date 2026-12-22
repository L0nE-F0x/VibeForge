import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { ProgramStatus } from "../../src/shared/terminal-look.js";

type Records = {
  report(data: string, by: number | null): void;
  heldBy(holder: number | null): void;
  prompt(): void;
  clear(id?: string): void;
  current(): ProgramStatus | null;
};
// The terminal host's own module, plain CommonJS.
const require = createRequire(import.meta.url);
const { StatusRecords } = require(path.resolve("electron/program-status.cjs")) as { StatusRecords: new () => Records };

/** The process group of the CLI in front, and of the one that takes its place. */
const CLI = 4242;
const NEXT = 4343;

/** A terminal the CLI in front sent these reports to, one after another. */
function told(...reports: string[]): Records {
  const records = new StatusRecords();
  for (const report of reports) records.report(report, CLI);
  return records;
}

const statusOf = (...reports: string[]) => told(...reports).current();
const b64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");

describe("what a program says about itself (OSC 7501)", () => {
  it("is its state, what it waits for, its own words and its name", () => {
    // As Claude Code, Codex and Antigravity CLI send them.
    expect(statusOf("state=working:app=claude-code:msg=MSBzaGVsbCBzdGlsbCBydW5uaW5n")).toEqual({ state: "working", app: "claude-code", msg: "1 shell still running" });
    expect(statusOf("state=blocked:app=codex:kind=permission:id=startup/hooks")).toEqual({ state: "blocked", kind: "permission", app: "codex" });
    expect(statusOf("state=blocked:kind=permission:app=antigravity:msg=QXBwcm92ZSBCYXNoOiB0b3VjaCBsYWIudHh0")).toEqual({
      state: "blocked",
      kind: "permission",
      app: "antigravity",
      msg: "Approve Bash: touch lab.txt",
    });
    for (const state of ["idle", "working", "done", "blocked", "error"]) expect(statusOf(`state=${state}`)).toEqual({ state });
    expect(statusOf()).toBeNull();
  });

  it("leaves out what it doesn't know and takes the rest", () => {
    const msg = b64("Building");
    expect(statusOf(`state=working:progress=40:colour=red:msg=${msg}:STATE=done:=x:nonsense::x=a b:msg=ü`)).toEqual({ state: "working", msg: "Building" });
    // A name outside its own characters counts as none, and so does what it waits for.
    expect(statusOf("state=blocked:kind=coffee:app=a,b")).toEqual({ state: "blocked" });
    expect(statusOf("state=blocked:kind=question:app=")).toEqual({ state: "blocked", kind: "question" });
    // Only a blocked program waits for something.
    expect(statusOf("state=working:kind=permission")).toEqual({ state: "working" });
  });

  it("drops blanks around a key and a value, and takes the last of a repeated key", () => {
    expect(statusOf(" state = working : app = codex ")).toEqual({ state: "working", app: "codex" });
    expect(statusOf("state=idle:app=one:state=working:app=two")).toEqual({ state: "working", app: "two" });
    // Only the words that count are read.
    expect(statusOf(`state=working:msg=%%%:msg=A:msg=${b64("Good")}`)).toEqual({ state: "working", msg: "Good" });
  });

  it("ignores a report without a state it knows, and keeps the one before", () => {
    for (const report of ["app=claude-code", "state=", "state=paused", "state=Working", "", "?", "state"]) {
      expect(statusOf("state=idle:app=codex", report), report).toEqual({ state: "idle", app: "codex" });
    }
  });

  it("replaces what it said before completely", () => {
    expect(statusOf(`state=blocked:kind=auth:app=codex:msg=${b64("Sign in")}`, "state=working")).toEqual({ state: "working" });
  });

  it("reads its words with the padding or without", () => {
    for (const words of ["a", "ab", "abc", "Größe ✓"]) {
      expect(statusOf(`state=working:msg=${b64(words)}`)?.msg).toBe(words);
      expect(statusOf(`state=working:msg=${b64(words).replace(/=+$/, "")}`)?.msg).toBe(words);
    }
    expect(statusOf("state=working:msg=")).toEqual({ state: "working" });
  });

  it("is dropped whole when its words or its title aren't one line of text", () => {
    const bad = [
      // Not base64, or not all of it.
      "A",
      "YWJjZ",
      "YWI=YWI=",
      "YW=",
      "====",
      "YW_j",
      // Not UTF-8: a stray byte, a character cut short, half a pair.
      b64(Uint8Array.of(0xff)),
      b64(Uint8Array.of(0xe2, 0x82)),
      b64(Uint8Array.of(0xed, 0xa0, 0x80)),
      // Control characters, C1 and DEL among them.
      ...["\u0000", "\t", "\n", "\r", "\u001b[31m", "\u001f", "\u007f", "\u0080", "\u009b31m", "\u009f"].map((control) => b64(`before${control}after`)),
    ];
    for (const value of bad) {
      expect(statusOf("state=idle", `state=blocked:msg=${value}`), `msg ${value}`).toEqual({ state: "idle" });
      expect(statusOf("state=idle", `state=blocked:title=${value}`), `title ${value}`).toEqual({ state: "idle" });
      expect(statusOf("state=idle", `state=clear:msg=${value}`), `clear ${value}`).toEqual({ state: "idle" });
    }
    expect(statusOf(`state=blocked:title=${b64("Deploy")}`)).toEqual({ state: "blocked" });
  });

  it("is dropped whole over a limit, and taken at the limit", () => {
    const taken = (report: string) => statusOf(report)?.state === "working";
    // The whole sequence has 4096 bytes: 7 before the pairs and 2 after them.
    const sequence = (bytes: number) => "state=working:x=".padEnd(bytes - 9, "a");
    expect([taken(sequence(4096)), taken(sequence(4097))]).toEqual([true, false]);
    expect([taken(`state=working:${"k".repeat(16)}=1`), taken(`state=working:${"k".repeat(17)}=1`)]).toEqual([true, false]);
    // 2732 characters can hold 2049 bytes, one over what a msg may have.
    const msg = (bytes: number) => `state=working:msg=${b64("m".repeat(bytes))}`;
    expect([taken(msg(2048)), taken(msg(2049)), taken(msg(2050))]).toEqual([true, false, false]);
    const title = (bytes: number) => `state=working:title=${b64("t".repeat(bytes))}`;
    expect([taken(title(192)), taken(title(193))]).toEqual([true, false]);
    // Their size as sent counts before anything else about them: a malformed one is only left out.
    expect([taken(`state=working:msg=${"%".repeat(2732)}`), taken(`state=working:msg=${"%".repeat(2733)}`)]).toEqual([true, false]);
    expect([taken(`state=working:title=${"%".repeat(256)}`), taken(`state=working:title=${"%".repeat(257)}`)]).toEqual([true, false]);
    expect([taken(`state=working:app=${"a".repeat(32)}`), taken(`state=working:app=${"a".repeat(33)}`)]).toEqual([true, false]);
    const id = (...segments: number[]) => `state=working:id=${segments.map((length) => "s".repeat(length)).join("/")}`;
    expect([taken(id(32)), taken(id(33))]).toEqual([true, false]);
    expect([taken(id(32, 32, 32, 29)), taken(id(32, 32, 32, 30))]).toEqual([true, false]);
    expect([taken(id(1, 1, 1, 1, 1, 1, 1, 1)), taken(id(1, 1, 1, 1, 1, 1, 1, 1, 1))]).toEqual([true, false]);
  });

  it("never takes a report with a bad id for the program's own", () => {
    for (const id of ["", "/", "/a", "a/", "a//b", "a b", "a,b", "a=b", "é", "a/b c"]) {
      expect(statusOf("state=idle", `state=blocked:id=${id}`), `id ${id}`).toEqual({ state: "idle" });
      expect(statusOf("state=idle", `state=clear:id=${id}`), `clear ${id}`).toEqual({ state: "idle" });
    }
    expect(statusOf("state=idle", "state=blocked:id=a//b:id=build/test_1.0+x-y")).toEqual({ state: "blocked" });
  });

  it("is shown as one short line without characters that hide or turn text", () => {
    const shown = (text: string) => statusOf(`state=working:msg=${b64(text)}`)?.msg;
    // Bidi overrides and isolates, zero-width characters, tags, a variation selector, a soft hyphen, a note's marks.
    expect(shown("run \u202egnp.\u202cexe \u2066x\u2069\u200e\u200f")).toBe("run gnp.exe x");
    expect(shown("a\u200bb\u200cc\u200dd\u2060e\ufefff\u00adg\u{e0041}\u{e007f}h\ufe0fi\ufff9\ufffb")).toBe("abcdefghi");
    // Line and paragraph separators are spaces, as is any other blank.
    expect(shown("  one\u2028two\u2029\u00a0\u3000three  ")).toBe("one two three");
    expect(shown("\u200b\u202e \u2069")).toBeUndefined();
    expect(shown("x".repeat(201))).toBe("x".repeat(200));
    // Never half an emoji.
    expect(shown("🙂".repeat(201))).toBe("🙂".repeat(200));
  });

  it("forgets a record and all beneath it on clear, and everything without an id", () => {
    const tree = ["state=error:id=build", "state=working:id=build/test", "state=working:id=build/test/unit", "state=idle:id=builder"];
    expect(statusOf(...tree, "state=clear:id=build")).toEqual({ state: "idle" });
    expect(statusOf(...tree, "state=clear:id=build/test")).toEqual({ state: "error" });
    // Nothing is known by that name.
    expect(statusOf(...tree, "state=clear:id=buil")).toEqual({ state: "working" });
    expect(statusOf("state=done", ...tree, "state=clear")).toBeNull();
  });

  it("goes by whatever is blocked, then the program itself, then its most telling part", () => {
    const parts = ["state=idle:id=a", "state=done:id=b", "state=error:id=c", "state=working:id=d"];
    expect(statusOf(...parts, "state=blocked:id=e:kind=auth", "state=idle")).toEqual({ state: "blocked", kind: "auth" });
    expect(statusOf("state=idle", ...parts)).toEqual({ state: "idle" });
    expect(statusOf(...parts)).toEqual({ state: "working" });
    expect(statusOf(...parts.slice(0, 3))).toEqual({ state: "error" });
    expect(statusOf(...parts.slice(0, 2))).toEqual({ state: "done" });
    expect(statusOf(...parts.slice(0, 1))).toEqual({ state: "idle" });
    // Of several alike the newest, updated ones included.
    const [one, two] = ["state=blocked:id=one:kind=question", "state=blocked:id=two:kind=permission"];
    expect(statusOf(one, two)?.kind).toBe("permission");
    expect(statusOf(one, two, one)?.kind).toBe("question");
  });

  it("names the program by the nearest record above one that doesn't", () => {
    const blocked = "state=blocked:id=build/test/unit";
    expect(statusOf("state=idle:app=root", "state=idle:id=build:app=make", blocked)?.app).toBe("make");
    expect(statusOf("state=idle:app=root", "state=idle:id=build", blocked)?.app).toBe("root");
    expect(statusOf("state=idle:app=root", `${blocked}:app=own`)?.app).toBe("own");
    expect(statusOf("state=idle:id=builder:app=other", blocked)).toEqual({ state: "blocked" });
  });

  it("keeps 256 records and lets go of the one updated longest ago", () => {
    const fill = (count: number) => Array.from({ length: count }, (_, index) => `state=idle:id=job${index}`);
    expect(statusOf("state=working:id=first", ...fill(255))).toEqual({ state: "working" });
    expect(statusOf("state=working:id=first", ...fill(256))).toEqual({ state: "idle" });
    // Said again, it is the newest.
    expect(statusOf("state=working:id=first", ...fill(255), "state=working:id=first", "state=idle:id=last")).toEqual({ state: "working" });
  });
});

describe("how long what a program said stands", () => {
  it("is over at the next prompt, but for a result", () => {
    for (const state of ["working", "blocked", "idle"]) {
      const records = told(`state=${state}`, "state=done:id=part");
      records.prompt();
      expect(records.current(), state).toEqual({ state: "done" });
    }
    const records = told("state=error:app=make");
    records.prompt();
    expect(records.current()).toEqual({ state: "error", app: "make" });
  });

  it("stands while the program holds the terminal, and is over once the shell has it again, but for a result", () => {
    for (const state of ["working", "blocked", "idle"]) {
      const records = told(`state=${state}`, "state=done:id=part");
      records.heldBy(CLI);
      expect(records.current(), state).toEqual({ state });
      records.heldBy(null);
      expect(records.current(), state).toEqual({ state: "done" });
    }
  });

  it("is over once another program has the terminal, results too, and not what that program said", () => {
    const records = told("state=done:app=one", "state=error:id=part", "state=working:id=other");
    // It has said something before anybody noticed that it has started.
    records.report("state=working:id=other:app=two", NEXT);
    records.heldBy(NEXT);
    expect(records.current()).toEqual({ state: "working", app: "two" });
    records.clear("other");
    expect(records.current()).toBeNull();
  });

  it("stands for what the terminal's own shell said while the shell is in front", () => {
    const records = new StatusRecords();
    records.report("state=working:app=deploy", null);
    records.heldBy(null);
    expect(records.current()).toEqual({ state: "working", app: "deploy" });
  });
});
