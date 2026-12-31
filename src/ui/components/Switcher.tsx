import { Bot, CalendarClock, Cloud, File, History, Keyboard, KanbanSquare, Laptop, MessageSquarePlus, MessagesSquare, Palette, Plus, Search, Server, Settings as SettingsIcon, Sparkles, SquareTerminal, TerminalSquare, Users, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isLocalConfigured, shortLocalModel } from "../../shared/local.js";
import { vibyUse } from "../viby-route.js";
import { tildify } from "../../shared/text.js";
import { call, useAccounts, useAgents, useAppInfo, useChats, useDebounced, useEngines, useLive, useOrchestrator, useQuery, useRoutines, useSettings, useSkills, useTasks, useWorkspaces } from "../api.js";
import { useSwitchAccount } from "./AccountSwitcher.js";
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

export { OPEN_SWITCHER_EVENT } from "../events.js";

type SwitcherScope = "all" | "commands" | "files" | "agents" | "tasks" | "workspaces";

interface Item {
  id: string;
  title: string;
  titleLower: string;
  sub?: string;
  subLower?: string;
  /** For a run found by its words: the text around the match. */
  snippet?: string;
  /** What it says (a task's details, a routine's prompt, a skill's procedure), found when its name isn't. */
  text?: string;
  kind: Key;
  scope: Exclude<SwitcherScope, "all">;
  icon: LucideIcon;
  act: () => void;
}

const LIMIT = 60;
/** Runs are searched by what they said once this much is typed, and this many are listed. */
const RUN_SEARCH_MIN = 3;
const RUN_HITS = 8;
/** Chats and Viby threads listed before anything is typed: the latest few. */
const RECENT_CHATS = 5;
const RECENT_THREADS = 4;

const SCOPE_PREFIXES: ReadonlyArray<{ prefix: string; scope: Exclude<SwitcherScope, "all">; label: Key }> = [
  { prefix: ">", scope: "commands", label: "switcher.scope.commands" },
  { prefix: "/", scope: "files", label: "switcher.scope.files" },
  { prefix: "@", scope: "agents", label: "switcher.scope.agents" },
  { prefix: "#", scope: "tasks", label: "switcher.scope.tasks" },
  { prefix: "!", scope: "workspaces", label: "switcher.scope.workspaces" },
];

function parseScopedQuery(raw: string): { scope: SwitcherScope; needle: string } {
  const trimmed = raw.trimStart();
  const hit = SCOPE_PREFIXES.find((entry) => trimmed.startsWith(entry.prefix));
  if (!hit) return { scope: "all", needle: raw.trim() };
  return { scope: hit.scope, needle: trimmed.slice(hit.prefix.length).trim() };
}

function makeItem(base: Omit<Item, "titleLower" | "subLower">): Item {
  return {
    ...base,
    titleLower: base.title.toLowerCase(),
    subLower: base.sub?.toLowerCase(),
  };
}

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
  const live = useLive().data;
  const workspaceFile = useWorkspaces().data;
  const workspaces = workspaceFile?.workspaces;
  const activeWorkspace = workspaces?.find((ws) => ws.id === workspaceFile?.lastWorkspaceId) ?? workspaces?.[0] ?? null;
  const tasks = useTasks().data;
  const routines = useRoutines().data;
  const skills = useSkills().data;
  const engines = useEngines().data;
  const accounts = useAccounts().data ?? [];
  const { switchTo } = useSwitchAccount();
  const orchestrator = useOrchestrator().data;
  const themes = useThemes();
  const [pickTheme] = useAction(async (theme: string) => call("settings.save", { theme }), t("settings.saveFailed"));
  const [setLocal] = useAction(async (active: boolean) => call("settings.save", { local: { active } }), t("settings.saveFailed"));
  const [clearViby] = useAction(async () => call("orchestrator.clear"), t("orch.failed"));
  const [pickThread] = useAction(async (id: string) => call("orchestrator.selectThread", id), t("orch.failed"));
  const [query, setQuery] = useState("");
  const { scope, needle } = useMemo(() => parseScopedQuery(query), [query]);
  const words = useDebounced(needle, 140);
  // One entry per text typed: not kept once the search moves on.
  const runHits = useQuery(
    scope === "all" && words.length >= RUN_SEARCH_MIN ? `switcher:runs:${words}` : null,
    ["runs"],
    () => call("runs.search", words, RUN_HITS),
    { keep: false },
  ).data;
  const fileHits = useQuery(
    scope === "files" && activeWorkspace ? `switcher:files:${activeWorkspace.id}:${words}` : null,
    ["workspaces"],
    () => call("files.search", activeWorkspace!.path, words, 30),
    { keep: false },
  ).data;
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useOverlay(true);
  // Esc closes it, and focus goes back to what had it (the terminal you were typing in).
  useOverlayStack(box, onClose);

  const items = useMemo<Item[]>(() => {
    const agentName = (id: string | null) => agents?.find((agent) => agent.id === id)?.name;
    return [
      ...railViews(rail).visible.map((item): Item => makeItem({ id: `view:${item.view}`, title: t(item.label), kind: "switcher.view", scope: "commands", icon: item.icon, act: () => open(item.view) })),
      makeItem({ id: "view:settings", title: t("settings.title"), kind: "switcher.view", scope: "commands", icon: SettingsIcon, act: () => go({ view: "settings" }) }),
      ...(agents ?? []).map((agent): Item => makeItem({
        id: `agent:${agent.id}`,
        title: agent.name,
        kind: "switcher.agent",
        scope: "agents",
        icon: Bot,
        act: () => go({ view: "agents", agentId: agent.id, tab: "brief" }),
      })),
      ...(live ?? []).map((session): Item => makeItem({
        id: `live:${session.ptyId}`,
        title: session.program ? `${session.program} · ${session.title}` : session.title,
        sub: workspaces?.find((ws) => ws.id === session.workspaceId)?.name,
        kind: "switcher.live",
        scope: "agents",
        icon: TerminalSquare,
        act: () => {
          if (session.workspaceId) void call("workspaces.select", session.workspaceId).catch(() => undefined);
          go({ view: "code", ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}), ptyId: session.ptyId });
        },
      })),
      ...(workspaces ?? []).map((workspace): Item => makeItem({
        id: `workspace:${workspace.id}`,
        title: workspace.name,
        sub: privacyOn ? maskPath(workspace.path, home) : tildify(workspace.path, home),
        kind: "switcher.workspace",
        scope: "workspaces",
        icon: SquareTerminal,
        act: () => {
          void call("workspaces.select", workspace.id).catch(() => undefined);
          go({ view: "code", workspaceId: workspace.id });
        },
      })),
      ...(orchestrator?.threads ?? []).map((thread): Item => makeItem({
        id: `viby-thread:${thread.id}`,
        title: thread.title,
        sub: thread.preview || undefined,
        kind: "switcher.vibyThread",
        scope: "commands",
        icon: MessagesSquare,
        act: () => {
          void pickThread(thread.id);
          go({ view: "orchestrator" });
        },
      })),
      ...[...(chats ?? [])]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((chat): Item => makeItem({
          id: `chat:${chat.id}`,
          title: chat.title,
          sub: agentName(chat.agentId),
          kind: "switcher.chat",
          scope: "agents",
          icon: MessagesSquare,
          act: () => go(chat.agentId ? { view: "agents", agentId: chat.agentId, tab: "chats", chatId: chat.id } : { view: "chat", chatId: chat.id }),
        })),
      ...(tasks ?? []).map((task): Item => makeItem({ id: `task:${task.id}`, title: task.title, text: task.body, kind: "switcher.task", scope: "tasks", icon: KanbanSquare, act: () => go({ view: "tasks", taskId: task.id }) })),
      ...(routines ?? []).map((routine): Item => makeItem({
        id: `routine:${routine.id}`,
        title: routine.name,
        sub: routine.agentName ?? undefined,
        text: routine.prompt,
        kind: "switcher.routine",
        scope: "tasks",
        icon: CalendarClock,
        act: () => go({ view: "routines", routineId: routine.id }),
      })),
      ...(skills ?? []).map((skill): Item => makeItem({ id: `skill:${skill.id}`, title: skill.name, sub: skill.description, text: skill.body, kind: "switcher.skill", scope: "commands", icon: Sparkles, act: () => go({ view: "skills", skillId: skill.id }) })),
      ...SETTINGS_SECTIONS.map((section): Item => makeItem({
        id: `settings:${section.id}`,
        title: `${t("settings.title")} · ${t(section.label)}`,
        kind: "switcher.setting",
        scope: "commands",
        icon: section.icon,
        act: () => go({ view: "settings", section: section.id }),
      })),
      makeItem({ id: "shortcuts", title: t("shortcuts.title"), kind: "switcher.setting", scope: "commands", icon: Keyboard, act: () => window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT)) }),
      makeItem({ id: "new:viby", title: t("switcher.newViby"), kind: "switcher.action", scope: "commands", icon: Sparkles, act: () => { void clearViby(); go({ view: "orchestrator" }); } }),
      ...(local?.enabled
        ? [
            !isLocalConfigured(local)
              ? makeItem({ id: "local:toggle", title: t("switcher.setupLocal"), kind: "switcher.setting", scope: "commands", icon: Server, act: () => go({ view: "settings", section: "local" }) })
              : makeItem({
                  id: "local:toggle",
                  title: local.active ? t("switcher.useCloud") : t("switcher.useLocal"),
                  // What switching leads to: coding on one side, and where Viby goes (its own setting).
                  sub: t("switcher.localSub", {
                    coding: local.active ? t("rail.cloud") : `${t("rail.local")} · ${shortLocalModel(local.model)}`,
                    viby: settings ? vibyUse({ ...settings, local: { ...local, active: !local.active } }, engines ?? [], t).label : "",
                  }),
                  kind: "switcher.action",
                  scope: "commands",
                  icon: local.active ? Cloud : Laptop,
                  act: () => void setLocal(!local.active),
                }),
          ]
        : []),
      ...accounts
        .filter((provider) => provider.mode === "env-dir" && provider.accounts.length >= 2)
        .flatMap((provider) => {
          const shortLabel = provider.label.split(" · ")[0];
          return provider.accounts
            .filter((acc) => !acc.active)
            .map((acc): Item =>
              makeItem({
                id: `account:${provider.id}:${acc.id}`,
                title: t("accounts.switcherAction", { provider: shortLabel, account: acc.label }),
                sub: acc.identity.plan || undefined,
                kind: "switcher.action",
                scope: "commands",
                icon: Users,
                act: () => void switchTo(provider.id, shortLabel, acc.id),
              }),
            );
        }),
      makeItem({ id: "new:chat", title: t("switcher.newChat"), kind: "switcher.action", scope: "commands", icon: MessageSquarePlus, act: () => go({ view: "chat" }) }),
      makeItem({ id: "new:task", title: t("tasks.new"), kind: "switcher.action", scope: "commands", icon: Plus, act: () => go({ view: "tasks", taskId: "new" }) }),
      makeItem({ id: "new:skill", title: t("skills.new"), kind: "switcher.action", scope: "commands", icon: Plus, act: () => go({ view: "skills", skillId: "new" }) }),
      // Listed once something is typed: "tokyo", Enter, and the whole app is in Tokyo Night.
      makeItem({ id: `theme:${FOLLOW}`, title: `${t("switcher.theme")} · ${t("settings.followOmarchy")}`, sub: themes?.system?.name, kind: "switcher.theme", scope: "commands", icon: Palette, act: () => void pickTheme(FOLLOW) }),
      ...(themes?.themes ?? []).map((theme): Item => makeItem({ id: `theme:${theme.id}`, title: `${t("switcher.theme")} · ${theme.name}`, kind: "switcher.theme", scope: "commands", icon: Palette, act: () => void pickTheme(theme.id) })),
    ];
  }, [accounts, agents, live, chats, workspaces, orchestrator?.threads, tasks, routines, skills, themes, rail, local, settings, engines, home, privacyOn, t, go, open, pickTheme, setLocal, clearViby, pickThread, switchTo]);

  const shown = useMemo(() => {
    if (scope === "files") {
      if (!activeWorkspace || !fileHits?.length) return [];
      return fileHits.map((hit) =>
        makeItem({
          id: `file:${hit.path}`,
          title: hit.name,
          sub: hit.relPath,
          kind: "switcher.file",
          scope: "files",
          icon: File,
          act: () => {
            go({ view: "code", workspaceId: activeWorkspace.id });
            window.dispatchEvent(new CustomEvent("vibeforge:open-viewer", { detail: { workspaceId: activeWorkspace.id, path: hit.path } }));
          },
        }),
      );
    }
    const pool = scope === "all" ? items : items.filter((item) => item.scope === scope);
    // Nothing typed: what you were just in comes first (capped Viby threads & recent chats,
    // workspaces, agents, open tasks); the views, which the rail already shows, come after.
    if (!needle) {
      const rank = (item: Item) => ["viby-thread:", "chat:", "live:", "workspace:", "agent:", "task:", "routine:", "new:", "view:"].findIndex((prefix) => item.id.startsWith(prefix));
      const order = (item: Item) => (rank(item) < 0 ? 99 : rank(item));
      const openTask = (item: Item) => !item.id.startsWith("task:") || tasks?.find((task) => `task:${task.id}` === item.id)?.status !== "done";
      let chatsShown = 0;
      let threadsShown = 0;
      return pool
        .filter(
          (item) =>
            openTask(item) &&
            (scope === "commands" || !item.id.startsWith("theme:")) &&
            (!item.id.startsWith("chat:") || ++chatsShown <= RECENT_CHATS) &&
            (!item.id.startsWith("viby-thread:") || ++threadsShown <= RECENT_THREADS),
        )
        .sort((a, b) => order(a) - order(b))
        .slice(0, LIMIT);
    }
    const needleLower = needle.toLowerCase();
    return pool
      .map((item) => {
        const title = fuzzyScore(needle, item.title);
        // The second line (a path, an agent's name) counts only when it holds the query as typed,
        // and below a match in the name: scattered letters match almost any long path.
        const sub = item.subLower?.includes(needleLower) && item.sub ? fuzzyScore(needle, item.sub) : -1;
        const score = Math.max(title, sub >= 0 ? sub / 3 : -1);
        if (score >= 0 || !item.text) return { item, score };
        // Below every name: found by what it says, with the words around it.
        const snippet = textSnippet(needle, item.text);
        return snippet ? { item: { ...item, snippet }, score: 0 } : { item, score: -1 };
      })
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, LIMIT)
      .map((entry) => entry.item);
  }, [items, scope, needle, tasks, activeWorkspace, fileHits, go]);

  // Runs found by their words follow the names; they're a different kind of match, not ranked with them.
  const listed = useMemo<Item[]>(() => {
    if (scope !== "all" || !needle || words !== needle || !runHits?.length) return shown;
    const runs = runHits.slice(0, RUN_HITS).map((run): Item => {
      const { title, kind } = runLabel(run, engines?.find((engine) => engine.id === run.engine)?.label ?? null);
      return makeItem({
        id: `run:${run.id}`,
        title,
        sub: kind,
        snippet: privacyOn ? maskSecrets(run.snippet) : run.snippet,
        kind: "switcher.run",
        scope: "commands",
        icon: History,
        act: () => go({ view: "runs", runId: run.id, filter: "all" }),
      });
    });
    return [...shown.slice(0, LIMIT - runs.length), ...runs];
  }, [shown, runHits, words, scope, needle, engines, go, privacyOn]);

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
            ref={inputRef}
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
        <div className="switcher-scopes" role="group" aria-label={t("switcher.scopes")}>
          {SCOPE_PREFIXES.map((entry) => (
            <button
              key={entry.scope}
              type="button"
              className={`switcher-scope-btn${scope === entry.scope ? " is-active" : ""}`}
              onClick={() => {
                setQuery(scope === entry.scope ? needle : `${entry.prefix} ${needle}`);
                inputRef.current?.focus();
              }}
            >
              <span className="mono">{entry.prefix}</span>
              <span>{t(entry.label)}</span>
            </button>
          ))}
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
