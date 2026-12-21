import { Bot, CalendarClock, Cloud, History, Keyboard, KanbanSquare, Laptop, MessageSquarePlus, MessagesSquare, Palette, Plus, Search, Server, Settings as SettingsIcon, Sparkles, SquareTerminal, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isLocalConfigured, shortLocalModel } from "../../shared/local.js";
import { vibyUse } from "../viby-route.js";
import { tildify } from "../../shared/text.js";
import { call, useAgents, useAppInfo, useChats, useDebounced, useEngines, useOrchestrator, useQuery, useRoutines, useSettings, useSkills, useTasks, useWorkspaces } from "../api.js";
import { runLabel } from "../views/Home.js";
import { Snippet } from "./Snippet.js";
import { fuzzyScore, textSnippet } from "../fuzzy.js";
import { useT, type Key } from "../i18n/index.js";
import { maskPath, maskSecrets, usePrivacy } from "../privacy.js";
import { railViews } from "../rail.js";
import { useAction, useNav, useOverlay } from "../state.js";
import { SHOW_SHORTCUTS_EVENT } from "./Help.js";
import { SETTINGS_SECTIONS } from "../settings-sections.js";
import { FOLLOW, useThemes } from "./ThemePicker.js";
import { useOverlayStack } from "./ui.js";
import { isShortcut } from "../shortcuts.js";

// Ctrl+K: type part of a name and press Enter to land on any agent, chat, workspace, task,
// routine, skill or view. Ctrl+Shift+K does the same from inside a terminal, where Ctrl+K
// belongs to the program.

export const OPEN_SWITCHER_EVENT = "vibeforge:open-switcher";

interface Item {
  id: string;
  title: string;
  sub?: string;
  /** For a run found by its words: the text around the match. */
  snippet?: string;
  /** What it says (a task's details, a routine's prompt, a skill's procedure), found when its name isn't. */
  text?: string;
  kind: Key;
  icon: LucideIcon;
  act: () => void;
}

const LIMIT = 60;
/** Runs are searched by what they said once this much is typed, and this many are listed. */
const RUN_SEARCH_MIN = 3;
const RUN_HITS = 8;
/** Chats listed before anything is typed: the latest few. */
const RECENT_CHATS = 5;

export function Switcher({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { go, open } = useNav();
  const { active: privacyOn } = usePrivacy();
  const home = useAppInfo().data?.home ?? "";
  const settings = useSettings().data;
  const rail = settings?.rail;
  const local = settings?.local;
  const agents = useAgents().data;
  const chats = useChats(undefined).data;
  const workspaces = useWorkspaces().data?.workspaces;
  const tasks = useTasks().data;
  const routines = useRoutines().data;
  const skills = useSkills().data;
  const engines = useEngines().data;
  const orchestrator = useOrchestrator().data;
  const themes = useThemes();
  const [pickTheme] = useAction(async (theme: string) => call("settings.save", { theme }), t("settings.saveFailed"));
  const [setLocal] = useAction(async (active: boolean) => call("settings.save", { local: { active } }), t("settings.saveFailed"));
  const [clearViby] = useAction(async () => call("orchestrator.clear"), t("orch.failed"));
  const [pickThread] = useAction(async (id: string) => call("orchestrator.selectThread", id), t("orch.failed"));
  const [query, setQuery] = useState("");
  const words = useDebounced(query.trim(), 140);
  // One entry per text typed: not kept once the search moves on.
  const runHits = useQuery(words.length >= RUN_SEARCH_MIN ? `switcher:runs:${words}` : null, ["runs"], () => call("runs.search", words, RUN_HITS), { keep: false }).data;
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useOverlay(true);
  // Esc closes it, and focus goes back to what had it (the terminal you were typing in).
  useOverlayStack(box, onClose);

  const items = useMemo<Item[]>(() => {
    const agentName = (id: string | null) => agents?.find((agent) => agent.id === id)?.name;
    return [
      ...railViews(rail).visible.map((item): Item => ({ id: `view:${item.view}`, title: t(item.label), kind: "switcher.view", icon: item.icon, act: () => open(item.view) })),
      { id: "view:settings", title: t("settings.title"), kind: "switcher.view", icon: SettingsIcon, act: () => go({ view: "settings" }) },
      ...(agents ?? []).map((agent): Item => ({
        id: `agent:${agent.id}`,
        title: agent.name,
        kind: "switcher.agent",
        icon: Bot,
        act: () => go({ view: "agents", agentId: agent.id, tab: "brief" }),
      })),
      ...(workspaces ?? []).map((workspace): Item => ({
        id: `workspace:${workspace.id}`,
        title: workspace.name,
        sub: privacyOn ? maskPath(workspace.path, home) : tildify(workspace.path, home),
        kind: "switcher.workspace",
        icon: SquareTerminal,
        act: () => go({ view: "code", workspaceId: workspace.id }),
      })),
      ...(orchestrator?.threads ?? []).map((thread): Item => ({
        id: `viby-thread:${thread.id}`,
        title: thread.title,
        sub: thread.preview || undefined,
        kind: "switcher.vibyThread",
        icon: MessagesSquare,
        act: () => {
          void pickThread(thread.id);
          go({ view: "orchestrator" });
        },
      })),
      ...[...(chats ?? [])]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((chat): Item => ({
          id: `chat:${chat.id}`,
          title: chat.title,
          sub: agentName(chat.agentId),
          kind: "switcher.chat",
          icon: MessagesSquare,
          act: () => go(chat.agentId ? { view: "agents", agentId: chat.agentId, tab: "chats", chatId: chat.id } : { view: "chat", chatId: chat.id }),
        })),
      ...(tasks ?? []).map((task): Item => ({ id: `task:${task.id}`, title: task.title, text: task.body, kind: "switcher.task", icon: KanbanSquare, act: () => go({ view: "tasks", taskId: task.id }) })),
      ...(routines ?? []).map((routine): Item => ({
        id: `routine:${routine.id}`,
        title: routine.name,
        sub: routine.agentName ?? undefined,
        text: routine.prompt,
        kind: "switcher.routine",
        icon: CalendarClock,
        act: () => go({ view: "routines", routineId: routine.id }),
      })),
      ...(skills ?? []).map((skill): Item => ({ id: `skill:${skill.id}`, title: skill.name, sub: skill.description, text: skill.body, kind: "switcher.skill", icon: Sparkles, act: () => go({ view: "skills", skillId: skill.id }) })),
      ...SETTINGS_SECTIONS.map((section): Item => ({
        id: `settings:${section.id}`,
        title: `${t("settings.title")} · ${t(section.label)}`,
        kind: "switcher.setting",
        icon: section.icon,
        act: () => go({ view: "settings", section: section.id }),
      })),
      { id: "shortcuts", title: t("shortcuts.title"), kind: "switcher.setting", icon: Keyboard, act: () => window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT)) },
      { id: "new:viby", title: t("switcher.newViby"), kind: "switcher.action", icon: Sparkles, act: () => { void clearViby(); go({ view: "orchestrator" }); } },
      ...(local?.enabled
        ? [
            !isLocalConfigured(local)
              ? { id: "local:toggle", title: t("switcher.setupLocal"), kind: "switcher.setting" as const, icon: Server, act: () => go({ view: "settings", section: "local" }) }
              : {
                  id: "local:toggle",
                  title: local.active ? t("switcher.useCloud") : t("switcher.useLocal"),
                  // What switching leads to: coding on one side, and where Viby goes (its own setting).
                  sub: t("switcher.localSub", {
                    coding: local.active ? t("rail.cloud") : `${t("rail.local")} · ${shortLocalModel(local.model)}`,
                    viby: settings ? vibyUse({ ...settings, local: { ...local, active: !local.active } }, engines ?? [], t).label : "",
                  }),
                  kind: "switcher.action" as const,
                  icon: local.active ? Cloud : Laptop,
                  act: () => void setLocal(!local.active),
                },
          ]
        : []),
      { id: "new:chat", title: t("switcher.newChat"), kind: "switcher.action", icon: MessageSquarePlus, act: () => go({ view: "chat" }) },
      { id: "new:task", title: t("tasks.new"), kind: "switcher.action", icon: Plus, act: () => go({ view: "tasks", taskId: "new" }) },
      { id: "new:skill", title: t("skills.new"), kind: "switcher.action", icon: Plus, act: () => go({ view: "skills", skillId: "new" }) },
      // Listed once something is typed: "tokyo", Enter, and the whole app is in Tokyo Night.
      { id: `theme:${FOLLOW}`, title: `${t("switcher.theme")} · ${t("settings.followOmarchy")}`, sub: themes?.system?.name, kind: "switcher.theme", icon: Palette, act: () => void pickTheme(FOLLOW) },
      ...(themes?.themes ?? []).map((theme): Item => ({ id: `theme:${theme.id}`, title: `${t("switcher.theme")} · ${theme.name}`, kind: "switcher.theme", icon: Palette, act: () => void pickTheme(theme.id) })),
    ];
  }, [agents, chats, workspaces, orchestrator?.threads, tasks, routines, skills, themes, rail, local, settings, engines, home, privacyOn, t, go, open, pickTheme, setLocal, clearViby, pickThread]);

  const shown = useMemo(() => {
    // Nothing typed: what you were just in comes first (recent chats, workspaces, agents, open
    // tasks); the views, which the rail already shows, come after.
    if (!query.trim()) {
      const rank = (item: Item) => ["viby-thread:", "chat:", "workspace:", "agent:", "task:", "new:", "view:"].findIndex((prefix) => item.id.startsWith(prefix));
      const order = (item: Item) => (rank(item) < 0 ? 99 : rank(item));
      const openTask = (item: Item) => !item.id.startsWith("task:") || tasks?.find((task) => `task:${task.id}` === item.id)?.status !== "done";
      let chatsShown = 0;
      return items
        .filter((item) => openTask(item) && !item.id.startsWith("theme:") && (!item.id.startsWith("chat:") || ++chatsShown <= RECENT_CHATS))
        .sort((a, b) => order(a) - order(b))
        .slice(0, LIMIT);
    }
    return items
      .map((item) => {
        const title = fuzzyScore(query, item.title);
        // The second line (a path, an agent's name) counts only when it holds the query as typed,
        // and below a match in the name: scattered letters match almost any long path.
        const sub = item.sub?.toLowerCase().includes(query.trim().toLowerCase()) ? fuzzyScore(query, item.sub) : -1;
        const score = Math.max(title, sub >= 0 ? sub / 3 : -1);
        if (score >= 0 || !item.text) return { item, score };
        // Below every name: found by what it says, with the words around it.
        const snippet = textSnippet(query, item.text);
        return snippet ? { item: { ...item, snippet }, score: 0 } : { item, score: -1 };
      })
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, LIMIT)
      .map((entry) => entry.item);
  }, [items, query, tasks]);

  // Runs found by their words follow the names; they're a different kind of match, not ranked with them.
  const listed = useMemo<Item[]>(() => {
    if (!query.trim() || words !== query.trim() || !runHits?.length) return shown;
    const runs = runHits.slice(0, RUN_HITS).map((run): Item => {
      const { title, kind } = runLabel(run, engines?.find((engine) => engine.id === run.engine)?.label ?? null);
      return {
        id: `run:${run.id}`,
        title,
        sub: kind,
        snippet: privacyOn ? maskSecrets(run.snippet) : run.snippet,
        kind: "switcher.run",
        icon: History,
        act: () => go({ view: "runs", runId: run.id, filter: "all" }),
      };
    });
    return [...shown.slice(0, LIMIT - runs.length), ...runs];
  }, [shown, runHits, words, query, engines, go, privacyOn]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    item.act();
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || isShortcut("switcher.next", event)) {
      event.preventDefault();
      setActive((index) => (listed.length ? (index + 1) % listed.length : 0));
    } else if (event.key === "ArrowUp" || isShortcut("switcher.prev", event)) {
      event.preventDefault();
      setActive((index) => (listed.length ? (index - 1 + listed.length) % listed.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(listed[active]);
    }
  };

  return createPortal(
    <div className="scrim switcher-scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={box} className="switcher" role="dialog" aria-modal aria-label={t("switcher.title")} tabIndex={-1}>
        <div className="switcher-input">
          <Search size={15} className="faint" />
          <input
            autoFocus
            value={query}
            placeholder={t("switcher.placeholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKey}
            role="combobox"
            aria-label={t("switcher.title")}
            aria-expanded
            aria-controls="switcher-list"
            aria-activedescendant={listed[active] ? `switcher-${active}` : undefined}
          />
        </div>
        <div className="switcher-list" id="switcher-list" role="listbox" aria-label={t("switcher.title")} ref={list}>
          {listed.length === 0 && <div className="faint switcher-empty">{t("switcher.nothing")}</div>}
          {listed.map((item, index) => (
            <div
              key={item.id}
              id={`switcher-${index}`}
              data-index={index}
              role="option"
              className="row"
              aria-selected={index === active}
              onMouseMove={() => index !== active && setActive(index)}
              onClick={() => choose(item)}
            >
              <item.icon size={15} className={index === active ? "accent-text" : "faint"} />
              <span className="vstack grow" style={{ gap: 0, minWidth: 0 }}>
                <span className="row-title truncate">{item.title}</span>
                {item.snippet ? <Snippet text={item.snippet} className="row-sub truncate" /> : item.sub && <span className="row-sub truncate">{item.sub}</span>}
              </span>
              <span className="switcher-kind">{t(item.kind)}</span>
            </div>
          ))}
        </div>
        <div className="switcher-foot faint">{t("switcher.keys")}</div>
      </div>
    </div>,
    document.body,
  );
}
