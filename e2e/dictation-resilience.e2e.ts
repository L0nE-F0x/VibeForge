// Scenario: a dictation that goes wrong partway (audit M-4, M-16, L-24). A piece whisper can't hear
// no longer loses the rest: what was heard goes in with […] where it wasn't, and Try again hears
// the whole recording once more. A microphone that stops by itself finishes the dictation at once,
// saying so. And Cancel works while the words are still being worked out, not only while recording.
// The microphone is a stand-in (VIBEFORGE_VOICE_RECORDER) and whisper-cli is a stand-in script.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

/** Loud noise with a second of silence after each 20 s: about 42 s in a moment, so two pieces. */
const TWO_PIECES = "head -c 640000 /dev/urandom; head -c 64000 /dev/zero; head -c 640000 /dev/urandom; exec sleep 60";

/** Fails the second piece of the first try, and hears every piece after that. */
const FLAKY_WHISPER = `n=$(( $(cat "$HOME/whisper-calls" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$HOME/whisper-calls"
[ "$n" = 2 ] && { echo "whisper: out of memory" >&2; exit 1; }
echo " Piece $n."`;

async function dictationApp(recorder: string, whisper: string) {
  const app = await launchApp({
    settings: { voice: { model: "", language: "en", talkBack: false } },
    programs: { "whisper-cli": whisper },
    env: { VIBEFORGE_VOICE_RECORDER: recorder, VIBEFORGE_WHISPER_SERVER: "no-whisper-server" },
  });
  fs.mkdirSync(path.join(app.paths.data, "models"), { recursive: true });
  fs.writeFileSync(path.join(app.paths.data, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
  await app.restart();
  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  await app.waitFor(`Boolean(document.querySelector(".voice-try .mic")) && !document.querySelector(".voice-try .mic").disabled`, { what: "Settings → Voice's mic to be ready" });
  return app;
}

test("a piece that can't be heard is marked, and Try again hears the whole recording", async () => {
  const app = await dictationApp(TWO_PIECES, FLAKY_WHISPER);
  await app.click({ name: /Click to dictate/, within: ".voice-try" });
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
  // Let the stand-in deliver its 42 s, then finish with Done.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await app.click({ name: "Done", within: ".listening" });
  await app.waitFor(`/Piece 1\\. \\[…\\]/.test(document.querySelector(".voice-try")?.innerText ?? "")`, { what: "the heard piece and the gap mark", timeoutMs: 20_000 });
  await app.waitFor(async () => (await app.text("body")).includes("1 part of the dictation couldn't be heard"), { what: "the note about the gap" });
  await app.click({ name: "Try again", within: ".toast-more" });
  await app.waitFor(async () => (await app.text("body")).includes("Heard again and copied"), { what: "the whole recording heard again", timeoutMs: 20_000 });
  expect(Number(fs.readFileSync(path.join(app.paths.home, "whisper-calls"), "utf8"))).toBe(4);
  expect(app.pageErrors).toEqual([]);
});

test("a microphone that stops by itself finishes the dictation at once, with what was said", async () => {
  const app = await dictationApp("head -c 96000 /dev/urandom; sleep 0.5; echo 'stream error: device unplugged' >&2; exit 1", `echo " Said before it went."`);
  await app.click({ name: /Click to dictate/, within: ".voice-try" });
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
  // Nobody clicks Done: the microphone going ends it.
  await app.waitFor(`!document.querySelector(".listening")`, { what: "the dictation to finish by itself", timeoutMs: 15_000 });
  await app.waitFor(`/Said before it went\\./.test(document.querySelector(".voice-try")?.innerText ?? "")`, { what: "the words said before the microphone stopped" });
  await app.waitFor(async () => (await app.text("body")).includes("The microphone stopped"), { what: "the note that the microphone stopped" });
  expect(app.pageErrors).toEqual([]);
});

test("Cancel stops a dictation while its words are still being worked out", async () => {
  const app = await dictationApp("head -c 96000 /dev/urandom; exec sleep 60", `touch "$HOME/whisper-started"; exec sleep 60`);
  await app.click({ name: /Click to dictate/, within: ".voice-try" });
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
  await new Promise((resolve) => setTimeout(resolve, 800));
  await app.click({ name: "Done", within: ".listening" });
  await app.waitFor(() => fs.existsSync(path.join(app.paths.home, "whisper-started")), { what: "whisper-cli to start", timeoutMs: 15_000 });
  // Turning speech into text, and Cancel is still there.
  await app.click({ name: "Cancel", within: ".listening" });
  await app.waitFor(`!document.querySelector(".listening")`, { what: "the bar to go at once", timeoutMs: 3000 });
  expect((await app.text(".voice-try")).includes("Piece")).toBe(false);
  // The next dictation starts: it isn't "Still turning the last recording into text".
  await app.click({ name: /Click to dictate/, within: ".voice-try" });
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the next dictation's listening bar" });
  await app.click({ name: "Cancel", within: ".listening" });
  expect(app.pageErrors).toEqual([]);
});
