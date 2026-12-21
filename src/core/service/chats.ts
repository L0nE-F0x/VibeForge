import fs from "node:fs";
import path from "node:path";
import { launchKind, normalizeAgyOrchestrator, validateLaunchConfig, type AgyOrchestratorConfig } from "../../shared/launch-options.js";
import { isDirectory } from "../fsx.js";
import { cwdAllowed, isPathInside } from "../places.js";
import { plainPrompt } from "../preamble.js";
import { RUN_FILES } from "../runs.js";
import { runFilePaths } from "../run-storage.js";
import { slugify } from "../slug.js";
import type { ChatRecord } from "../types.js";
import { type ChatView, DEFAULT_CHAT_TITLE, type Deleted, type Launched, type SendResult, type TermSize, titleFromPrompt } from "./types.js";
import type { ServiceCore } from "./core.js";

/** Chats, plain or with an agent: each message pastes into a live session or picks the last one up again. */
export class ChatDesk {
  /**
   * Chats whose CLI is being started. Another send or Continue meanwhile waits for it, then goes
   * to that session, instead of starting (or resuming) a second one.
   */
  private readonly starting = new Map<string, Promise<unknown>>();
  /** Deleted chats whose Undo is still up: a new chat doesn't take one's id, or Undo couldn't put it back. */
  private readonly undoable = new Set<string>();

  constructor(private readonly core: ServiceCore) {}

  /** Start a chat's CLI, one start at a time per chat. */
  private startOnce<T>(id: string, start: () => Promise<T>): Promise<T> {
    const run = start();
    const held = run.catch(() => undefined);
    this.starting.set(id, held);
    void held.then(() => {
      if (this.starting.get(id) === held) this.starting.delete(id);
    });
    return run;
  }


  listChats(filter: { agentId?: string | null } = {}): ChatView[] {
    return this.core.store
      .listChats()
      .filter((chat) => (filter.agentId === undefined ? true : chat.agentId === filter.agentId))
      .map((chat) => this.chatView(chat));
  }

  private chatView(chat: ChatRecord): ChatView {
    const lastId = chat.runIds[chat.runIds.length - 1];
    const last = lastId ? this.core.store.getRun(lastId) : null;
    const ptyId = lastId ? (this.core.ptyByRun.get(lastId) ?? null) : null;
    return { ...chat, live: Boolean(ptyId), ptyId, lastRun: last ? this.core.view(last) : null };
  }

  /** `prompt`, the chat's first message, names its scratch folder; without one it is `chat`. */
  createChat(input: {
    agentId?: string | null;
    engine?: string;
    prompt?: string;
    model?: string;
    effort?: string;
    cliMode?: string;
    agyOrchestrator?: AgyOrchestratorConfig | null;
  }): ChatView {
    const now = this.core.now().toISOString();
    const model = input.model?.trim() || undefined;
    const effort = input.effort?.trim().toLowerCase() || undefined;
    const cliMode = input.cliMode?.trim() || undefined;
    if (input.agentId) {
      const agent = this.core.store.getAgent(input.agentId);
      if (!agent) throw new Error("That agent no longer exists.");
      const cwd = this.core.firstPlace(agent.places);
      if (!cwd) throw new Error(`None of ${agent.name}'s allowed folders exist any more.`);
      const explicitOverride = Boolean(input.engine?.trim() && input.engine.trim() !== agent.engine);
      const target = this.core.resolveLaunchTarget({ engineId: input.engine?.trim() || agent.engine, fromAgent: !explicitOverride, model });
      const engine = this.core.requireEngine(target.engineId, { model: target.model });
      const agyOrchestrator =
        input.agyOrchestrator === null
          ? undefined
          : input.agyOrchestrator !== undefined
            ? normalizeAgyOrchestrator(input.agyOrchestrator)
            : launchKind(engine.row) === "agy"
              ? agent.agyOrchestrator
              : undefined;
      const check = validateLaunchConfig(engine.row, { model: target.model, effort, cliMode, agyOrchestrator: input.agyOrchestrator ?? (agyOrchestrator ?? null) });
      if (!check.ok && (model || effort || cliMode || input.agyOrchestrator?.enabled)) throw new Error(check.reason);
      const chat: ChatRecord = {
        id: this.uniqueChatId(`${agent.id}-chat`),
        title: DEFAULT_CHAT_TITLE,
        agentId: agent.id,
        engine: engine.row.id,
        ...(explicitOverride ? { engineOverride: true } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(cliMode ? { cliMode } : {}),
        ...(agyOrchestrator ? { agyOrchestrator } : {}),
        cwd,
        runIds: [],
        createdAt: now,
        updatedAt: now,
      };
      this.core.store.writeChat(chat);
      this.core.emit("chats");
      return this.chatView(chat);
    }
    const target = this.core.resolveLaunchTarget({ engineId: input.engine, model });
    const engineId = target.engineId;
    const engine = this.core.requireEngine(engineId, { model: target.model });
    const agyOrchestrator = launchKind(engine.row) === "agy" ? normalizeAgyOrchestrator(input.agyOrchestrator) : undefined;
    const check = validateLaunchConfig(engine.row, { model: target.model, effort, cliMode, agyOrchestrator: input.agyOrchestrator });
    if (!check.ok) throw new Error(check.reason);
    const scratchRoot = path.join(this.core.options.dataRoot, "scratch");
    const id = this.uniqueChatId(input.prompt ? scratchName(input.prompt) : "chat", scratchRoot);
    const chat: ChatRecord = {
      id,
      title: DEFAULT_CHAT_TITLE,
      agentId: null,
      engine: engineId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(cliMode ? { cliMode } : {}),
      ...(agyOrchestrator ? { agyOrchestrator } : {}),
      cwd: path.join(scratchRoot, id),
      runIds: [],
      createdAt: now,
      updatedAt: now,
    };
    this.core.store.writeChat(chat);
    this.core.emit("chats");
    return this.chatView(chat);
  }

  renameChat(id: string, title: string): ChatView {
    const chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    const next = { ...chat, title: title.trim() || chat.title, updatedAt: this.core.now().toISOString() };
    this.core.store.writeChat(next);
    this.core.emit("chats");
    return this.chatView(next);
  }

  setChatEngine(id: string, engineId: string): ChatView {
    const chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    if (chat.agentId) throw new Error("An agent chat uses the agent's CLI.");
    const engine = this.core.requireEngine(engineId);
    const agyOrchestrator = launchKind(engine.row) === "agy" ? chat.agyOrchestrator : undefined;
    const { agyOrchestrator: _prev, ...rest } = chat;
    const next: ChatRecord = {
      ...rest,
      engine: engineId,
      ...(agyOrchestrator ? { agyOrchestrator } : {}),
      updatedAt: this.core.now().toISOString(),
    };
    this.core.store.writeChat(next);
    this.core.emit("chats");
    return this.chatView(next);
  }

  setChatLaunchOptions(id: string, agyOrchestrator: AgyOrchestratorConfig | null): ChatView {
    const chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    if (chat.agentId) throw new Error("An agent chat uses the agent's CLI.");
    const lastId = chat.runIds[chat.runIds.length - 1];
    if (lastId && this.core.ptyByRun.has(lastId)) throw new Error("Stop the live chat before changing launch options.");
    const row = this.core.store.readEngineRows().find((item) => item.id === chat.engine);
    const nextOrch = row && launchKind(row) === "agy" ? normalizeAgyOrchestrator(agyOrchestrator) : undefined;
    const { agyOrchestrator: _prev, ...rest } = chat;
    const next: ChatRecord = {
      ...rest,
      ...(nextOrch ? { agyOrchestrator: nextOrch } : {}),
      updatedAt: this.core.now().toISOString(),
    };
    this.core.store.writeChat(next);
    this.core.emit("chats");
    return this.chatView(next);
  }

  async deleteChat(id: string): Promise<Deleted> {
    const chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    for (const runId of chat.runIds) {
      const ptyId = this.core.ptyByRun.get(runId);
      if (!ptyId) continue;
      const exited = this.core.waitForExit(ptyId, 6000);
      await this.core.stopRun(runId);
      await exited;
    }
    // Its scratch folder and what its runs said go with it; the runs themselves stay in Runs.
    const paths: string[] = [];
    const scratchRoot = path.join(this.core.options.dataRoot, "scratch");
    if (!chat.agentId && chat.cwd && isPathInside(scratchRoot, chat.cwd) && path.resolve(chat.cwd) !== path.resolve(scratchRoot)) {
      paths.push(chat.cwd);
    }
    for (const runId of chat.runIds) {
      const run = this.core.store.getRun(runId);
      if (!run?.dir) continue;
      for (const name of ["scrollback", "screen", "transcript"] as const) paths.push(...runFilePaths(run.dir, RUN_FILES[name]));
    }
    const record = this.core.store.getChat(id) ?? chat;
    const bin = this.core.trash.stash(paths);
    this.core.store.deleteChat(id);
    this.undoable.add(id);
    this.core.emit("chats", "runs");
    return this.core.keepForUndo(
      bin,
      (restored) => {
        this.undoable.delete(id);
        if ((bin.moved.length > 0 && !restored.length) || this.core.store.getChat(id)) return;
        this.core.store.writeChat(record);
        this.core.emit("chats", "runs");
      },
      () => {
        this.undoable.delete(id);
      },
    );
  }

  /**
   * Send text to a chat. A live session gets it pasted in; an empty chat starts the engine with it;
   * an ended chat continues the engine's session and pastes the text once it is ready.
   */
  async sendChat(id: string, text: string, size: TermSize = {}): Promise<SendResult> {
    if (!text.trim()) throw new Error("Type something to send.");
    await this.core.settled;
    // Checked with no wait between here and the start below, so two sends can't both start one.
    const going = this.starting.get(id);
    if (going) return going.then(() => this.sendChat(id, text, size));
    let chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    if (chat.title === DEFAULT_CHAT_TITLE) {
      chat = { ...chat, title: titleFromPrompt(text) };
      this.core.store.writeChat(chat);
    }
    const lastId = chat.runIds[chat.runIds.length - 1];
    const livePty = lastId ? this.core.ptyByRun.get(lastId) : undefined;
    if (lastId && livePty) {
      this.core.refuseWhileOpening(livePty);
      await this.core.options.host.send(livePty, text);
      // Sent into a live session for a person, like typing it in its terminal.
      this.core.paneInput(livePty, `${text}\r`, "person");
      try {
        this.core.store.writeChat({ ...chat, updatedAt: this.core.now().toISOString() });
      } catch {
        // chats.json can't be read, so it isn't saved over (the window says so). The text has gone in all the same.
      }
      this.core.emit("chats");
      return { chatId: chat.id, runId: lastId, ptyId: livePty, started: false, note: null };
    }
    const current = chat;
    if (!lastId) {
      const launched = await this.startOnce(id, () => this.startChatRun(current, { prompt: text, continueSession: false, size }));
      return { ...launched, chatId: chat.id, started: true, note: null };
    }
    const launched = await this.startOnce(id, () => this.startChatRun(current, { prompt: text, continueSession: true, size }));
    return { ...launched, chatId: chat.id, started: true, note: "The last session had ended, so VibeForge picked it up again." };
  }

  /** Reopen the engine's latest session for this chat, with no new prompt. */
  async continueChat(id: string, size: TermSize = {}): Promise<SendResult> {
    // Runs left over from a crash are still being recorded; starting now could race them.
    await this.core.settled;
    const going = this.starting.get(id);
    if (going) return going.then(() => this.continueChat(id, size));
    const chat = this.core.store.getChat(id);
    if (!chat) throw new Error("That chat no longer exists.");
    const lastId = chat.runIds[chat.runIds.length - 1];
    const livePty = lastId ? this.core.ptyByRun.get(lastId) : undefined;
    if (lastId && livePty) return { chatId: chat.id, runId: lastId, ptyId: livePty, started: false, note: null };
    const launched = await this.startOnce(id, () => this.startChatRun(chat, { prompt: null, continueSession: Boolean(lastId), size }));
    return { ...launched, chatId: chat.id, started: true, note: null };
  }

  /**
   * Start this agent in a workspace, with its brief, or type `prompt` into the session it already
   * has there. The workspace folder has to be one of the agent's allowed folders.
   */
  async launchAgent(workspaceId: string, agentId: string, prompt: string | null, size: TermSize = {}): Promise<SendResult> {
    await this.core.settled;
    const workspace = this.core.workspaceById(workspaceId);
    if (!workspace) throw new Error("That workspace is gone.");
    if (!isDirectory(workspace.path)) throw new Error(`The workspace folder is gone: ${workspace.path}`);
    const agent = this.core.store.getAgent(agentId);
    if (!agent) throw new Error("That agent no longer exists.");
    if (!cwdAllowed(workspace.path, agent.places)) throw new Error(`${agent.name} is not allowed in ${workspace.name}.`);
    const cwd = path.resolve(workspace.path);
    const already = this.core.listLive().find((session) => {
      if (session.agentId !== agent.id) return false;
      return session.workspaceId === workspace.id || path.resolve(session.cwd) === cwd;
    });
    if (already) throw new Error(`${agent.name} is already running in ${workspace.name}.`);
    let chat = this.core.store.listChats().find((item) => item.agentId === agent.id && path.resolve(item.cwd) === cwd) ?? null;
    if (!chat) {
      const created = this.createChat({ agentId });
      const stored = this.core.store.getChat(created.id);
      if (!stored) throw new Error("The chat was not saved.");
      chat = path.resolve(stored.cwd) === cwd ? stored : { ...stored, cwd };
      if (chat !== stored) this.core.store.writeChat(chat);
    }
    const text = prompt?.trim() ?? "";
    if (text) return this.sendChat(chat.id, text, size);
    return this.continueChat(chat.id, size);
  }

  async stopChat(id: string): Promise<void> {
    const chat = this.core.store.getChat(id);
    const lastId = chat?.runIds[chat.runIds.length - 1];
    if (lastId) await this.core.stopRun(lastId);
  }

  private async startChatRun(
    chat: ChatRecord,
    opts: { prompt: string | null; continueSession: boolean; size: TermSize },
  ): Promise<Launched> {
    const agent = chat.agentId ? this.core.store.getAgent(chat.agentId) : null;
    if (chat.agentId && !agent) throw new Error("This chat's agent no longer exists.");
    const explicitOverride = Boolean(agent && chat.engineOverride && chat.engine && chat.engine !== agent.engine);
    const target = this.core.resolveLaunchTarget({ engineId: explicitOverride ? chat.engine : (agent?.engine || chat.engine), fromAgent: Boolean(agent && !explicitOverride), model: chat.model });
    const engine = this.core.requireEngine(target.engineId, { model: target.model });
    const agyOrchestrator = chat.agyOrchestrator ?? (launchKind(engine.row) === "agy" ? agent?.agyOrchestrator : undefined);
    const check = validateLaunchConfig(engine.row, { model: target.model, effort: chat.effort, cliMode: chat.cliMode, agyOrchestrator });
    if (!check.ok) throw new Error(check.reason);
    const previous = opts.continueSession ? this.core.store.getRun(chat.runIds[chat.runIds.length - 1] ?? "") : null;
    let cwd = chat.cwd;
    if (agent) cwd = isDirectory(chat.cwd) && agent.places.some((place) => isPathInside(place, chat.cwd)) ? chat.cwd : (this.core.firstPlace(agent.places) ?? "");
    if (!cwd) throw new Error("The chat's folder is gone.");
    const resume = this.core.resumePlan(engine, previous, cwd);
    const nativeContinue = resume.native;
    const prior = previous && !nativeContinue ? this.core.transcriptPath(previous) : null;
    if (!agent) fs.mkdirSync(cwd, { recursive: true });
    let promptText: string | null = null;
    let pasteAfterContinue: string | null = null;
    if (nativeContinue) {
      pasteAfterContinue = opts.prompt;
    } else if (agent) {
      const fallback = previous ? "Continue where the previous attempt stopped." : "Read this, then wait for my first instruction.";
      promptText = this.core.preambleFor(agent, opts.prompt ?? fallback, prior);
    } else if (opts.prompt || prior) {
      promptText = plainPrompt(opts.prompt ?? "Continue where we left off.", prior);
    }
    return this.core.launch({
      origin: agent ? "agent-chat" : "chat",
      title: agent ? `${agent.name} · ${chat.title}` : chat.title,
      engine,
      cwd,
      prompt: opts.prompt ?? "",
      promptText,
      pasteAfter: pasteAfterContinue,
      continueSession: nativeContinue,
      resumeArgs: resume.resumeArgs,
      agentId: agent?.id ?? null,
      chatId: chat.id,
      continuedFrom: previous?.id ?? null,
      model: target.model,
      effort: chat.effort,
      cliMode: chat.cliMode,
      agyOrchestrator,
      ...opts.size,
    });
  }

  /** A chat id no other chat has; with `folders`, also one with no folder of that name there. */
  private uniqueChatId(base: string, folders?: string): string {
    const ids = new Set(this.core.store.listChats().map((chat) => chat.id));
    const taken = (id: string) => ids.has(id) || this.undoable.has(id) || (folders !== undefined && fs.existsSync(path.join(folders, id)));
    const root = slugify(base, 40);
    if (!taken(root)) return root;
    let count = 2;
    while (taken(`${root}-${count}`)) count += 1;
    return `${root}-${count}`;
  }
}

/** A scratch folder's name from a chat's first message: its first words, up to 32 characters. */
export function scratchName(prompt: string): string {
  const words = titleFromPrompt(prompt).toLowerCase().match(/[a-z0-9]+/g) ?? [];
  let name = "";
  for (const word of words) {
    const next = name ? `${name}-${word}` : word;
    if (next.length > 32) break;
    name = next;
  }
  return name || words[0]?.slice(0, 32) || "chat";
}
