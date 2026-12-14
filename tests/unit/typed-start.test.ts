import { describe, expect, it } from "vitest";
import { commandListed, typeOpening, type TypedStartIo } from "../../src/core/service/typed-start.js";

const LIMITS = { lookMs: 1, menuMs: 3, againMs: 1, tries: 4, restMs: 1 };

/** A CLI's input as a terminal shows it: a menu under what is typed, once its commands have loaded. */
function cli(opts: { loadedAt?: number; knows?: string[]; trustUntil?: number; closesAt?: number; typingUntil?: number; readyAt?: number; menu?: string; typesAlong?: boolean } = {}) {
  let now = 0;
  let input = "";
  const sent: string[] = [];
  const writes: string[] = [];
  const asking = () => now < (opts.trustUntil ?? 0);
  const io: TypedStartIo = {
    screen: async () => {
      if (opts.menu) return opts.menu;
      if (asking()) return "Accessing workspace:\n/tmp/new\n\nDo you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n";
      const loaded = now >= (opts.loadedAt ?? 0);
      const row = (opts.knows ?? ["/swarm"]).find((name) => input && name.startsWith(input));
      const menu = !input.startsWith("/") ? "? for shortcuts" : loaded && row ? `> ${row}  (Preview) Run a swarm of workers` : "  No matches";
      return `Antigravity CLI\n────\n> ${input}\n────\n${menu}`;
    },
    ready: async () => now >= (opts.readyAt ?? 0),
    write: async (data) => {
      if (asking()) throw new Error("typed into a question");
      writes.push(data);
      for (const char of data) {
        if (char === "\x7f") input = input.slice(0, -1);
        else if (char === "\r") {
          sent.push(input);
          input = "";
        } else input += char;
      }
    },
    paste: async (text, enter) => {
      if (asking()) throw new Error("pasted into a question");
      input += text;
      if (enter) {
        sent.push(input);
        input = "";
      }
    },
    alive: () => now < (opts.closesAt ?? Number.POSITIVE_INFINITY),
    personTyping: () => now < (opts.typingUntil ?? 0) || Boolean(opts.typesAlong && input),
    sleep: async (ms) => {
      now += ms;
    },
  };
  return { io, sent, writes, input: () => input, now: () => now };
}

const JOB = { command: "/swarm", rest: "Build the menu.\n\nThen the shop.", enter: true };

describe("a command typed as a CLI's first words", () => {
  it("types it, sees the menu list it, then sends it with the whole job", async () => {
    const { io, sent } = cli();
    expect(await typeOpening(io, JOB, LIMITS)).toBe("command");
    expect(sent).toEqual(["/swarm Build the menu.\n\nThen the shop."]);
  });

  it("rubs it out and tries again while the CLI is still loading its commands", async () => {
    const { io, sent, writes } = cli({ loadedAt: 8 });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("command");
    expect(sent).toEqual(["/swarm Build the menu.\n\nThen the shop."]);
    expect(writes.filter((data) => data === "\x7f".repeat(6)).length).toBeGreaterThan(0);
  });

  it("never types while the CLI asks something, however long a person takes to answer", async () => {
    const { io, sent, now } = cli({ trustUntil: 500 });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("command");
    expect(now()).toBeGreaterThanOrEqual(500);
    expect(sent).toHaveLength(1);
  });

  it("waits for a copy's setup to finish and for a person to finish typing", async () => {
    const setup = cli({ readyAt: 300 });
    expect(await typeOpening(setup.io, JOB, LIMITS)).toBe("command");
    expect(setup.now()).toBeGreaterThanOrEqual(300);
    const person = cli({ typingUntil: 200 });
    expect(await typeOpening(person.io, JOB, LIMITS)).toBe("command");
    expect(person.now()).toBeGreaterThanOrEqual(200);
  });

  it("gives the job as plain words when the CLI never offers the command, and says so", async () => {
    const { io, sent } = cli({ knows: ["/help"] });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("plain");
    expect(sent).toEqual(["/swarm Build the menu.\n\nThen the shop."]);
  });

  it("never types into a numbered menu it doesn't know, where Enter would pick a row", async () => {
    const { io, sent, writes } = cli({ menu: "  Update available! 0.177 -> 0.178\n\n› 1. Update now\n  2. Skip\n  3. Skip until next version\n\n  Press enter to continue", closesAt: 200 });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("ended");
    expect(writes).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("presses no Enter on a screen that never showed what was typed", async () => {
    const { io, sent } = cli({ menu: "What's new\n\n  Press any key" });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("lost");
    expect(sent).toEqual([]);
  });

  it("leaves the input to a person who starts typing in it", async () => {
    const { io, sent, writes } = cli({ typesAlong: true });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("lost");
    expect(sent).toEqual([]);
    expect(writes).toEqual(["/swarm"]);
  });

  it("stops when the CLI closes", async () => {
    const { io, sent } = cli({ trustUntil: 1000, closesAt: 50 });
    expect(await typeOpening(io, JOB, LIMITS)).toBe("ended");
    expect(sent).toEqual([]);
  });

  it("leaves the command in the input when there is no job yet, and presses Enter on one that stands alone", async () => {
    const waiting = cli();
    expect(await typeOpening(waiting.io, { command: "/swarm", rest: "", enter: false }, LIMITS)).toBe("command");
    expect(waiting.sent).toEqual([]);
    expect(waiting.input()).toBe("/swarm ");
    const alone = cli({ knows: ["/status"] });
    expect(await typeOpening(alone.io, { command: "/status", rest: "", enter: true }, LIMITS)).toBe("command");
    expect(alone.sent).toEqual(["/status"]);
  });
});

describe("whether a menu lists a command", () => {
  it("reads each CLI's menu", () => {
    expect(commandListed("> /swarm\n────\n> /swarm  (Preview & Quota Heavy) Run a swarm of workers", "/swarm")).toBe(true);
    expect(commandListed("› /plan  switch to Plan mode                 \n────\n› /plan\n", "/plan")).toBe(true);
    expect(commandListed(" │ > /swarm                                   │\n │   → swarm       [on|off] | <task> — Toggle swarm mode │", "/swarm")).toBe(true);
  });

  it("doesn't take what was typed, or another command, for a menu row", () => {
    expect(commandListed("> /swarm\n────\n  No matches", "/swarm")).toBe(false);
    expect(commandListed(" │ > /swarm                                   │", "/swarm")).toBe(false);
    expect(commandListed("> /swarmstatus  Show the swarm", "/swarm")).toBe(false);
    expect(commandListed("", "/swarm")).toBe(false);
  });
});
