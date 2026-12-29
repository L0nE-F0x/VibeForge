import { randomBytes } from "node:crypto";
import os from "node:os";
import type { PhoneLine } from "./phone-call.js";
import type { PhoneScreen } from "./phone-screen.js";
import { PHONE_KEYS, sameMenu, screenMenu, type PhoneKeyName } from "../src/core/companion-keys.js";
import { buildDesk, COMPANION_RECENT_MS, deviceFor, deviceKeyHash, isCodingSession, newDeviceKey, phoneDoing, shellForegroundEngine, tailText, type DeskPayload, type DeskRun } from "../src/core/companion.js";
import { CompanionHttpError, startCompanionHttp, type CompanionActions, type CompanionHttp, type LaunchResult, type OrchestratorActions, type SessionPayload } from "../src/core/companion-http.js";
import { buildPhoneOrchestrator, orchestratorDictationWords, phoneWatch } from "../src/core/companion-orchestrator.js";
import { mayTryLocal } from "../src/shared/orchestrator-reflex.js";
import { describeError } from "../src/core/log.js";
import { canOrchestrate, type PlanSettingsContext } from "../src/core/orchestrator.js";
import { vocabularyPrompt } from "../src/shared/dictation.js";
import { readRunText } from "../src/core/run-storage.js";
import { RUN_FILES } from "../src/core/runs.js";
import type { TeamService } from "../src/core/team-service.js";
import type { PlanSummary } from "../src/core/plans.js";
import type { LiveSession, RunMeta } from "../src/core/types.js";
import type { CompanionStatus, Dictation } from "../src/shared/api.js";
import { KEYRING_TOKEN_SENTINEL, type AuditEvent } from "../src/shared/security.js";
import { scrubSecrets } from "../src/shared/secret-scrub.js";
import { splitPatch } from "../src/shared/review.js";
import { getsOn } from "../src/shared/waits.js";
import type { PtySupervisor } from "./supervisor.js";

/** A phone has no pane to measure, so a launched agent gets a modest terminal. */
const PHONE_SIZE = { cols: 100, rows: 32 };

export interface CompanionWire {
  service: TeamService;
  supervisor: PtySupervisor;
  /** The `companion/` directory shipped with the app. */
  root: string;
  icon: string | null;
  log: (line: string) => void;
  /** Plan limits as the desktop's live popover reads them (null when Settings leave them off). */
  plans: () => Promise<PlanSummary | null>;
  /** Speech recorded on the phone, turned into words by the desktop's own whisper (Settings → Voice). */
  hear: (pcm: Buffer, prompt: string) => Promise<Dictation>;
  /** Whether that can work here: whisper.cpp and a model. */
  canHear: () => boolean;
  /** This app's version: a phone page from another one loads itself again. */
  version?: string;
  /** A call with Viby made from the phone. */
  line?: PhoneLine;
  /** Live remote screen stream from the phone (wayvnc). */
  screen?: PhoneScreen;
  /** Decrypts `KEYRING_TOKEN_SENTINEL` when stored in OS Keyring. */
  resolveToken?: (stored: string) => string;
  /** Read-only Phone Mode (monitoring allowed, mutating POSTs blocked with 403). */
  readOnly?: () => boolean;
  /** Paused while VibeForge is locked (all `/api/*` except `/api/text` blocked with 423). */
  paused?: () => boolean;
  /**
   * Strict Offline (Settings → Security & privacy): nothing gets in either, so the page doesn't listen
   * at all while it is on, and its switch keeps its place for when Strict Offline is turned off.
   */
  offline?: () => boolean;
  /** A phone or desktop just paired, and the oldest paired devices it pushed out (at most 20 are kept). */
  paired?: (name: string, dropped: string[]) => void;
  /** Step-Up Auth active (blocks switching Viby to `never` from the phone). */
  isStepUpActive?: () => boolean;
  /** Local security audit sink. */
  onAudit?: (event: Omit<AuditEvent, "id" | "at">) => void;
}

let server: CompanionHttp | null = null;
let boundToken = "";
let status: CompanionStatus = { listening: false, url: null, error: null };
let job: Promise<void> = Promise.resolve();
/** Tries the port again while the page is on but couldn't listen (something else had the port). */
let retry: NodeJS.Timeout | null = null;
/** How long before trying again. Slow: the port is rarely freed in a hurry, and each try is logged. */
export const LISTEN_RETRY_MS = 30_000;
/** How many phones and desktops stay paired; the oldest is signed out by the next one. */
export const MAX_PAIRED = 20;

function enqueue(task: () => Promise<void>): Promise<void> {
  const run = job.then(task, task);
  job = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function companionStatus(): CompanionStatus {
  return { ...status, unsigned: server?.unsigned() ?? 0, codeExpiresAt: codeClock?.pairingCodeExpiresAt?.() ?? null };
}

/** Where the pairing code's time is kept (the service), for Settings → Phone & remote's countdown. */
let codeClock: Pick<TeamService, "pairingCodeExpiresAt"> | null = null;

/** Brings the page in line with Settings. The promise is for tests; the app doesn't wait on it. */
export function syncCompanion(wire: CompanionWire): Promise<void> {
  return enqueue(() => apply(wire));
}

function stopRetrying(): void {
  if (retry) clearTimeout(retry);
  retry = null;
}

/**
 * Ends the remote screen sessions that may no longer be open (Remote Screen switched off, VibeForge
 * locked with phone access paused, a phone removed). The lock calls this the moment it engages.
 */
export function recheckCompanionScreens(): void {
  server?.checkScreens();
}

export function stopCompanion(): Promise<void> {
  stopRetrying();
  return enqueue(async () => {
    await closeServer();
    boundToken = "";
    status = { listening: false, url: null, error: null };
  });
}

/** How long a stop waits for the phones it cut to finish closing. The port is free at once. */
const CLOSE_WAIT_MS = 2000;

async function closeServer(): Promise<void> {
  const current = server;
  server = null;
  if (!current) return;
  // Never longer than this: the next page (a new code, Off then On) and Quit wait in the same queue.
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([current.close(), new Promise<void>((done) => (timer = setTimeout(done, CLOSE_WAIT_MS)))]);
  clearTimeout(timer);
}

async function apply(wire: CompanionWire): Promise<void> {
  stopRetrying();
  codeClock = wire.service;
  const settings = wire.service.getSettings().companion;
  const url = `http://127.0.0.1:${settings.port}`;
  if (settings.enabled && !settings.token) {
    // The next settings event starts the page once a code exists.
    wire.service.saveSettings({ companion: { enabled: true } });
    return;
  }
  if (!settings.enabled || wire.offline?.()) {
    // Off, or Strict Offline: no port, so nothing reaches the page, the Remote screen or a call.
    // A call from the phone ends with it, rather than waiting for the phone to stop asking.
    if (server && wire.line?.on) wire.line.stop();
    await closeServer();
    boundToken = "";
    status = { listening: false, url: null, error: null };
    return;
  }
  const liveToken = wire.resolveToken ? wire.resolveToken(settings.token) : settings.token;
  if (!liveToken || liveToken === KEYRING_TOKEN_SENTINEL) {
    await closeServer();
    boundToken = "";
    status = { listening: false, url: null, error: "Phone pairing code is unavailable from the OS keyring." };
    wire.log("Phone page not started: pairing code could not be read from the OS keyring.");
    return;
  }
  if (server && status.listening && status.url === url && boundToken === liveToken) {
    // The same page goes on, but a phone removed just now, or Remote Screen switched off, ends its screen sessions.
    server.checkScreens();
    return;
  }
  await closeServer();
  try {
    server = await startCompanionHttp({
      port: settings.port,
      token: liveToken,
      root: wire.root,
      icon: wire.icon,
      actions: actionsFor(wire),
      language: () => wire.service.getSettings().language,
      version: wire.version,
      // The name Sync gives this machine, when it has one: the same computer under the same name.
      computer: () => wire.service.getSettings().sync.name || os.hostname(),
      readOnly: wire.readOnly,
      paused: wire.paused,
      onAudit: wire.onAudit,
      onLog: wire.log,
      // Pairing codes expire (Settings → Security & privacy): asked at each request, as the time runs out.
      // (A stand-in service in tests may not keep the time: then nothing expires.)
      codeExpired: () => wire.service.pairingCodeExpired?.() ?? false,
      screenOn: () => wire.service.getSettings().companion.screen === true,
      screenAvailable: () => Boolean(wire.screen?.supported()) && wire.service.getSettings().companion.screen === true,
      devices: {
        find: (key) => deviceFor(wire.service.getSettings().companion.devices ?? [], key),
        count: () => (wire.service.getSettings().companion.devices ?? []).length,
        has: (id) => (wire.service.getSettings().companion.devices ?? []).some((device) => device.id === id),
        add: (name) => {
          const key = newDeviceKey();
          const devices = wire.service.getSettings().companion.devices ?? [];
          const device = { id: randomBytes(6).toString("hex"), hash: deviceKeyHash(key), name, addedAt: new Date().toISOString() };
          // The oldest goes once there are 20, and the person is told which.
          const all = [...devices, device];
          const kept = all.slice(-MAX_PAIRED);
          const dropped = all.slice(0, all.length - kept.length).map((item) => item.name || "?");
          wire.service.saveSettings({ companion: { devices: kept } });
          wire.log(`Phone page: paired ${name}${dropped.length ? `, signed out the oldest (${dropped.join(", ")})` : ""}`);
          // Never silent: a device that can reach this computer now is worth knowing about.
          wire.paired?.(name, dropped);
          return key;
        },
      },
    });
    boundToken = liveToken;
    status = { listening: true, url, error: null };
    wire.log(`Phone page listening on ${url}`);
  } catch (error) {
    boundToken = "";
    status = { listening: false, url: null, error: describeError(error).split("\n")[0] };
    wire.log(`Phone page could not listen on ${url}: ${status.error}`);
    // The port may come free (another app quits, the last VibeForge finishes going): try again
    // while the page stays on. Any change to Settings tries at once anyway.
    retry = setTimeout(() => {
      retry = null;
      void syncCompanion(wire);
    }, LISTEN_RETRY_MS);
    retry.unref();
  }
}

function actionsFor(wire: CompanionWire): CompanionActions {
  const service = wire.service;
  return {
    desk: () => deskOf(service),
    session: (query) => sessionOf(service, wire.supervisor, query),
    send: (input) => sendTo(service, wire.supervisor, input),
    stop: async (ptyId) => {
      const live = codingSession(service, ptyId);
      if (!live) throw new Error("That session has ended.");
      // A run's terminal is its own; a shell is the person's, so only the CLI's turn is stopped there.
      if (live.kind === "run") {
        await service.killPty(ptyId);
        return;
      }
      const seen = await shellNow(service, wire.supervisor, ptyId);
      if (seen.where !== "cli") {
        if (seen.where === "shell") service.onPtyProgram(ptyId, seen.argv, seen.cwd);
        throw new Error("That session has ended.");
      }
      // A person, from the phone: like a key pressed at the terminal.
      service.onHumanInput(ptyId, "\x1b");
      await wire.supervisor.write(ptyId, "\x1b");
    },
    key: (input) => pressKey(service, wire.supervisor, input.ptyId, input.key),
    launch: async (input) => {
      const opts = {
        workspaceId: input.workspaceId,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.engineId ? { engineId: input.engineId } : {}),
        prompt: input.prompt,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.cliMode ? { cliMode: input.cliMode } : {}),
        ...(input.swarm ? { swarm: true } : {}),
        ...PHONE_SIZE,
      };
      const result = input.copy
        ? await service.startInCopy(opts)
        : input.agentId && !input.model && !input.effort && !input.cliMode && !input.swarm
          ? await service.launchAgent(input.workspaceId, input.agentId, input.prompt || null, PHONE_SIZE)
          : await service.startEngine({ ...opts, engineId: input.engineId || "" });
      if (input.autoReply && result.ptyId) {
        try {
          service.orchestrator.crew.setAutoReply(result.ptyId, true);
        } catch {
          // Best-effort auto-reply opt-in; ignore if the session already ended.
        }
      }
      return { ptyId: result.ptyId, runId: result.runId };
    },
    diff: async ({ kind, id }) => {
      const scrub = service.getSettings().security.secretScrubbing !== false;
      const capPatch = (raw: string) => {
        const cleaned = scrub ? scrubSecrets(raw) : raw;
        const max = 512 * 1024;
        return cleaned.length > max ? { patch: cleaned.slice(0, max), truncated: true } : { patch: cleaned, truncated: false };
      };
      if (kind === "task") {
        const task = service.listTasks().find((item) => item.id === id);
        if (!task) throw new Error("That task no longer exists.");
        const review = await service.taskCopyDiff(id);
        const { patch, truncated } = capPatch(review.patch);
        return {
          kind,
          id,
          title: task.title,
          patch,
          files: review.files.map((f) => ({ path: f.path, status: f.oldPath ? "R" : "M" })),
          canApply: Boolean(task.copy),
          ...(truncated ? { truncated: true } : {}),
        };
      }
      if (kind === "routine") {
        const routine = service.listRoutines().find((item) => item.id === id);
        if (!routine) throw new Error("That routine no longer exists.");
        const review = await service.routineCopyDiff(id);
        const { patch, truncated } = capPatch(review.patch);
        return {
          kind,
          id,
          title: routine.name,
          patch,
          files: review.files.map((f) => ({ path: f.path, status: f.oldPath ? "R" : "M" })),
          canApply: Boolean(routine.copy),
          ...(truncated ? { truncated: true } : {}),
        };
      }
      if (kind === "copy") {
        const review = await service.orchestratorCopyDiff(id);
        const { patch, truncated } = capPatch(review.patch);
        return {
          kind,
          id,
          title: id,
          patch,
          files: review.files.map((f) => ({ path: f.path, status: f.oldPath ? "R" : "M" })),
          canApply: true,
          ...(truncated ? { truncated: true } : {}),
        };
      }
      const bundle = await service.loadRun(id);
      const raw = await service.runDiff(id, "saved");
      const { patch, truncated } = capPatch(raw);
      const files = splitPatch(patch).files.map((f) => ({ path: f.path, status: f.status }));
      return {
        kind: "run",
        id,
        title: bundle.run.title,
        patch,
        files,
        canApply: false,
        ...(truncated ? { truncated: true } : {}),
      };
    },
    applyCopy: async ({ kind, id, skip }) => {
      const result =
        kind === "task"
          ? await service.applyTaskCopy(id, skip)
          : kind === "routine"
            ? await service.applyRoutineCopy(id, skip)
            : await service.orchestratorApplyCopy(id, skip);
      return {
        applied: result.files.length,
        ...(result.conflicts.length ? { conflicts: result.conflicts } : {}),
      };
    },
    discardCopy: async ({ kind, id }) => {
      if (kind === "task") await service.discardTaskCopy(id);
      else if (kind === "routine") await service.discardRoutineCopy(id);
      else await service.orchestratorDiscardCopy(id);
      return { ok: true };
    },
    plans: () => wire.plans(),
    orchestrator: orchestratorFor(wire),
    rambles: {
      meta: () => service.rambleMeta(wire.canHear()),
      inbox: () => service.listRambles(),
      distill: (input) => service.distillRamble(input),
      update: (id, patch) => service.updateRamble(id, patch),
      remove: (id) => {
        service.deleteRamble(id);
      },
      sendToViby: (id) => {
        service.sendRambleToViby(id);
      },
    },
    ...(wire.line ? { call: wire.line } : {}),
    ...(wire.screen ? { screen: wire.screen } : {}),
    hear: async (pcm) => {
      const workspaces = service.listWorkspaces().workspaces.map((item) => item.name);
      const prompt = vocabularyPrompt(
        orchestratorDictationWords({
          // A list that can't be read just now gives no words, rather than no hearing at all.
          agents: wordsFrom(() => service.listAgents().map((agent) => agent.name)),
          routines: wordsFrom(() => service.listRoutines().map((routine) => routine.name)),
          skills: wordsFrom(() => service.listSkills().map((skill) => skill.name)),
          copies: wordsFrom(() => (service.orchestratorView().copies ?? []).map((copy) => copy.name)),
          tasks: wordsFrom(() => service.listTasks().slice(0, 20).map((task) => task.title)),
          engines: service.listEngines().map((engine) => engine.label),
          workspaces,
        }),
      );
      const heard = await wire.hear(pcm, prompt);
      return { text: heard.text, empty: heard.empty };
    },
  };
}

/** How long whether the computer can hear the phone is trusted: the page asks every two seconds. */
const HEAR_CHECK_MS = 10_000;

/** The desktop's Orchestrator view, as the phone works it: the same desk, the same calls. */
export function orchestratorFor(wire: Pick<CompanionWire, "service" | "canHear" | "log" | "line" | "screen" | "isStepUpActive" | "onAudit">): OrchestratorActions {
  const service = wire.service;
  let hearing = { at: 0, can: false };
  return {
    view: () => {
      const now = Date.now();
      if (now - hearing.at > HEAR_CHECK_MS) hearing = { at: now, can: wire.canHear() };
      const view = service.orchestratorView();
      const engines = service.listEngines();
      const all = service.getSettings();
      const settings: PlanSettingsContext = {
        viby: {
          planner: view.engineId,
          pickedEngine: all.orchestrator.engine,
          mode: all.orchestrator.mode,
          terse: all.orchestrator.terse,
          model: all.orchestrator.model,
          effort: all.orchestrator.effort ?? "",
          projectsFolder: all.orchestrator.projectsFolder,
          computer: all.computerUse,
          availablePlanners: engines.filter(canOrchestrate).map((item) => ({
            id: item.id,
            label: item.label,
            available: item.available,
            models: [],
            efforts: [],
          })),
        },
        local: {
          enabled: all.local.enabled,
          active: all.local.active,
          overrideAgents: all.local.overrideAgents,
          url: all.local.url,
          model: all.local.model,
          vibyModel: all.local.vibyModel,
          viby: all.local.viby,
          harness: all.local.harness,
        },
        voice: {
          ready: hearing.can,
          activeModel: all.voice.model,
          pickedModel: all.voice.model,
          installedModels: [],
          runtimes: { whisperServer: false, whisperCli: false, sherpa: false, recorder: null, piper: false },
          language: all.voice.language,
          talkBack: all.voice.talkBack,
          talkOver: all.voice.talkOver,
          activeSpeaker: all.voice.speaker,
          pickedSpeaker: all.voice.speaker,
          installedVoices: [],
          keys: all.voice.keys,
          mouseButton: all.voice.mouseButton,
          sendButton: all.voice.sendButton,
          agent: all.voice.agent,
        },
        app: {
          defaultEngine: all.defaultEngine,
          defaultShell: all.defaultShell,
          theme: all.theme,
          language: all.language,
          terminalFontSize: all.terminalFontSize,
          terminalFontFamily: all.terminalFontFamily,
          notify: all.notify,
          sounds: all.sounds,
          tray: all.tray,
          closeToTray: all.closeToTray,
          usage: all.usage,
          poolUsage: all.poolUsage,
          planLimits: all.planLimits,
          quotaAlerts: all.quotaAlerts,
          activity: all.activity,
          checkUpdates: all.checkUpdates,
          companion: { enabled: all.companion.enabled, port: all.companion.port, nudges: all.companion.nudges, screen: all.companion.screen },
          sync: { enabled: all.sync.enabled, name: all.sync.name },
          agentTalk: all.agentTalk,
          keepRuns: all.keepRuns,
          rail: all.rail,
          terminalPassthrough: all.terminalPassthrough,
          zergMode: all.zergMode,
        },
        security: all.security,
      };
      return buildPhoneOrchestrator({
        view,
        engines,
        workspaces: service.listWorkspaces().workspaces,
        live: service.liveForView(),
        hear: hearing.can,
        call: hearing.can && Boolean(wire.line?.canTalk()),
        // The Screen button: only where Settings → Phone has Remote Screen on and this desktop can show its screen.
        screen: Boolean(wire.screen?.supported()) && all.companion.screen === true,
        agents: service.listAgents().map((a) => ({ id: a.id, name: a.name, engine: a.engine, places: a.places, skills: a.skills })),
        skills: service.listSkills().map((s) => ({ id: s.id, name: s.name, description: s.description })),
        tasks: service.listTasks().map((t) => ({ id: t.id, title: t.title, status: t.status, agentId: t.agentId, workspaceId: t.workspaceId })),
        routines: service.listRoutines().map((r) => ({ id: r.id, name: r.name, schedule: r.description, enabled: r.enabled, agentId: r.agentId })),
        chats: service.listChats().map((c) => ({ id: c.id, title: c.title, engine: c.engine, agentId: c.agentId, live: c.live })),
        runs: service.listRuns({ limit: 40 }).map((r) => ({
          id: r.id,
          title: r.title,
          status: r.status,
          engine: r.engine,
          origin: r.origin,
          opened: Boolean(r.openedAt),
          changes: r.changes,
        })),
        settings,
      });
    },
    ask: (text, images) => {
      // The answer takes a while (one turn of the planning CLI). It arrives as a turn the page polls for.
      if (service.orchestratorView().thinking) throw new Error("Viby is still answering. Wait for it, or stop it.");
      const askPhone = (words: string, pics?: string[]) =>
        service.orchestrator?.ask ? service.orchestrator.ask(words, null, pics, "phone") : service.orchestratorAsk(words, null, pics);
      const trimmed = text.trim();
      if (!images?.length && mayTryLocal(trimmed)) {
        void service
          .orchestratorQuickAct(text, null)
          .then((acted) => {
            if (!acted.handled) return askPhone(text);
          })
          .catch((error: unknown) => wire.log(`Orchestrator, asked from the phone: ${describeError(error).split("\n")[0]}`));
        return;
      }
      void askPhone(text, images).catch((error: unknown) => wire.log(`Orchestrator, asked from the phone: ${describeError(error).split("\n")[0]}`));
    },
    imageData: (name) => service.orchestratorImageData(name),
    stopThinking: () => service.orchestratorStopThinking(),
    clear: () => service.orchestratorClear(),
    run: (turnId) => service.orchestratorRun(turnId),
    cancel: (turnId) => service.orchestratorCancel(turnId),
    editStep: (turnId, stepId, patch) => service.orchestratorEditStep(turnId, stepId, patch),
    removeStep: (turnId, stepId) => service.orchestratorRemoveStep(turnId, stepId),
    selectThread: (threadId) => service.orchestratorSelectThread(threadId),
    deleteThread: (threadId) => {
      service.orchestratorDeleteThread(threadId);
    },
    readMemory: () => service.orchestratorReadMemory(),
    writeMemory: (text) => service.orchestratorWriteMemory(text),
    react: (turnId, reaction) => service.orchestrator.react(turnId, reaction),
    reminder: (id, answer) => void (answer === "done" ? service.orchestrator.reminders.done(id) : service.orchestrator.reminders.snooze(id, new Date(Date.now() + answer * 60_000))),
    answer: async (id, text) => {
      const { crew } = service.orchestrator;
      if (await crew.respond(id, "send", text)) return;
      // Still open: it was the words that were refused.
      const open = service.orchestratorCallState().turns.some((turn) => turn.note?.question === id && crew.holds(turn));
      throw open ? new CompanionHttpError("phone.error.answerRefused", 400) : new Error("That question isn't open any more.");
    },
    dismiss: async (id) => {
      if (!(await service.orchestrator.crew.respond(id, "dismiss"))) throw new Error("That question isn't open any more.");
    },
    watch: (words) => {
      const watch = service.orchestrator.watch.view();
      return watch && phoneWatch(watch, words);
    },
    stopWatch: (id) => {
      const { watch } = service.orchestrator;
      // The page may show one that is over: another may have begun on the computer since.
      if (watch.current()?.id !== id) throw new Error("I'm not keeping watch right now.");
      watch.stop();
    },
    setAutoReply: async (ptyId, enabled) => {
      const live = codingSession(service, ptyId);
      if (!live) throw new Error("That session has ended.");
      const crew = service.orchestrator.crew;
      if (typeof crew.setAutoReply === "function") {
        const result = crew.setAutoReply(ptyId, enabled);
        if (!result.ok) throw new Error(result.error);
        return;
      }
      if (!(await crew.respond(ptyId, enabled ? "auto" : "pause"))) {
        throw new Error("Could not change auto-reply for that session.");
      }
    },
    settings: (patch) => {
      const current = service.getSettings().orchestrator;
      if (patch.mode === "never" && current.mode !== "never" && wire.isStepUpActive?.()) {
        wire.onAudit?.({
          category: "phone",
          action: "orchestrator.settings",
          outcome: "denied",
          summary: "Blocked phone request to switch Viby to never-ask while Step-Up Auth is active.",
        });
        throw new Error("Confirm your passcode to make this change.");
      }
      let next = current;
      if (patch.engine && patch.engine !== current.engine) {
        const row = service.listEngines().find((engine) => engine.id === patch.engine);
        if (!row || !canOrchestrate(row)) throw new CompanionHttpError("phone.error.invalid", 400);
        // Another planner starts on its own default model, as in the desktop's view.
        next = { ...next, engine: row.id, model: "" };
      }
      if (patch.mode) next = { ...next, mode: patch.mode };
      if (next !== current) service.saveSettings({ orchestrator: next });
    },
  };
}

/** The live session behind `ptyId`, while a coding CLI holds it. A bare shell is never typed into from the phone. */
function codingSession(service: TeamService, ptyId: string | null | undefined): LiveSession | undefined {
  if (!ptyId) return undefined;
  const live = service.liveForView().find((session) => session.ptyId === ptyId);
  return live && isCodingSession(live) ? live : undefined;
}

/** The questions CLIs asked Viby that wait for the person. One it is answering by itself doesn't. */
function questionsOf(service: TeamService): NonNullable<DeskPayload["questions"]> {
  return service.orchestratorCallState().turns.flatMap((turn) => {
    const { note } = service.orchestrator.crew.visible(turn, () => false);
    if (!note?.crew?.pending || note.crew.alone) return [];
    return [{ id: note.crew.id, engine: note.engine, workspace: note.workspace }];
  });
}

/** What Viby on watch leaves to the person. Not a CLI's prompt or a question to Viby: the page tells of those by themselves, watch or not. */
function needsOf(service: TeamService): NonNullable<DeskPayload["needs"]> {
  const log = service.orchestrator.watch.current()?.log ?? [];
  return log.filter(({ ask, key }) => key && ask !== "prompt" && !key.startsWith("question:")).map(({ at, name = "" }) => ({ at, name }));
}

function deskOf(service: TeamService): DeskPayload {
  const now = service.now().getTime();
  const recent = service.listRuns({
    status: ["exited", "stopped", "failed"],
    since: new Date(now - COMPANION_RECENT_MS).toISOString(),
    limit: 80,
  });
  return buildDesk({
    workspaces: service.listWorkspaces().workspaces,
    agents: service.listAgents(),
    engines: service.listEngines().map((engine) => ({ id: engine.id, label: engine.label, available: engine.available })),
    live: service.liveForView(),
    recent: recent.map(toDeskRun),
    questions: questionsOf(service),
    needs: needsOf(service),
    nudges: service.getSettings().companion.nudges,
    now,
  });
}

function toDeskRun(run: RunMeta): DeskRun {
  return {
    id: run.id,
    title: run.title,
    agentId: run.agentId,
    engine: run.engine,
    cwd: run.cwd,
    workspaceId: run.workspaceId,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    changes: run.changes,
    status: run.status,
  };
}

async function sessionOf(service: TeamService, supervisor: PtySupervisor, query: { ptyId: string; runId: string }): Promise<SessionPayload> {
  const live = codingSession(service, query.ptyId) ?? codingSession(service, query.runId ? service.ptyByRun.get(query.runId) : null);
  // A shell's run belongs to the CLI that was in it; once the CLI quits, the shell's next run is another one.
  const run = service.findRun(live?.runId || query.runId || "");
  if (!live && !run) throw new Error("That session is gone.");
  let screen = "";
  if (live) {
    try {
      screen = await supervisor.screen(live.ptyId);
    } catch {
      screen = "";
    }
  }
  if (!screen.trim() && run?.dir) screen = readRunText(run.dir, RUN_FILES.transcript);
  const agentId = live?.agentId || run?.agentId;
  const agent = agentId ? service.getAgent(agentId) : null;
  const engineId = live?.programEngineId || run?.engine || "";
  const engine = engineId ? service.listEngines().find((item) => item.id === engineId)?.label || engineId : "";
  const title = agent?.name || live?.program || live?.title || run?.title || "Session";
  return {
    ptyId: live?.ptyId ?? null,
    runId: run?.id ?? live?.runId ?? null,
    title,
    detail: engine && engine !== title ? engine : "",
    state: live ? (getsOn(live) ? "working" : "waiting") : "done",
    doing: live && phoneDoing(live),
    changes: run?.changes ?? null,
    screen: tailText(screen, 160, 20_000),
    canSend: Boolean(live) || Boolean(run),
    stop: !live ? null : live.kind === "run" ? "end" : "interrupt",
    choices: live ? (screenMenu(screen)?.choices ?? []) : [],
    keys: Boolean(live),
  };
}

/** How long a CLI is given to draw what a number key did, before the menu is read again. */
const MENU_SETTLE_MS = 450;

/**
 * A key from the phone, into the CLI's terminal as if typed there. Never into a bare shell.
 * A number picks that option: most CLIs take it at once; one that only moves its highlight to it
 * (the same menu still showing, that option now highlighted) gets the Enter that confirms it.
 */
async function pressKey(service: TeamService, supervisor: PtySupervisor, ptyId: string, key: PhoneKeyName): Promise<void> {
  const live = codingSession(service, ptyId);
  if (!live) throw new Error("That session has ended.");
  if (live.kind === "shell") {
    const seen = await shellNow(service, supervisor, ptyId);
    if (seen.where !== "cli") {
      if (seen.where === "shell") service.onPtyProgram(ptyId, seen.argv, seen.cwd);
      throw new Error("That session has ended.");
    }
  }
  const data = PHONE_KEYS[key];
  const before = /^[1-9]$/.test(key) ? screenMenu(await supervisor.screen(ptyId).catch(() => "")) : null;
  // A person, from the phone: like a key pressed at the terminal.
  service.onHumanInput(ptyId, data);
  await supervisor.write(ptyId, data);
  if (!before) return;
  await new Promise((resolve) => setTimeout(resolve, MENU_SETTLE_MS));
  const after = screenMenu(await supervisor.screen(ptyId).catch(() => ""));
  if (sameMenu(before, after) && after?.selected === key && before.selected !== null) {
    service.onHumanInput(ptyId, "\r");
    await supervisor.write(ptyId, "\r");
  }
}

/** The shell's foreground right now, not the host's last poll. "unknown" means the read failed. */
async function shellNow(
  service: TeamService,
  supervisor: PtySupervisor,
  ptyId: string,
): Promise<{ where: "cli" | "shell" | "unknown"; argv: string[] | null; cwd: string | null }> {
  const seen = await supervisor.foreground(ptyId);
  return { where: shellForegroundEngine(seen, service.store.readEngineRows()), argv: seen.argv, cwd: seen.cwd };
}

async function sendTo(
  service: TeamService,
  supervisor: PtySupervisor,
  input: { ptyId: string; runId: string; text: string; force: boolean },
): Promise<{ working: true } | ({ working: false } & LaunchResult)> {
  let live = codingSession(service, input.ptyId) ?? codingSession(service, input.runId ? service.ptyByRun.get(input.runId) : null);
  if (live?.kind === "shell") {
    const seen = await shellNow(service, supervisor, live.ptyId);
    if (seen.where === "unknown") throw new Error("That session is still closing.");
    if (seen.where !== "cli") {
      // The poll can still say the CLI is here for a second after it has returned to the shell.
      service.onPtyProgram(live.ptyId, seen.argv, seen.cwd);
      live = undefined;
    }
  }
  if (live) {
    if (live.working && !input.force) return { working: true };
    if (live.chatId) await service.sendChat(live.chatId, input.text, PHONE_SIZE);
    else {
      // A person, from the phone: like typing in the terminal.
      service.onHumanInput(live.ptyId, "\r");
      await supervisor.send(live.ptyId, input.text);
    }
    return { working: false, ptyId: live.ptyId, runId: live.runId ?? input.runId };
  }
  // The CLI has ended (or quit back to its shell): pick its session up again, with this as the next instruction.
  if (!input.runId || !service.findRun(input.runId)) throw new Error("That session has ended.");
  const result = await service.continueRun(input.runId, PHONE_SIZE, input.text);
  return { working: false, ptyId: result.ptyId, runId: result.runId };
}

/** Names from a list that may not be readable just now: none from it then. */
function wordsFrom(read: () => string[]): string[] {
  try {
    return read();
  } catch {
    return [];
  }
}
