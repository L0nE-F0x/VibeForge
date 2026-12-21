import path from "node:path";
import { normalizeAgyOrchestrator } from "../../shared/launch-options.js";
import { JsonFiles } from "./json-files.js";
import type { ReadCache } from "./read-cache.js";
import { isSafeId } from "../slug.js";
import type { ChatRecord } from "../types.js";
import { carryUnknown, type Shape } from "./carry.js";
import { str, strList, strOrNull } from "./fields.js";

const CHAT_SHAPE: Shape = { id: true, title: true, agentId: true, engine: true, engineOverride: true, model: true, effort: true, cliMode: true, agyOrchestrator: true, cwd: true, runIds: true, createdAt: true, updatedAt: true };

function normalizeChat(value: unknown): ChatRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = str(record.id);
  if (!isSafeId(id)) return null;
  const runIds = strList(record.runIds);
  const legacy = strOrNull(record.runId);
  if (legacy && !runIds.includes(legacy)) runIds.push(legacy);
  const model = str(record.model).trim();
  const effort = str(record.effort).trim().toLowerCase();
  const cliMode = str(record.cliMode).trim();
  const agyOrchestrator = normalizeAgyOrchestrator(record.agyOrchestrator);
  return {
    id,
    title: str(record.title) || "Chat",
    agentId: strOrNull(record.agentId),
    engine: str(record.engine),
    ...(record.engineOverride === true ? { engineOverride: true } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(cliMode ? { cliMode } : {}),
    ...(agyOrchestrator ? { agyOrchestrator } : {}),
    cwd: str(record.cwd),
    runIds,
    createdAt: str(record.createdAt),
    updatedAt: str(record.updatedAt),
  };
}

/**
 * The chats, kept together in `<data>/chats.json`: each one's agent, engine, folder and runs. A
 * chats.json that can't be read lists the chats it held when it last read correctly, and isn't
 * saved over (JsonFiles).
 */
export class Chats {
  private readonly dataRoot: string;

  constructor(
    dataRoot: string,
    private readonly cache?: ReadCache,
    private readonly files = new JsonFiles(),
  ) {
    this.dataRoot = dataRoot;
  }

  private chatFile(): string {
    return path.join(this.dataRoot, "chats.json");
  }

  listChats(): ChatRecord[] {
    const load = () => {
      const read = this.files.read(this.chatFile());
      const raw = (read.state === "ok" ? read.value : read.saved) ?? null;
      const list = Array.isArray(raw) ? raw : (raw as { chats?: unknown } | null)?.chats;
      if (!Array.isArray(list)) return [];
      return list
        .map(normalizeChat)
        .filter((chat): chat is ChatRecord => chat !== null)
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    };
    return this.cache ? this.cache.read(this.chatFile(), load) : load();
  }

  getChat(id: string): ChatRecord | null {
    return this.listChats().find((chat) => chat.id === id) ?? null;
  }

  writeChat(chat: ChatRecord): void {
    this.save(chat.id, chat);
  }

  deleteChat(id: string): void {
    this.save(id, null);
  }

  /**
   * Puts `next` in place of chat `id` (or, null, takes it out) and leaves every other entry as it
   * was written: a field a newer VibeForge added, and an entry this version can't read, stay.
   */
  private save(id: string, next: ChatRecord | null): void {
    const file = this.chatFile();
    const raw = this.files.beforeWrite(file);
    const list = Array.isArray(raw) ? raw : (raw as { chats?: unknown } | null)?.chats;
    const chats: unknown[] = [];
    let before: unknown;
    for (const item of Array.isArray(list) ? list : []) {
      if (normalizeChat(item)?.id !== id) chats.push(item);
      else before ??= item;
    }
    if (next) chats.push(carryUnknown(next as unknown as Record<string, unknown>, before, CHAT_SHAPE));
    this.files.write(file, carryUnknown({ chats }, Array.isArray(raw) ? null : raw, { chats: true }));
    this.cache?.forget(file);
  }
}
