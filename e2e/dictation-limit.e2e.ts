// Scenario: a long dictation (3.43). The founder's report of 2026-12-18: a recording stopped at
// 2:59 and everything said after that was lost without a word. Dictation now runs for 15 minutes,
// is heard in pieces cut at its pauses, and finishes by itself at the limit, saying so. Here the
// limit is 2 seconds (VIBEFORGE_VOICE_MAX_SECONDS), the microphone is a stand-in that delivers
// about 40 seconds of loud noise and pauses each second, and whisper-cli is a stand-in that
// answers "Piece N." for each piece it is given.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

/** 10 s of noise and 1 s of silence, four times a second: 16 kHz mono s16le, far faster than speech. */
const RECORDER = "while :; do head -c 320000 /dev/urandom; head -c 32000 /dev/zero; sleep 0.25; done";

const WHISPER = `n=$(( $(cat "$HOME/whisper-calls" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$HOME/whisper-calls"
while [ "$#" -gt 0 ]; do [ "$1" = "-f" ] && wc -c < "$2" >> "$HOME/whisper-sizes"; shift; done
echo " Piece $n."`;

test("a dictation that reaches the limit finishes by itself, is heard in pieces, and says why it stopped", async () => {
  const app = await launchApp({
    settings: { voice: { model: "", language: "en", talkBack: false } },
    programs: { "whisper-cli": WHISPER },
    env: {
      VIBEFORGE_VOICE_RECORDER: RECORDER,
      // No whisper-server, even where the machine has one: the stand-in whisper-cli hears everything.
      VIBEFORGE_WHISPER_SERVER: "no-whisper-server",
      VIBEFORGE_VOICE_MAX_SECONDS: "2",
    },
  });
  // A model for the stand-in to "load": found by its name and size, never read.
  fs.mkdirSync(path.join(app.paths.data, "models"), { recursive: true });
  fs.writeFileSync(path.join(app.paths.data, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
  await app.restart();

  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  await app.waitFor(`Boolean(document.querySelector(".voice-try .mic"))`, { what: "Settings → Voice's try-it line and its mic" });
  await app.waitFor(`!document.querySelector(".voice-try .mic")?.disabled`, { what: "dictation to be ready" });

  // A click (not a hold) keeps it listening until it is clicked again: here nobody clicks.
  await app.click({ name: /Click to dictate/, within: ".voice-try" });
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
  // The limit closes the microphone and the window finishes the recording on its own.
  await app.waitFor(`!document.querySelector(".listening")`, { what: "the recording to finish by itself at the limit", timeoutMs: 20_000 });
  await app.waitFor(`/Piece 1\\./.test(document.querySelector(".voice-try")?.innerText ?? "")`, { what: "the words in the try-it line" });

  // Heard in pieces, in order, each no longer than whisper's 30 s window, and joined with a space.
  const heard = await app.text(".voice-try");
  const calls = Number(fs.readFileSync(path.join(app.paths.home, "whisper-calls"), "utf8"));
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(heard.trim()).toBe(Array.from({ length: calls }, (_, i) => `Piece ${i + 1}.`).join(" "));
  const sizes = fs.readFileSync(path.join(app.paths.home, "whisper-sizes"), "utf8").trim().split("\n").map(Number);
  expect(sizes).toHaveLength(calls);
  for (const size of sizes) expect(size).toBeLessThanOrEqual(44 + 30 * 32_000);

  // And it says why it stopped, in the window or as a desktop notification.
  await app.waitFor(async () => (await app.text("body")).includes("Dictation stopped at its 15-minute limit"), { what: "the note that the limit was reached" });

  expect(app.pageErrors).toEqual([]);
});
