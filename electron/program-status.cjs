// @ts-check
"use strict";
// What the programs in a terminal say they are doing (OSC 7501, the Program Status Protocol, rev
// 0.4: https://www.superlogical.com/rex/docs/build/program-status). The records of one terminal,
// kept by the spec's rules, and the one status VibeForge makes of them. There is no terminal in
// here: pty-host.cjs hands over each report its mirror reads. A report is a program's word about
// itself, so nothing in it is trusted.

const { isUtf8 } = require("buffer");

/** @import { ProgramStatus } from "../src/shared/terminal-look.js" */

/** The states a report may have, the most telling last. */
const STATES = /** @type {const} */ (["idle", "done", "error", "working", "blocked"]);
/** What a program leaves behind for a person to find. The other states are over once it has gone. */
const RESULTS = new Set(["done", "error"]);
const KINDS = /** @type {const} */ (["permission", "question", "auth"]);

// The spec's limits. A report over any of them is dropped whole.
/** Bytes in a whole report, less the `ESC ] 7501 ;` and `ESC \` around the part that arrives here. */
const MOST_BYTES = 4096 - "\x1b]7501;\x1b\\".length;
const MOST_KEY = 16;
/** Characters in a value as it was sent. Any other key may fill what the report has room for. */
const MOST_VALUE = new Map([["id", 128], ["app", 32], ["msg", 2732], ["title", 256]]);
/** Bytes of text in `msg` and `title`. */
const MOST_MSG = 2048;
const MOST_TITLE = 192;
const MOST_RECORDS = 256;
/** Characters of a `msg` that are kept: it is shown on one line. */
const SHOWN = 200;

const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
/** Up to eight levels of names, as in "build/test". */
const ID = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
const APP = /^[A-Za-z0-9_.+-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/** Characters that turn the text around them or can't be seen: bidi controls, joiners, tags, selectors. */
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * What a program last reported under one id.
 * @typedef {object} StatusRecord
 * @property {ProgramStatus["state"]} state
 * @property {ProgramStatus["kind"]} kind
 * @property {string} msg  Ready to show; empty without one.
 * @property {string} app  Empty without one.
 * @property {number | null} by  Who held the terminal when it came in, as heldBy counts them.
 */

/**
 * The pairs of a report, or null when one is over a limit. A malformed pair is left out, and of a
 * repeated key the last one counts.
 * @param {string} data
 * @returns {Map<string, string> | null}
 */
function pairsOf(data) {
  if (Buffer.byteLength(data) > MOST_BYTES) return null;
  /** @type {Map<string, string>} */
  const pairs = new Map();
  for (const pair of data.split(":")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (key.length > MOST_KEY || value.length > (MOST_VALUE.get(key) ?? MOST_BYTES)) return null;
    // A bad id stays in and is refused below: left out, it would make this the root's report.
    if (key === "id" || VALUE.test(value)) pairs.set(key, value);
  }
  return pairs;
}

/**
 * The text of a base64 value, or null when it isn't one line of text: that drops the whole report.
 * @param {string} value
 * @param {number} most  Bytes it may have.
 */
function textOf(value, most) {
  if (!BASE64.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > most || !isUtf8(bytes)) return null;
  const text = bytes.toString("utf8");
  return CONTROL.test(text) ? null : text;
}

/**
 * A program's words as people and a planner may read them: one short line, nothing hidden in it.
 * @param {string} text
 */
function shown(text) {
  return [...text.replace(HIDDEN, "").replace(/\s+/g, " ").trim()].slice(0, SHOWN).join("");
}

/** The status records of one terminal. */
class StatusRecords {
  constructor() {
    /**
     * By id, the one updated longest ago first. The root record's id is "".
     * @type {Map<string, StatusRecord>}
     */
    this.records = new Map();
  }

  /**
   * Take in a report: what stood between `7501;` and the end of the sequence. The whole of it is
   * checked before any record is touched.
   * @param {string} data
   * @param {number | null} by  Who holds the terminal now (see heldBy).
   */
  report(data, by) {
    const pairs = pairsOf(data);
    if (!pairs) return;
    const id = pairs.get("id");
    if (id !== undefined && !ID.test(id)) return;
    const msg = textOf(pairs.get("msg") ?? "", MOST_MSG);
    // VibeForge shows no title, but a bad one drops the report like a bad msg does.
    if (msg === null || textOf(pairs.get("title") ?? "", MOST_TITLE) === null) return;
    if (pairs.get("state") === "clear") this.clear(id);
    else this.keep(id ?? "", pairs, shown(msg), by);
  }

  /**
   * Put a report in place of the one before it under the same id.
   * @param {string} id
   * @param {Map<string, string>} pairs
   * @param {string} msg
   * @param {number | null} by
   */
  keep(id, pairs, msg, by) {
    const state = STATES.find((each) => each === pairs.get("state"));
    if (!state) return;
    const kind = state === "blocked" ? KINDS.find((each) => each === pairs.get("kind")) : undefined;
    const app = pairs.get("app") ?? "";
    // Taken out first, so that it goes in as the newest.
    this.records.delete(id);
    this.records.set(id, { state, kind, msg, app: APP.test(app) ? app : "", by });
    const [oldest] = this.records.keys();
    if (this.records.size > MOST_RECORDS) this.records.delete(oldest);
  }

  /**
   * Remove a record and every one beneath it, or all of them without an id.
   * @param {string} [id]
   */
  clear(id = "") {
    this.drop((_, each) => !id || each === id || each.startsWith(`${id}/`));
  }

  /** A shell prompt began: what ran before it is over. The results it left stay. */
  prompt() {
    this.drop((record) => !RESULTS.has(record.state));
  }

  /**
   * Who holds the terminal now: the process group of a program, or null for the terminal's own
   * shell. What others said they were doing is over. The results they left (done, error) stay at a
   * prompt, and go once another program runs, whose own they would pass for.
   * @param {number | null} holder
   */
  heldBy(holder) {
    this.drop((record) => record.by !== holder && (holder !== null || !RESULTS.has(record.state)));
  }

  /**
   * The status VibeForge goes by: a record that is blocked, else the root's, else the most telling
   * one of the rest. Of several alike it is the newest. Null without records.
   * @returns {ProgramStatus | null}
   */
  current() {
    const newest = [...this.records].reverse();
    const found =
      newest.find(([, record]) => record.state === "blocked") ??
      newest.find(([id]) => !id) ??
      newest.sort(([, a], [, b]) => STATES.indexOf(b.state) - STATES.indexOf(a.state))[0];
    if (!found) return null;
    const [id, { state, kind, msg }] = found;
    const app = this.appOf(id);
    return { state, ...(kind ? { kind } : {}), ...(msg ? { msg } : {}), ...(app ? { app } : {}) };
  }

  /**
   * The program a record is about: its own `app`, else that of the nearest record above it.
   * @param {string} id
   * @returns {string}
   */
  appOf(id) {
    const app = this.records.get(id)?.app ?? "";
    return app || !id ? app : this.appOf(id.slice(0, Math.max(0, id.lastIndexOf("/"))));
  }

  /** @param {(record: StatusRecord, id: string) => boolean} over */
  drop(over) {
    for (const [id, record] of this.records) if (over(record, id)) this.records.delete(id);
  }
}

module.exports = { StatusRecords };
