import { ageWords } from "../shared/messages.js";

// What coding CLIs are doing and how long things have gone on, in words: for CLIs and for Viby's
// planner, so in English. The window says the same from its own catalogs. Pure.

/** How long something has gone on: "just now" is a point in time. */
export const spanWords = (ms: number) => (ms < 60_000 ? "less than a minute" : ageWords(ms));

/** When something was. */
export const whenWords = (ms: number) => `${ageWords(ms)}${ms >= 60_000 ? " ago" : ""}`;
