import { describe, expect, it, vi } from "vitest";
import { answerPrompt, openMenu } from "../../src/core/service/prompt-answer.js";
import { fakeClis, type Cli, type CliKind } from "./fixtures/fake-clis.js";

const KINDS = ["claude", "codex", "agy"] as const;

/** A CLI in the middle of a turn that asks whether it may run a command. */
async function asking(kind: CliKind, prompt: Parameters<Cli["show"]>[0] = "approval", steps?: string[]) {
  const w = fakeClis();
  const { pty, cli } = await w.start(kind, { steps });
  const { host } = w.ctx;
  cli.key("Do the work\r");
  if (prompt) cli.show(prompt);
  const menu = (await openMenu(host, pty))!;
  const keys: string[] = [];
  const press = host.press!;
  host.press = async (ptyId, key, rows, forMenu) => {
    const pressed = await press(ptyId, key, rows, forMenu);
    keys.push(`${JSON.stringify(key).slice(1, -1)}${pressed ? "" : " refused"}`);
    return pressed;
  };
  const answers = () => cli.received.slice(1).map(({ text, how }) => [text, how]);
  return { host, pty, cli, menu, keys, answers };
}

describe("answering a CLI's prompt", () => {
  it.each(KINDS)("%s: a yes is Enter on the yes for this once", async (kind) => {
    const { host, pty, cli, menu, keys, answers } = await asking(kind);
    expect(await answerPrompt(host, pty, menu, "yes")).toMatch(/^Yes/);
    expect(keys).toEqual(["\\r"]);
    expect(answers()).toEqual([[expect.stringMatching(/^Yes(?:, proceed|, run command)?$/), "approval"]]);
    expect(cli.state).toMatchObject({ prompt: null, working: true });
  });

  it.each(KINDS)("%s: a no goes down to the last answer, row by row", async (kind) => {
    const { host, pty, cli, menu, keys, answers } = await asking(kind);
    expect(await answerPrompt(host, pty, menu, "no")).toMatch(/^No/);
    expect(keys).toEqual([...Array(menu.options.length - 1).fill("\\u001b[B"), "\\r"]);
    expect(answers()).toEqual([[expect.stringMatching(/^No/), "approval"]]);
    expect(cli.state).toMatchObject({ prompt: null, working: false });
  });

  it.each(KINDS)("%s: never the answer that says yes for good, whatever it is called", async (kind) => {
    const { host, pty, cli, menu, keys } = await asking(kind);
    for (const said of ["2", "always", "yes, always", "enter", ""]) await expect(answerPrompt(host, pty, menu, said)).rejects.toThrow("no answer like that");
    expect(keys).toEqual([]);
    expect(cli.state.prompt).toBe("approval");
  });

  it("goes up as well, and picks an answer to a question by its number", async () => {
    const { host, pty, cli, menu, keys, answers } = await asking("claude", "question");
    cli.key("\x1b[B");
    cli.key("\x1b[B");
    expect(await answerPrompt(host, pty, menu, "2")).toBe("Blue");
    expect(keys).toEqual(["\\u001b[A", "\\r"]);
    expect(answers()).toEqual([["Blue", "question"]]);
  });

  it("answers Antigravity's trust question, which has no numbers", async () => {
    const { host, pty, menu, keys, cli } = await asking("agy", "trust");
    expect(await answerPrompt(host, pty, menu, "yes")).toBe("Yes, I trust this folder");
    expect(keys).toEqual(["\\r"]);
    expect(cli.state.prompt).toBeNull();
  });

  it("presses nothing once it asks something else, or nothing", async () => {
    const { host, pty, cli, menu, keys } = await asking("claude");
    cli.show("question");
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("It doesn't ask that any more.");
    cli.show(null);
    cli.draft("half a thought of mine");
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("It doesn't ask that any more.");
    expect(keys).toEqual([]);
    expect(cli.received).toHaveLength(1);
  });

  it("lets go when a person is quicker: their draft under the prompt isn't sent", async () => {
    const { host, pty, cli, menu, keys } = await asking("claude");
    cli.show(null);
    cli.draft("half a thought of mine");
    cli.show("approval");
    const look = host.look!;
    vi.spyOn(host, "look").mockImplementationOnce(async (ptyId) => {
      const seen = await look(ptyId);
      // They press Enter between the look and the key.
      cli.key("\r");
      return seen;
    });
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("Its screen changed just then");
    expect(keys).toEqual(["\\r refused"]);
    expect(cli.screen().rows.join("\n")).toContain("half a thought of mine");
    expect(cli.received.map(({ how }) => how)).toEqual(["idle", "approval"]);
  });

  /** Its next command, and the prompt for that one. */
  const next = (cli: Cli) => {
    cli.show(null);
    cli.step();
    cli.show("approval");
  };

  it.each(KINDS)("%s: a yes for one command never goes to the next, whose answers are the same", async (kind) => {
    const { host, pty, cli, menu, keys, answers } = await asking(kind, "approval", ["npm test", "npm run deploy"]);
    const look = host.look!;
    vi.spyOn(host, "look").mockImplementationOnce(async (ptyId) => {
      const seen = await look(ptyId);
      // Somebody answers it between the look and the key, and the next one opens.
      next(cli);
      return seen;
    });
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("Its screen changed just then");
    expect(keys).toEqual(["\\r refused"]);
    expect(answers()).toEqual([]);
    expect(cli.screen().rows.join("\n")).toContain("npm run deploy");
  });

  it("stops when the next prompt opens while it goes to the answer, wherever the highlight is there", async () => {
    const { host, pty, cli, menu, answers } = await asking("claude", "approval", ["npm test", "npm run deploy"]);
    const press = host.press!;
    host.press = async (...args) => {
      const pressed = await press(...args);
      host.press = press;
      next(cli);
      cli.key("\x1b[B");
      return pressed;
    };
    await expect(answerPrompt(host, pty, menu, "no")).rejects.toThrow("didn't go where it should");
    expect(answers()).toEqual([]);
    expect(cli.state.prompt).toBe("approval");
  });

  it("stops when somebody else moves the highlight", async () => {
    const { host, pty, cli, menu, answers } = await asking("claude");
    const press = host.press!;
    host.press = async (...args) => {
      const pressed = await press(...args);
      cli.key("\x1b[B");
      return pressed;
    };
    await expect(answerPrompt(host, pty, menu, "no")).rejects.toThrow("didn't go where it should");
    expect(answers()).toEqual([]);
  });

  it("says so when Enter does nothing, or no key gets there", async () => {
    const { host, pty, menu, answers } = await asking("codex");
    host.press = async () => true;
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("It still asks after Enter.");
    await expect(answerPrompt(host, pty, menu, "no")).rejects.toThrow("didn't go where it should");
    host.press = async () => {
      throw new Error("The terminal host is gone.");
    };
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("Its screen changed just then");
    host.press = undefined;
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("Its screen changed just then");
    host.look = undefined;
    await expect(answerPrompt(host, pty, menu, "yes")).rejects.toThrow("It doesn't ask that any more.");
    expect(answers()).toEqual([]);
  });
});
