import { ImagePlus, X } from "lucide-react";
import { type ChangeEvent, type ClipboardEvent, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { orchestratorVoiceWords } from "../../../shared/orchestrator.js";
import { parseRailView } from "../../../shared/orchestrator-settings.js";
import { call, useAgents, useEngines, useOrchestrator, useRoutines, useSkills, useWorkspaces } from "../../api.js";
import { Composer } from "../../components/Session.js";
import { useT } from "../../i18n/index.js";
import { Rich } from "../../i18n/Rich.js";
import { useNav } from "../../state.js";
import { LeaveBar } from "./shared.js";

export const ATTACH_VIBY_IMAGE_EVENT = "vibeforge:attach-viby-image";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;

const queuedAttachments: string[] = [];

/** Queue a screenshot data URL (e.g. from Remote's Snap → Local Viby) so VibyComposer attaches it immediately. */
export function queueVibyAttachment(dataUrl: string): void {
  if (!dataUrl) return;
  if (queuedAttachments.length < MAX_IMAGES) queuedAttachments.push(dataUrl);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent<string>(ATTACH_VIBY_IMAGE_EVENT, { detail: dataUrl }));
  }
}

export function hasQueuedVibyAttachments(): boolean {
  return queuedAttachments.length > 0;
}

export function clearQueuedVibyAttachments(): void {
  queuedAttachments.length = 0;
}

export function resolveRemoteOpenCommand(said: string): boolean {
  const match = /^\/(?:open|show)\s+([\s\S]+)$/i.exec(said.trim());
  if (!match) return false;
  const cleaned = match[1]
    .replace(/^(?:the|my)\s+/i, "")
    .replace(/\s+(?:view|panel|page|tab)$/i, "")
    .trim();
  return parseRailView(cleaned) === "remote";
}

export interface MentionEntry {
  key: string;
  name: string;
  label: string;
  detail: string;
  insert: string;
  low: string;
  compact: string;
  words: string[];
  initials: string;
}

export function buildMentionEntry(key: string, name: string, detail: string): MentionEntry {
  const low = name.toLowerCase();
  const compact = low.replace(/[^a-z0-9]+/g, "");
  const words = low.split(/[\s._/-]+/).filter(Boolean);
  const initials = words.map((w) => w[0] ?? "").join("");
  return {
    key,
    name,
    label: `@${name}`,
    detail,
    insert: `@${name} `,
    low,
    compact,
    words,
    initials,
  };
}

/**
 * Score & rank `@` mention candidates:
 * 0 = exact, 1 = exact prefix, 2 = word-boundary/initials prefix, 3 = substring, 4 = subsequence.
 */
export function rankMentionSuggestions(entries: readonly MentionEntry[], rawQuery: string, replaceStart: number, limit = 7): Suggestion[] {
  const query = rawQuery.toLowerCase();
  const cleanQuery = query.replace(/[^a-z0-9]+/g, "");
  const hasSpace = /\s/.test(query);

  if (!query) {
    return entries.slice(0, limit).map((entry) => ({
      key: entry.key,
      label: entry.label,
      detail: entry.detail,
      insert: entry.insert,
      replaceStart,
    }));
  }

  const scored: Array<{ entry: MentionEntry; tier: number; idx: number }> = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    let tier = -1;
    if (entry.low === query || (cleanQuery && !hasSpace && entry.compact === cleanQuery)) {
      tier = 0;
    } else if (entry.low.startsWith(query) || (cleanQuery && !hasSpace && entry.compact.startsWith(cleanQuery))) {
      tier = 1;
    } else if (
      entry.words.some((word) => word.startsWith(query)) ||
      (cleanQuery && !hasSpace && entry.initials.startsWith(cleanQuery))
    ) {
      tier = 2;
    } else if (entry.low.includes(query) || (cleanQuery && !hasSpace && entry.compact.includes(cleanQuery))) {
      tier = 3;
    } else if (cleanQuery && !hasSpace) {
      let pos = 0;
      let matched = true;
      for (const ch of cleanQuery) {
        const at = entry.compact.indexOf(ch, pos);
        if (at < 0) {
          matched = false;
          break;
        }
        pos = at + 1;
      }
      if (matched) tier = 4;
    }
    if (tier >= 0) scored.push({ entry, tier, idx });
  }

  scored.sort((a, b) => a.tier - b.tier || a.entry.low.length - b.entry.low.length || a.idx - b.idx);
  return scored.slice(0, limit).map(({ entry }) => ({
    key: entry.key,
    label: entry.label,
    detail: entry.detail,
    insert: entry.insert,
    replaceStart,
  }));
}

/** Fast trigger check so plain typing never triggers extra VibyComposer state updates. */
export function hasComposerTrigger(value: string, cursor: number): boolean {
  const before = value.slice(0, cursor);
  if (before.startsWith("/") && !before.includes("\n")) {
    if (!before.includes(" ") || /^\/open\s+[a-z0-9_-]*$/i.test(before)) return true;
  }
  return /(?:^|\s)@[^\s@\n]*(?: [^\s@\n]*)?$/.test(before);
}

function readImageDataUrl(file: Blob): Promise<string | null> {
  if (!file.size || file.size > MAX_IMAGE_BYTES) return Promise.resolve(null);
  if (file.type && !IMAGE_MIME_RE.test(file.type) && !file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

interface Suggestion {
  key: string;
  label: string;
  detail?: string;
  insert: string;
  replaceStart: number;
  immediate?: boolean;
}

const SLASH_COMMANDS: ReadonlyArray<{ cmd: string; insert: string; hint: string; immediate?: boolean; needsWaiting?: boolean }> = [
  { cmd: "/go", insert: "/go", hint: "Run waiting plan", immediate: true, needsWaiting: true },
  { cmd: "/cancel", insert: "/cancel", hint: "Cancel waiting plan", immediate: true, needsWaiting: true },
  { cmd: "/new", insert: "/new", hint: "Start new conversation", immediate: true },
  { cmd: "/undo", insert: "/undo", hint: "Restore last delete", immediate: true },
  { cmd: "/review", insert: "/review", hint: "Mark all runs reviewed", immediate: true },
  { cmd: "/remember", insert: "/remember ", hint: "Save note to viby.md" },
  { cmd: "/remind", insert: "/remind me ", hint: "Remind me in 20 minutes to…" },
  { cmd: "/stop-all", insert: "/stop-all", hint: "Stop Viby's running CLIs", immediate: true },
  { cmd: "/diagnostics", insert: "/diagnostics", hint: "Show Viby diagnostics & issues", immediate: true },
  { cmd: "/trust", insert: "/trust", hint: "Approve folder-trust prompt", immediate: true },
  { cmd: "/open", insert: "/open ", hint: "Jump to view or workspace" },
];

function setTextareaValue(node: HTMLTextAreaElement, nextValue: string): void {
  const proto = typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : undefined;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
  if (setter) setter.call(node, nextValue);
  else node.value = nextValue;
  node.dispatchEvent(new Event("input", { bubbles: true }));
  node.focus();
  node.setSelectionRange(nextValue.length, nextValue.length);
}

/**
 * Wraps the shared Composer for Viby with `@workspace` / `@agent` / `@cli` mentions,
 * `/` slash-command completion, and `Ctrl/Cmd+Enter` when empty to run a waiting plan.
 */
export function VibyComposer({
  placeholder,
  busy,
  disabled,
  autoFocus,
  sendLabel,
  voiceLabel,
  voiceWords,
  draftKey,
  keepKey,
  waitingTurnId,
  onRunWaiting,
  onEscape,
  onSend,
}: {
  placeholder: string;
  busy?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  sendLabel: string;
  voiceLabel: string;
  voiceWords?: () => string[];
  draftKey: string;
  keepKey?: string;
  waitingTurnId?: string | null;
  onRunWaiting?: (turnId: string) => Promise<void> | void;
  onEscape?: () => void;
  onSend: (text: string, images?: string[]) => Promise<boolean>;
}) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const agents = useAgents().data ?? [];
  const engines = useEngines().data ?? [];
  const skills = useSkills().data ?? [];
  const routines = useRoutines().data ?? [];
  const copies = useOrchestrator().data?.copies ?? [];
  const [textState, setTextState] = useState({ value: "", cursor: 0 });
  const textStateRef = useRef(textState);
  textStateRef.current = textState;
  const [menuHidden, setMenuHidden] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [images, setImages] = useState<string[]>(() => queuedAttachments.slice(0, MAX_IMAGES));

  const voiceDataRef = useRef({ workspaces, agents, engines, skills, routines });
  voiceDataRef.current = { workspaces, agents, engines, skills, routines };
  const defaultVoiceWords = useCallback(() => {
    const { workspaces: ws, agents: ag, engines: eng, skills: sk, routines: rt } = voiceDataRef.current;
    return orchestratorVoiceWords(
      ws.map((item) => item.name),
      {
        agents: ag.map((a) => a.name),
        engines: eng.filter((e) => e.available).map((e) => e.label),
        skills: sk.map((s) => s.name),
        routines: rt.map((r) => r.name),
      },
    );
  }, []);
  const resolvedVoiceWords = voiceWords ?? defaultVoiceWords;

  const baseEntries = useMemo<MentionEntry[]>(
    () => [
      ...workspaces.map((w) => buildMentionEntry(`ws:${w.id}`, w.name, "Workspace")),
      ...agents.map((a) => buildMentionEntry(`ag:${a.id}`, a.name, "Agent")),
      ...engines.filter((e) => e.available).map((e) => buildMentionEntry(`eng:${e.id}`, e.label, "CLI")),
      ...skills.map((s) => buildMentionEntry(`sk:${s.id}`, s.name, "Skill")),
      ...routines.map((r) => buildMentionEntry(`rt:${r.id}`, r.name, "Routine")),
      ...copies.map((c) => buildMentionEntry(`cp:${c.id}`, c.name, "Copy")),
    ],
    [workspaces, agents, engines, skills, routines, copies],
  );

  const appendImageDataUrls = (urls: ReadonlyArray<string>) => {
    if (!urls.length) return;
    setImages((prev) => {
      const remaining = MAX_IMAGES - prev.length;
      if (remaining <= 0) return prev;
      return [...prev, ...urls.slice(0, remaining)];
    });
  };

  useEffect(() => {
    if (queuedAttachments.length > 0) {
      const pending = queuedAttachments.splice(0, queuedAttachments.length);
      setImages((prev) => {
        const next = [...prev];
        for (const item of pending) {
          if (!next.includes(item) && next.length < MAX_IMAGES) next.push(item);
        }
        return next;
      });
    }
    const onAttach = (event: Event) => {
      const dataUrl = (event as CustomEvent<string>).detail;
      queuedAttachments.length = 0;
      if (typeof dataUrl === "string" && dataUrl) appendImageDataUrls([dataUrl]);
    };
    window.addEventListener(ATTACH_VIBY_IMAGE_EVENT, onAttach);
    return () => window.removeEventListener(ATTACH_VIBY_IMAGE_EVENT, onAttach);
  }, []);

  const addImageFiles = async (files: ReadonlyArray<Blob>) => {
    const loaded = (await Promise.all(files.slice(0, MAX_IMAGES).map(readImageDataUrl))).filter((item): item is string => Boolean(item));
    appendImageDataUrls(loaded);
  };

  const handlePasteCapture = (event: ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const itemFiles = items
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    const directFiles = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
    const found = itemFiles.length ? itemFiles : directFiles;
    if (found.length) {
      event.preventDefault();
      void addImageFiles(found);
      return;
    }
    const plain = event.clipboardData?.getData("text/plain") ?? "";
    if (!plain) {
      // Wayland / Electron compositors sometimes omit DOM clipboard image items; read directly via main-process IPC.
      void call("app.clipboardImage")
        .then((dataUrl) => {
          if (dataUrl) appendImageDataUrls([dataUrl]);
        })
        .catch(() => undefined);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length) void addImageFiles(files);
  };

  const suggestions = useMemo<Suggestion[]>(() => {
    if (menuHidden) return [];
    const before = textState.value.slice(0, textState.cursor);
    const openMatch = /^\/open\s+([a-z0-9_-]*)$/i.exec(before);
    if (openMatch) {
      const arg = openMatch[1].toLowerCase();
      const openTargets = [
        { target: "remote", detail: t("rail.remote") },
        { target: "code", detail: t("rail.code") },
        { target: "tasks", detail: t("rail.tasks") },
        { target: "agents", detail: t("rail.agents") },
        { target: "runs", detail: t("rail.runs") },
        { target: "settings", detail: t("rail.settings") },
      ];
      return openTargets
        .filter((item) => !arg || item.target.startsWith(arg))
        .map((item) => ({
          key: `open:${item.target}`,
          label: `/open ${item.target}`,
          detail: item.detail,
          insert: `/open ${item.target}`,
          replaceStart: 0,
          immediate: true,
        }));
    }
    if (before.startsWith("/") && !before.includes(" ") && !before.includes("\n")) {
      const needle = before.toLowerCase();
      return SLASH_COMMANDS.filter((item) => (!item.needsWaiting || Boolean(waitingTurnId)) && item.cmd.startsWith(needle)).map((item) => ({
        key: item.cmd,
        label: item.cmd,
        detail: item.hint,
        insert: item.insert,
        replaceStart: 0,
        immediate: item.immediate,
      }));
    }
    const atMatch = /(?:^|\s)@([^\s@\n]*(?: [^\s@\n]*)?)$/.exec(before);
    if (atMatch) {
      const query = atMatch[1];
      const replaceStart = before.length - query.length - 1;
      return rankMentionSuggestions(baseEntries, query, replaceStart, 7);
    }
    return [];
  }, [textState, menuHidden, waitingTurnId, baseEntries, t]);

  const dispatchSend = useCallback(
    async (said: string): Promise<boolean> => {
      setMenuHidden(true);
      setTextState((prev) => (prev.value === "" && prev.cursor === 0 ? prev : { value: "", cursor: 0 }));
      if (!images.length && resolveRemoteOpenCommand(said)) {
        leaveBar?.();
        go({ view: "remote" });
        return true;
      }
      const attached = images;
      const ok = await onSend(said, attached.length ? attached : undefined);
      if (ok !== false) {
        clearQueuedVibyAttachments();
        setImages([]);
      }
      return ok;
    },
    [go, images, leaveBar, onSend],
  );

  const applySuggestion = (item: Suggestion) => {
    const textarea = wrapRef.current?.querySelector("textarea");
    if (!textarea) return;
    if (item.immediate) {
      setMenuHidden(true);
      setTextareaValue(textarea, "");
      void dispatchSend(item.insert);
      return;
    }
    const after = textarea.value.slice(textState.cursor);
    const next = textarea.value.slice(0, item.replaceStart) + item.insert + after;
    setTextareaValue(textarea, next);
    setTextState({ value: next, cursor: item.replaceStart + item.insert.length });
    setActiveIdx(0);
    setMenuHidden(false);
  };

  const syncFromTextarea = (target: EventTarget | null) => {
    if (typeof HTMLTextAreaElement === "undefined" || !(target instanceof HTMLTextAreaElement)) return;
    const value = target.value;
    const cursor = target.selectionStart ?? value.length;
    if (!hasComposerTrigger(value, cursor)) {
      if (textStateRef.current.value !== "" || textStateRef.current.cursor !== 0) {
        setTextState({ value: "", cursor: 0 });
        setActiveIdx(0);
      }
      return;
    }
    setMenuHidden(false);
    setActiveIdx(0);
    setTextState({ value, cursor });
  };

  const handleKeyDownCapture = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && waitingTurnId && onRunWaiting) {
      const textarea = wrapRef.current?.querySelector("textarea");
      if (!textarea?.value.trim() && !images.length) {
        event.preventDefault();
        event.stopPropagation();
        void onRunWaiting(waitingTurnId);
        return;
      }
    }
    if (!suggestions.length) return;
    const clamped = Math.min(activeIdx, suggestions.length - 1);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIdx((clamped + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIdx((clamped - 1 + suggestions.length) % suggestions.length);
    } else if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      applySuggestion(suggestions[clamped]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setMenuHidden(true);
    }
  };

  return (
    <div
      ref={wrapRef}
      className="viby-composer-box grow"
      onKeyDownCapture={handleKeyDownCapture}
      // After the box's own onChange, never before it: a re-render in the capture phase ran while the
      // box still held its old text, and React put that back over every key typed (2026-11-25).
      onInput={(event) => syncFromTextarea(event.target)}
      onPasteCapture={handlePasteCapture}
    >
      <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={handleFileChange} />
      {images.length > 0 && (
        <div className="viby-image-strip">
          {images.map((src, idx) => (
            <div key={`${idx}-${src.slice(0, 32)}`} className="viby-image-thumb">
              <img src={src} alt="" />
              <button
                type="button"
                className="viby-image-remove"
                aria-label={t("orch.removeImage")}
                title={t("orch.removeImage")}
                onClick={() => setImages((prev) => prev.filter((_, at) => at !== idx))}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      {suggestions.length > 0 && (
        <div className="viby-slash-menu" role="listbox">
          {suggestions.map((item, idx) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={idx === Math.min(activeIdx, suggestions.length - 1)}
              className={`menu-item viby-slash-item${idx === Math.min(activeIdx, suggestions.length - 1) ? " active" : ""}`}
              onMouseDown={(event) => {
                event.preventDefault();
                applySuggestion(item);
              }}
            >
              <span className="mono">{item.label}</span>
              {item.detail && <span className="faint small">{item.detail}</span>}
            </button>
          ))}
        </div>
      )}
      <Composer
        placeholder={placeholder}
        busy={busy}
        disabled={disabled}
        autoFocus={autoFocus}
        canSendEmpty={images.length > 0}
        sendLabel={sendLabel}
        voiceLabel={voiceLabel}
        voiceWords={resolvedVoiceWords}
        draftKey={draftKey}
        keepKey={keepKey}
        hint={<Rich text={t("orch.composerHint")} />}
        leading={
          <button
            type="button"
            className="viby-attach-btn"
            aria-label={t("orch.attachImage")}
            title={t("orch.attachImage")}
            disabled={disabled || images.length >= MAX_IMAGES}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus size={15} />
          </button>
        }
        onDropFiles={(files) => {
          const imgs = files.filter((file) => file.type.startsWith("image/"));
          if (!imgs.length) return false;
          void addImageFiles(imgs);
          return imgs.length === files.length;
        }}
        onEscape={onEscape}
        onSend={dispatchSend}
      />
    </div>
  );
}
