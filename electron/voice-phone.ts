import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { controlSocketPath } from "../src/core/control.js";
import { whichBin } from "../src/core/engines.js";
import type { MainText } from "../src/core/main-text.js";
import type { CompanionWire } from "./companion.js";
import type { MainContext } from "./main-context.js";
import type { Note, Notify } from "./notify.js";
import type { PhoneLine } from "./phone-call.js";
import type { PhoneScreen } from "./phone-screen.js";
import type { SecurityController } from "./security.js";
import type { Stats } from "./stats.js";
import { Voice } from "./voice.js";

// Voice (dictation, spoken answers, the keybindings) and the phone page, wired to the rest of the
// main process.

export function makeVoice(ctx: MainContext, security?: Pick<SecurityController, "isStrictOffline">): Voice {
  const { log, roots, send } = ctx;
  return new Voice({
    log,
    home: os.homedir(),
    dataRoot: roots.dataRoot,
    appRoot: ctx.appRoot,
    settings: () => ctx.svc().getSettings().voice,
    resolveBin: (bin) => whichBin(bin),
    state: (state) => send("voice", state),
    // At the limit the window finishes the recording, as if the dictate key had been let go.
    full: () => send("voice-command", { action: "stop" }),
    // For the end-to-end tests: a limit of a few seconds instead of 15 minutes.
    ...(Number(process.env.VIBEFORGE_VOICE_MAX_SECONDS) > 0 ? { maxSeconds: Number(process.env.VIBEFORGE_VOICE_MAX_SECONDS) } : {}),
    changed: () => send("changed", ["voice"]),
    speaking: () => send("changed", ["voice"]),
    // Settings' language, or the desktop's: a voice in it is preferred.
    language: () => {
      const chosen = ctx.service?.getSettings().language ?? "system";
      return (chosen === "system" ? app.getLocale() : chosen).slice(0, 2).toLowerCase();
    },
    controlSocket: controlSocketPath(roots.dataRoot, process.env.XDG_RUNTIME_DIR, process.getuid?.() ?? 0),
    // The installed launcher when it is on PATH (it is a link to scripts/vibeforge), else the script itself.
    launcher: () => (whichBin("vibeforge") ? "vibeforge" : path.join(ctx.appRoot, "scripts", "vibeforge")),
    ...(security ? { offline: () => security.isStrictOffline() } : {}),
  });
}

/** What the phone page's server is handed; made again whenever Settings change. */
export function companionWire(
  ctx: MainContext,
  stats: Pick<Stats, "planSummary">,
  voice: Pick<Voice, "transcribe" | "canTranscribe">,
  line?: PhoneLine,
  security?: Pick<SecurityController, "resolveCompanionToken" | "isCompanionReadOnly" | "isCompanionPaused" | "isStepUpActive" | "audit" | "isStrictOffline">,
  screen?: PhoneScreen,
  notify?: Notify,
): CompanionWire {
  return {
    service: ctx.svc(),
    supervisor: ctx.supervisor,
    root: path.join(ctx.appRoot, "companion"),
    icon: path.join(ctx.appRoot, "companion", "icons", "icon-512.png"),
    log: (line: string) => ctx.log.info(line),
    plans: () => stats.planSummary(false),
    hear: (pcm: Buffer, prompt: string) => voice.transcribe(pcm, prompt),
    canHear: () => voice.canTranscribe(),
    version: app.getVersion(),
    ...(line ? { line } : {}),
    ...(screen ? { screen } : {}),
    ...(security
      ? {
          resolveToken: (stored) => security.resolveCompanionToken(stored),
          readOnly: () => security.isCompanionReadOnly(),
          paused: () => security.isCompanionPaused(),
          offline: () => security.isStrictOffline(),
          isStepUpActive: () => security.isStepUpActive(),
          onAudit: (event) => void security.audit(event),
        }
      : {}),
    ...(notify ? { paired: (name: string, dropped: string[]) => notify(pairedNote(ctx.words, name, dropped)) } : {}),
  };
}

/**
 * What a new pairing says, whatever Settings → Notifications says about runs: on the desktop while
 * VibeForge is in the background, as a note inside it while you use it, and redacted while it is
 * locked (notify.ts). A click opens Settings → Phone & remote, where the device can be removed.
 */
export function pairedNote(words: Pick<MainText, "say">, name: string, dropped: string[]): Note {
  return {
    title: words.say("main.phonePaired"),
    body: dropped.length ? words.say("main.phonePairedDropped", { name, oldest: dropped.join(", ") }) : words.say("main.phonePairedBody", { name }),
    route: { view: "settings", section: "phone" },
  };
}
