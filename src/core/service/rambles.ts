// RambleDesk: owns `~/.config/vibeforge/rambles/inbox.json` and runs read-only, tools-off
// distillation through the user's chosen signed-in CLI (or configured Local AI server).

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cleanModel, effortLevels, startEfforts, type PlannerModel } from "../../shared/launch-options.js";
import { LOCAL_ENGINE_ID, vibyLocalModel } from "../../shared/local.js";
import {
  companyForEngine,
  formatRambleForViby,
  isRambleTargetKind,
  isSafeRambleId,
  RAMBLE_DISTILL_SCHEMA,
  RAMBLE_INBOX_CAP,
  RAMBLE_NOTE_MAX,
  RAMBLE_PROMPT_MAX,
  RAMBLE_SOURCES_CAP,
  RAMBLE_TITLE_MAX,
  RAMBLE_TRANSCRIPT_MAX,
  STRICT_RAMBLE_DISTILL_SCHEMA,
  type RambleDistillInput,
  type RambleEngineOption,
  type RambleItem,
  type RambleItemPatch,
  type RambleMeta,
  type RambleSummary,
} from "../../shared/rambles.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { upgradeCodexExecArgs } from "../codex-effort.js";
import { writeJson } from "../fsx.js";
import { runLocalBrain, type LocalBrainRunner } from "../local.js";
import { brainKind, KNOWN_MODELS, plannerChoices, withModels } from "../orchestrator.js";
import { parseRambleDistillOutput, rambleDistillArgs, rambleDistillRules, rambleDistillUserText, resolveRambleItems } from "../rambles.js";
import type { ServiceCore } from "./core.js";
import { spawnBrain, type BrainRunner, type OrchestratorDesk } from "./orchestrator.js";
import type { Deleted } from "./types.js";

/** One distillation CLI turn gets up to 2 minutes before timing out. */
const DISTILL_TIMEOUT_MS = 120_000;

/** How long the phone's choice of CLIs waits for one CLI to list its models. The phone gives up on the whole answer after 12 s. */
const MODELS_WAIT_MS = 4_000;

interface ProcessedSource {
  sourceId: string;
  itemIds: string[];
  at: string;
}

interface RambleStoreFile {
  version: 1;
  items: RambleItem[];
  processedSources: ProcessedSource[];
}

function normalizeRambleItem(value: unknown): RambleItem | null {
  const item = value as Partial<RambleItem> | null;
  if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || typeof item.title !== "string" || typeof item.prompt !== "string") {
    return null;
  }
  const now = new Date().toISOString();
  return {
    id: item.id,
    sourceId: typeof item.sourceId === "string" ? item.sourceId : "",
    title: item.title,
    workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : null,
    targetName: typeof item.targetName === "string" ? item.targetName : "",
    targetKind: isRambleTargetKind(item.targetKind) ? item.targetKind : "existing",
    prompt: item.prompt,
    transcript: typeof item.transcript === "string" ? item.transcript : "",
    distilledBy:
      item.distilledBy && typeof item.distilledBy.engineId === "string"
        ? item.distilledBy
        : { engineId: "", engineLabel: "", model: "", effort: "" },
    recordedAt: typeof item.recordedAt === "string" ? item.recordedAt : now,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
    ...(typeof item.durationSec === "number" ? { durationSec: item.durationSec } : {}),
    ...(typeof item.note === "string" ? { note: item.note } : {}),
  };
}

function isProcessedSource(value: unknown): value is ProcessedSource {
  const entry = value as Partial<ProcessedSource> | null;
  return Boolean(
    entry &&
      typeof entry.sourceId === "string" &&
      entry.sourceId &&
      Array.isArray(entry.itemIds) &&
      entry.itemIds.every((id) => typeof id === "string") &&
      typeof entry.at === "string",
  );
}

export class RambleDesk {
  runner: BrainRunner = spawnBrain;
  localRunner: LocalBrainRunner = runLocalBrain;
  private schemaWritten = false;
  private readonly inFlight = new Map<string, Promise<{ items: RambleItem[]; duplicate?: boolean }>>();
  /** Engines being asked for their models right now (see modelsSoon). */
  private readonly askedModels = new Map<string, Promise<PlannerModel[]>>();

  constructor(
    private readonly core: ServiceCore,
    private readonly orchestrator: OrchestratorDesk,
  ) {}

  private get dir(): string {
    return path.join(this.core.options.configRoot, "rambles");
  }

  private get file(): string {
    return path.join(this.dir, "inbox.json");
  }

  private get workDir(): string {
    return path.join(this.core.options.dataRoot, "rambles", "work");
  }

  private quarantineCorrupt(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backup = `${this.file}.corrupt-${stamp}`;
      fs.renameSync(this.file, backup);
      try {
        fs.chmodSync(backup, 0o600);
      } catch {
        /* best effort */
      }
      this.core.options.host.logWarn?.(`RambleVibes: quarantined unreadable inbox.json to ${path.basename(backup)}`);
    } catch {
      /* best effort */
    }
  }

  private read(): RambleStoreFile {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, items: [], processedSources: [] };
      return { version: 1, items: [], processedSources: [] };
    }
    let raw: Partial<RambleStoreFile> | null = null;
    try {
      raw = JSON.parse(text) as Partial<RambleStoreFile> | null;
    } catch {
      this.quarantineCorrupt();
      return { version: 1, items: [], processedSources: [] };
    }
    if (!raw || typeof raw !== "object") {
      this.quarantineCorrupt();
      return { version: 1, items: [], processedSources: [] };
    }
    return {
      version: 1,
      items: Array.isArray(raw.items) ? raw.items.map(normalizeRambleItem).filter((item): item is RambleItem => item !== null) : [],
      processedSources: Array.isArray(raw.processedSources) ? raw.processedSources.filter(isProcessedSource) : [],
    };
  }

  private write(data: RambleStoreFile): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    writeJson(this.file, {
      version: 1,
      items: data.items.slice(0, RAMBLE_INBOX_CAP),
      processedSources: data.processedSources.slice(-RAMBLE_SOURCES_CAP),
    });
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* ignore on platforms without chmod semantics */
    }
    this.core.emit("rambles", "orchestrator");
  }

  private ensureWorkSchema(): { work: string; schemaFile: string } {
    const work = this.workDir;
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    const schemaFile = path.join(work, "ramble-schema.json");
    if (!this.schemaWritten || !fs.existsSync(schemaFile)) {
      fs.writeFileSync(schemaFile, JSON.stringify(STRICT_RAMBLE_DISTILL_SCHEMA), { mode: 0o600 });
      this.schemaWritten = true;
    }
    return { work, schemaFile };
  }

  list(): RambleItem[] {
    return this.read().items;
  }

  count(): number {
    return this.read().items.length;
  }

  summaries(limit = 10): RambleSummary[] {
    return this.read()
      .items.slice(0, limit)
      .map((item) => ({ title: item.title, targetName: item.targetName, targetKind: item.targetKind }));
  }

  /** An engine's models if it lists them within {@link MODELS_WAIT_MS}, else none. One that still hangs isn't asked again meanwhile. */
  private modelsSoon(engineId: string): Promise<PlannerModel[]> {
    let asked = this.askedModels.get(engineId);
    if (!asked) {
      asked = this.orchestrator
        .modelChoices(engineId)
        .catch(() => [])
        .finally(() => this.askedModels.delete(engineId));
      this.askedModels.set(engineId, asked);
    }
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<PlannerModel[]>((resolve) => {
      timer = setTimeout(() => resolve([]), MODELS_WAIT_MS);
    });
    return Promise.race([asked, enough]).finally(() => clearTimeout(timer));
  }

  async meta(canHear: boolean): Promise<RambleMeta> {
    const settings = this.core.store.readSettings();
    const listedEngines = this.core.listEngines();
    const plannerRows = plannerChoices(listedEngines, settings.orchestrator.engine);
    // Asked side by side, and only for a moment each: a CLI that hangs over its list must not keep the
    // phone from the rest. What it answers later is there the next time.
    const engines: RambleEngineOption[] = await Promise.all(
      plannerRows.map(async (row) => {
        const kind = brainKind(row);
        const known = kind ? KNOWN_MODELS[kind] : undefined;
        let models = known ? known.map((id) => ({ id })) : [];
        if (row.available && (kind === "codex" || !known)) {
          const discovered = await this.modelsSoon(row.id);
          if (discovered.length) models = discovered;
        }
        const efforts = [...(kind === "codex" ? startEfforts({ ...row, ...withModels(row, models) }, "") : effortLevels(row))];
        return { id: row.id, label: row.label, company: companyForEngine(row), available: row.available, models, efforts };
      }),
    );
    if (settings.local.enabled) {
      const localBrain = this.core.localBrainConfig();
      const localModel = vibyLocalModel(settings.local);
      let models = localModel ? [{ id: localModel }] : [];
      if (localBrain) {
        const discovered = await this.modelsSoon(LOCAL_ENGINE_ID);
        if (discovered.length) models = discovered;
      }
      engines.push({
        id: LOCAL_ENGINE_ID,
        label: "Local AI",
        company: "Local AI",
        available: Boolean(localBrain),
        models,
        efforts: [],
      });
    }
    const defaultEngineId =
      this.orchestrator.view().engineId ||
      engines.find((e) => e.available && brainKind({ id: e.id, bin: e.id }) !== "agy")?.id ||
      engines.find((e) => e.available)?.id ||
      "";
    const workspaces = this.core.store.readWorkspaces().workspaces.map((w) => ({ id: w.id, name: w.name }));
    return { canHear, engines, defaultEngineId, workspaces, inboxCount: this.count() };
  }

  /**
   * Distills one offline ramble into 1+ structured, split prompt items saved in Viby's inbox.
   * Deduplicates by `sourceId` so reconnect retries never create duplicate inbox cards.
   */
  distill(input: RambleDistillInput): Promise<{ items: RambleItem[]; duplicate?: boolean }> {
    const sourceId = isSafeRambleId(input.sourceId) ? input.sourceId : "";
    if (!sourceId) return Promise.reject(new Error("Invalid ramble identifier."));
    const existingFlight = this.inFlight.get(sourceId);
    if (existingFlight) return existingFlight;
    const task = this.runDistill({ ...input, sourceId }).finally(() => {
      this.inFlight.delete(sourceId);
    });
    this.inFlight.set(sourceId, task);
    return task;
  }

  private async runDistill(input: RambleDistillInput & { sourceId: string }): Promise<{ items: RambleItem[]; duplicate?: boolean }> {
    const transcript = typeof input.transcript === "string" ? input.transcript.trim().slice(0, RAMBLE_TRANSCRIPT_MAX) : "";
    if (!transcript) throw new Error("Nothing was recorded or typed in that ramble.");

    const current = this.read();
    const seen = current.processedSources.find((entry) => entry.sourceId === input.sourceId);
    if (seen) {
      const existing = current.items.filter((item) => seen.itemIds.includes(item.id));
      return { items: existing, duplicate: true };
    }

    const settings = this.core.store.readSettings();
    const requestedEngineId = (input.engineId ?? "").trim() || this.orchestrator.view().engineId;
    const requestedModel = cleanModel(input.model);
    const requestedEffort = (input.effort ?? "").trim().toLowerCase();
    const workspaces = this.core.store.readWorkspaces().workspaces.map((w) => ({ id: w.id, name: w.name }));
    const agents = this.core.store.listAgents().map((a) => ({ name: a.name, engine: a.engine }));
    const rules = rambleDistillRules(workspaces, agents);
    const userText = rambleDistillUserText({
      transcript,
      workspaceHint: typeof input.workspaceHint === "string" ? input.workspaceHint.trim().slice(0, 120) : undefined,
      note: typeof input.note === "string" ? input.note.trim().slice(0, RAMBLE_NOTE_MAX) : undefined,
    });

    const controller = new AbortController();
    let stdout = "";
    let stderr = "";
    let code: number | null = null;
    let timedOut = false;
    let engineLabel = requestedEngineId;
    let appliedModel = requestedModel;
    let appliedEffort = "";

    if (requestedEngineId === LOCAL_ENGINE_ID) {
      const local = this.core.localBrainConfig();
      if (!local) throw new Error("Local AI is not configured on this computer.");
      if (this.core.localBlockedOffline(local.url)) throw new Error("Strict Offline Mode blocked the remote Local AI server.");
      const model = requestedModel || local.model;
      engineLabel = "Local AI";
      appliedModel = model;
      const run = await this.localRunner({
        url: local.url,
        model,
        messages: [
          { role: "system", content: rules },
          { role: "user", content: userText },
        ],
        schema: RAMBLE_DISTILL_SCHEMA as unknown as Record<string, unknown>,
        signal: controller.signal,
        timeoutMs: DISTILL_TIMEOUT_MS,
      });
      stdout = run.stdout;
      stderr = run.stderr;
      code = run.code;
      timedOut = run.timedOut;
    } else {
      if (settings.security.strictOffline) {
        throw new Error("Strict Offline Mode is on. Turn it off or choose Local AI to distill rambles.");
      }
      if (!requestedEngineId) throw new Error("No coding CLI is available to distill this ramble.");
      const engine = this.core.resolveEngine(requestedEngineId);
      if (!engine) throw new Error(`That CLI (${requestedEngineId}) is not installed on this computer.`);
      const kind = brainKind(engine.row);
      if (!kind || kind === "local") throw new Error(`${engine.row.label} cannot distill rambles.`);
      engineLabel = engine.row.label;
      const allowed = effortLevels(engine.row);
      appliedEffort = requestedEffort && allowed.includes(requestedEffort) ? requestedEffort : "";
      const { work, schemaFile } = this.ensureWorkSchema();
      const rawArgs = rambleDistillArgs(engine.row, {
        text: userText,
        rules,
        model: requestedModel,
        effort: appliedEffort,
        schemaFile: kind === "codex" ? schemaFile : undefined,
      });
      if (!rawArgs) throw new Error(`${engine.row.label} cannot distill rambles.`);
      const args = kind === "codex" ? await upgradeCodexExecArgs(engine.binPath, rawArgs) : rawArgs;
      const run = await this.runner([engine.binPath, ...args], work, controller.signal, DISTILL_TIMEOUT_MS);
      stdout = run.stdout;
      stderr = run.stderr;
      code = run.code;
      timedOut = run.timedOut;
    }

    if (timedOut) throw new Error(`${engineLabel} took too long to distill this ramble.`);
    if (code !== 0) {
      const detail = stderr.trim().split("\n")[0]?.slice(0, 200) || `exit ${String(code ?? "?")}`;
      throw new Error(`${engineLabel} failed to distill this ramble (${detail}).`);
    }

    const parsed = parseRambleDistillOutput(stdout);
    if (!parsed.items?.length) throw new Error(parsed.error || "Could not distill prompts from that ramble.");

    const now = this.core.now().toISOString();
    const recordedAt =
      typeof input.recordedAt === "string" && !Number.isNaN(Date.parse(input.recordedAt)) ? new Date(input.recordedAt).toISOString() : now;
    const items = resolveRambleItems({
      rawItems: parsed.items,
      sourceId: input.sourceId,
      transcript,
      workspaces,
      workspaceHint: typeof input.workspaceHint === "string" ? input.workspaceHint.trim().slice(0, 120) : undefined,
      note: typeof input.note === "string" ? input.note.trim().slice(0, RAMBLE_NOTE_MAX) : undefined,
      recordedAt,
      createdAt: now,
      durationSec: typeof input.durationSec === "number" && Number.isFinite(input.durationSec) ? input.durationSec : undefined,
      distilledBy: { engineId: requestedEngineId, engineLabel, model: appliedModel, effort: appliedEffort },
      makeId: () => `rb_${randomUUID().slice(0, 12)}`,
    });

    const latest = this.read();
    latest.items = [...items, ...latest.items].slice(0, RAMBLE_INBOX_CAP);
    latest.processedSources = [
      ...latest.processedSources.filter((entry) => entry.sourceId !== input.sourceId),
      { sourceId: input.sourceId, itemIds: items.map((item) => item.id), at: now },
    ].slice(-RAMBLE_SOURCES_CAP);
    this.write(latest);
    return { items };
  }

  update(id: string, patch: RambleItemPatch): RambleItem {
    const data = this.read();
    const idx = data.items.findIndex((item) => item.id === id);
    if (idx < 0) throw new Error("That RambleVibes item is gone.");
    const current = data.items[idx];
    const next: RambleItem = { ...current };
    if (typeof patch.title === "string") {
      const clean = scrubSecrets(patch.title.replace(/\s+/g, " ").trim()).slice(0, RAMBLE_TITLE_MAX);
      if (clean) next.title = clean;
    }
    if (typeof patch.prompt === "string") {
      const clean = scrubSecrets(patch.prompt.trim()).slice(0, RAMBLE_PROMPT_MAX);
      if (clean) next.prompt = clean;
    }
    if (isRambleTargetKind(patch.targetKind)) {
      next.targetKind = patch.targetKind;
      if (patch.targetKind === "general") {
        next.workspaceId = null;
        next.targetName = "";
      }
    }
    if (patch.workspaceId !== undefined) {
      if (patch.workspaceId) {
        const ws = this.core.workspaceById(patch.workspaceId);
        if (!ws) throw new Error("That workspace is gone.");
        next.workspaceId = ws.id;
        next.targetName = ws.name;
        next.targetKind = "existing";
      } else {
        next.workspaceId = null;
      }
    }
    if (typeof patch.targetName === "string" && next.targetKind !== "existing") {
      next.targetName = scrubSecrets(patch.targetName.trim()).slice(0, 120);
    }
    data.items[idx] = next;
    this.write(data);
    return next;
  }

  remove(id: string): Deleted {
    const data = this.read();
    const idx = data.items.findIndex((item) => item.id === id);
    if (idx < 0) throw new Error("That RambleVibes item is gone.");
    const [removed] = data.items.splice(idx, 1);
    this.write(data);
    return this.core.keepForUndo(this.core.trash.stash([]), () => {
      const fresh = this.read();
      if (fresh.items.some((item) => item.id === removed.id)) return;
      fresh.items.splice(Math.min(idx, fresh.items.length), 0, removed);
      this.write(fresh);
    });
  }

  clear(): Deleted {
    const data = this.read();
    if (!data.items.length) return this.core.keepForUndo(this.core.trash.stash([]), () => undefined);
    const snapshot = [...data.items];
    data.items = [];
    this.write(data);
    return this.core.keepForUndo(this.core.trash.stash([]), () => {
      const fresh = this.read();
      const ids = new Set(fresh.items.map((item) => item.id));
      fresh.items = [...snapshot.filter((item) => !ids.has(item.id)), ...fresh.items].slice(0, RAMBLE_INBOX_CAP);
      this.write(fresh);
    });
  }

  /** Hands one distilled prompt item to Viby (never auto-executes) and removes it with Undo. */
  sendToViby(id: string): { text: string; deleted: Deleted } {
    const data = this.read();
    const idx = data.items.findIndex((entry) => entry.id === id);
    const item = idx >= 0 ? data.items[idx] : undefined;
    if (!item) throw new Error("That RambleVibes item is gone.");
    if (this.orchestrator.view().thinking) throw new Error("Viby is still answering. Wait for it, or stop it.");
    const text = formatRambleForViby(item);
    const deleted = this.remove(id);
    // If Viby rejects the turn (e.g. concurrent turn race or lock), restore the ramble item automatically.
    void this.orchestrator.ask(text, null).catch((err: unknown) => {
      this.core.options.host.logWarn?.(`RambleVibes sendToViby: ${err instanceof Error ? err.message : String(err)}`);
      const fresh = this.read();
      if (!fresh.items.some((entry) => entry.id === item.id)) {
        fresh.items.splice(Math.min(idx, fresh.items.length), 0, item);
        this.write(fresh);
      }
    });
    return { text, deleted };
  }
}
