import { ageWords } from "../shared/messages.js";
import { cutText } from "../shared/text.js";
import type { Doing, Wait } from "../shared/waits.js";

// What coding CLIs are doing and how long things have gone on, in words: for CLIs and for Viby's
// planner, so in English. The window says the same from its own catalogs. Pure.

/** How long something has gone on: "just now" is a point in time. */
export const spanWords = (ms: number) => (ms < 60_000 ? "less than a minute" : ageWords(ms));

/** When something was. */
export const whenWords = (ms: number) => `${ageWords(ms)}${ms >= 60_000 ? " ago" : ""}`;

/** What a CLI is doing: "working for 12 minutes", "finished its turn 5 minutes ago". `since`: how long ago that began (ms), when that is known. */
export function doingWords({ doing, since, background }: { doing: Doing; since?: number; background?: number }): string {
  const long = since === undefined ? "" : ` for ${spanWords(since)}`;
  const commands = !background ? "what it started" : background === 1 ? "a command it started" : `${background} commands it started`;
  switch (doing) {
    case "working":
      return `working${long}`;
    case "stuck":
      return `in a turn that has shown nothing new${long}, maybe stuck`;
    case "needsYou":
      return "waits for the person at a prompt";
    case "waiting":
      return `waits for an answer${long}`;
    case "background":
      return `its turn is over, ${commands} still run${background === 1 || !background ? "s" : ""}`;
    case "finished":
      return `finished its turn${since === undefined ? "" : ` ${whenWords(since)}`}`;
    case "ready":
      return "ready, nothing asked of it yet";
  }
}

/** The open questions: who waits for whom, for how long. `words`: whether one's own words are for this reader. */
export function waitLines(waits: readonly Wait[], now: number, name: (id: string) => string, words: (wait: Wait) => boolean = () => true): string[] {
  return waits.map((wait) => `${name(wait.from)} has waited ${spanWords(now - wait.since)} for ${name(wait.to)} (${wait.id})${words(wait) ? `: "${cutText(wait.began, 140)}"` : ""}`);
}

/** Those that wait in a circle, a line each: "claude waits for codex, codex waits for claude". */
export function ringLines(rings: readonly string[][], name: (id: string) => string): string[] {
  return rings.map((ring) => ring.map((id, at) => `${name(id)} waits for ${name(ring[(at + 1) % ring.length])}`).join(", "));
}

/** "12s", "3m 4s", "1.5h", "12:34": time that passes says nothing about getting on. */
const CLOCK = /\b\d+(?:[.,]\d+)?\s?(?:ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hrs?|hours?)\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
/** What turns in place: Braille dots, and the stars and circles CLIs animate. */
const SPINNER = /[\u2800-\u28ff·✢✳✶✻✽*•◦◐◓◑◒◴◷◶◵⣾⣽⣻⢿⡿⣟⣯⣷]/gu;

/** A screen without what changes by itself while nothing gets done: clocks, spinners and the tips a CLI shows meanwhile. */
export function withoutClocks(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\W*(?:Tip|Hint)s?:/i.test(line))
    .join("\n")
    .replace(CLOCK, "")
    .replace(SPINNER, "")
    .replace(/[ \t\u00a0]+/g, "");
}
