import { promptAnswer, readPromptMenu, type PromptMenu } from "../../shared/prompt-menu.js";
import type { DeskHost } from "./types.js";

/** After a key the screen is looked at this often, this many times at most, for what it did. */
const LOOK_MS = 60;
const LOOKS = 40;

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const normWords = (text: string) => text.replace(/\s+/g, " ").trim();
const menuSignature = (menu: PromptMenu | null) =>
  menu
    ? JSON.stringify([
        normWords(menu.asks.join(" ")),
        menu.options.map((option) => [option.number, normWords([option.label, option.more ?? ""].join(" "))]),
      ])
    : "";
/** What a prompt asks and offers, without which answer is highlighted (tolerating minor soft-wrap reflows). */
const same = (a: PromptMenu, b: PromptMenu | null) => menuSignature(a) === menuSignature(b);

/** What the CLI in a terminal asks right now, when it shows a menu for it. */
export async function openMenu(host: Pick<DeskHost, "look">, ptyId: string): Promise<PromptMenu | null> {
  const look = await host.look?.(ptyId).catch(() => null);
  return look ? readPromptMenu(look.rows) : null;
}

/**
 * Answers a prompt that was read earlier, and only that one: the highlight goes to the answer that
 * was meant, a row at a time, and Enter follows once it is there. Each key goes in only while
 * exactly what was read last is still on the screen, so another prompt, or the input box that came
 * back, never gets it. Nothing is pressed for an answer that holds for more than this once.
 * `signal` stops it before the next key. The answer it gave, in the CLI's words. Throws, saying why, when it gave none.
 */
export async function answerPrompt(host: Pick<DeskHost, "look" | "press">, ptyId: string, asked: PromptMenu, said: string, signal?: AbortSignal): Promise<string> {
  let menu = await openMenu(host, ptyId);
  if (!menu || !same(asked, menu)) throw new Error("It doesn't ask that any more.");
  const to = promptAnswer(menu, said);
  if (to < 0) throw new Error("It offers no answer like that for just this once.");
  for (;;) {
    const here: PromptMenu = menu;
    if (signal?.aborted) throw new Error("The watch was over, so nothing was answered.");
    const key = here.at === to ? ENTER : here.at < to ? DOWN : UP;
    if (!(await host.press?.(ptyId, key, here.rows, true).catch(() => false))) throw new Error("Its screen changed just then, so nothing was answered.");
    let after: PromptMenu | null = here;
    for (let looks = 0; looks < LOOKS && after && same(here, after) && after.at === here.at; looks += 1) {
      if (looks) await pause(LOOK_MS);
      after = await openMenu(host, ptyId);
    }
    const stands = after !== null && same(here, after) && after.at === here.at;
    if (key === ENTER) {
      if (stands) throw new Error("It still asks after Enter.");
      return here.options[to].label;
    }
    // One row further each time, or nothing says where the highlight went.
    if (!after || !same(here, after) || after.at !== here.at + (key === DOWN ? 1 : -1)) throw new Error("Its highlight didn't go where it should, so nothing was answered.");
    menu = after;
  }
}
