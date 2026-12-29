import {
  AlertTriangle,
  Bot,
  BookOpen,
  Brain,
  Check,
  CheckCheck,
  ChevronDown,
  Copy,
  FolderOpen,
  FolderPlus,
  Gauge,
  History,
  MessageSquarePlus,
  MessagesSquare,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  SquareTerminal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatAttention } from "../attention.js";
import { formatAgyOrchestratorSummary, launchKind, sameAgyOrchestrator, type AgyOrchestratorConfig } from "../../shared/launch-options.js";
import { LaunchOptionsFields } from "../components/LaunchOptionsFields.js";
import type { Agent, AgentTier, ChatView, Engine, LiveSession } from "../../shared/api.js";
import { type MemoryProposal, withAppendedLines } from "../../shared/memory.js";
import { dayKey, listText } from "../../shared/text.js";
import { call, useAgents, useChats, useEngines, useInbox, useLive, useQuery, useSettings, useSkills, useWorkspaces } from "../api.js";
import { useShownPath } from "../privacy.js";
import { autosaveDue, oneLine } from "../autosave.js";
import { forgetDraft, readDraft, seedDraft, useDraftEdits, useDraftState, useLeftDraft, useSavedAway, type EditRules } from "../drafts.js";
import { SessionPane } from "../components/Session.js";
import { SidePanel, StripItem } from "../components/SidePanel.js";
import { LoadFailed, UnreadableFiles, useUnreadableOf } from "../components/LoadState.js";
import { Avatar, Button, Chip, Empty, Field, Input, Modal, Notice, SecretNote, Segmented, Select, Sheet, ShortAgo, StatusDot, Tabs, TextArea, TimeAgo, Toggle, type FieldControl } from "../components/ui.js";
import { Welcome, WelcomeList, WelcomeRow } from "../components/Welcome.js";
import { ListBar, NoMatch, PickMark, activeFilterLabels, useList, type ListLabels, type ListRules } from "../components/ListTools.js";
import { matchesQuery, nameOrder, timeOf, type ListSpec } from "../list-view.js";
import { deleteEach, useAction, useConfirm, useDeleted, useDeletedMany, useDropMissing, useNav, useOptionalNav, useToast, type AgentTab, type Route } from "../state.js";
import { forget, recall, remember } from "../remember.js";
import { isShortcut } from "../shortcuts.js";
import { RunRow } from "./Home.js";
import { AGENT_CHAT_LIST, useChatList } from "./chat-list.js";
import { AgentLaunchDialog } from "./code/AgentLaunchDialog.js";
import { EngineStandIn, LibraryConflicts, SyncMark, SyncSwitch, WaitingFolders, useLibrary, useSyncReady } from "../components/LibrarySync.js";
import { Rich } from "../i18n/Rich.js";
import { useT, type Translator } from "../i18n/index.js";

/** Save on Ctrl+S while a form is on screen. */
export function useSaveShortcut(save: () => void, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (isShortcut("form.save", event)) {
        event.preventDefault();
        save();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [save, enabled]);
}

/**
 * A page editor saves on its own a moment after typing stops, and on the way out; Ctrl+S saves at
 * once. `value` is what is being edited, so each change restarts the wait. Each value is tried
 * once (see autosaveDue), so one that doesn't stick isn't saved again every second.
 */
export function useAutosave(value: unknown, dirty: boolean, ready: boolean, save: () => void, delay = 800): () => void {
  const latest = useRef({ save, dirty, ready });
  const cancelled = useRef(false);
  latest.current = { save, dirty: dirty && !cancelled.current, ready };
  const key = JSON.stringify(value);
  const attempted = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (cancelled.current || !autosaveDue(key, attempted.current, dirty, ready)) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      if (cancelled.current) return;
      attempted.current = key;
      latest.current.save();
    }, delay);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [key, dirty, ready, delay]);
  useEffect(
    () => () => {
      if (!cancelled.current && latest.current.dirty && latest.current.ready) latest.current.save();
    },
    [],
  );
  useSaveShortcut(() => latest.current.save(), dirty && ready && !cancelled.current);
  return () => {
    cancelled.current = true;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    latest.current.dirty = false;
  };
}

/**
 * Changes left from an earlier visit, maybe long ago: said first, with Save and Discard. Until one
 * is pressed (or the person goes on writing) the editor doesn't save them on its own, so they can't
 * land over a change made since.
 */
export function RestoredNote({ text, saving, canSave, onSave, onDiscard }: { text: string; saving: boolean; canSave: boolean; onSave: () => void; onDiscard: () => void }) {
  const t = useT();
  return (
    <Notice tone="warn" icon={Pencil}>
      <div className="hstack wrap restored-note">
        <span className="grow">{text}</span>
        <Button size="sm" icon={Check} busy={saving} disabled={!canSave} onClick={onSave}>
          {t("common.save")}
        </Button>
        <Button size="sm" variant="ghost" icon={Undo2} onClick={onDiscard}>
          {t("common.discard")}
        </Button>
      </div>
    </Notice>
  );
}

/** Where an autosaving editor is: saving, waiting to save, or saved (with what that means). */
export function SaveState({ dirty, saving, note }: { dirty: boolean; saving: boolean; note?: ReactNode }) {
  const t = useT();
  return <span className="faint save-state">{saving ? t("common.saving") : dirty ? t("common.unsaved") : (note ?? t("common.saved"))}</span>;
}

export function EngineSelect({ engines, value, onChange, allowMissing, id }: { engines: Engine[]; value: string; onChange: (id: string) => void; allowMissing?: string; id?: string }) {
  const t = useT();
  return (
    // Named by its Field's label when it has one (the id), else as what it picks: the CLI.
    <Select id={id} aria-label={id ? undefined : t("common.engine")} value={value} onChange={(event) => onChange(event.target.value)}>
      {!value && <option value="">{t("agents.pickEngine")}</option>}
      {engines
        .filter((engine) => engine.available || engine.id === allowMissing)
        .map((engine) => (
          <option key={engine.id} value={engine.id}>
            {engine.label}
            {engine.available ? "" : ` ${t("common.notOnPath")}`}
          </option>
        ))}
    </Select>
  );
}
// A Field labels it like a plain Select.
(EngineSelect as FieldControl).fieldName = "id";

// ------------------------------------------------------------------ view

const AGENT_SCOPE = "agents.tab";
const AGENT_TABS: readonly AgentTab[] = ["brief", "memory", "skills", "folders", "runs", "settings", "chats"];

function isAgentPlace(value: unknown): value is { tab: AgentTab; chatId?: string } {
  const place = value as { tab?: unknown; chatId?: unknown } | null;
  return Boolean(place && AGENT_TABS.includes(place.tab as AgentTab) && (place.chatId === undefined || typeof place.chatId === "string"));
}

/**
 * Where an agent was left: its tab, and the chat last open on its legacy Chats tab (kept while on
 * another tab). An agent opens on Brief by default so Code is the primary home for live sessions.
 */
function agentPlace(agentId: string): { agentId: string; tab: AgentTab; chatId?: string } {
  const place = recall(AGENT_SCOPE, agentId, isAgentPlace);
  return { agentId, tab: place?.tab ?? "brief", chatId: place?.tab === "chats" ? place.chatId : undefined };
}

/** The chat last open on an agent's Chats tab. */
function lastChat(agentId: string): string | undefined {
  return recall(AGENT_SCOPE, agentId, isAgentPlace)?.chatId;
}

type AgentFilter = "live" | "waiting" | "review" | "missing";
type AgentSort = "name" | "recent" | "engine";
const AGENT_LIST: ListSpec<AgentFilter, AgentSort> = { key: "agents", filters: ["live", "waiting", "review", "missing"], sorts: ["name", "recent", "engine"], defaultSort: "name" };

export function AgentsView({ route }: { route: Extract<Route, { view: "agents" }> }) {
  const t = useT();
  const { go } = useNav();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const agents = useAgents();
  const unreadableFiles = useUnreadableOf("agent").length;
  const chats = useChats(undefined).data ?? [];
  const inbox = useInbox().data ?? [];
  const engines = useEngines().data ?? [];
  const sessions = useLive().data ?? [];
  const proposedCounts = useQuery("memory-proposal-counts", ["agents"], () => call("agents.proposalCounts")).data ?? {};
  const [creating, setCreating] = useState(false);
  const library = useLibrary().data;
  const syncReady = useSyncReady().ready;
  const list = agents.data ?? [];
  // A list that couldn't be read says so, and isn't taken for "no agents" (nor drops the one asked for).
  const unreadable = agents.error !== null && agents.data === undefined;
  const selected = list.find((agent) => agent.id === route.agentId) ?? null;
  useDropMissing(agents.loaded && !unreadable, Boolean(route.agentId) && !selected, { view: "agents" });
  const chatAttention = useChatAttention();
  const wants = (agentId: string) => [...chatAttention.values()].some((mark) => mark.agentId === agentId && mark.attention === "waiting");

  // Each agent keeps the tab (and chat) it was left on; a link that names no tab lands on Brief.
  const tab = route.tab ?? (route.agentId ? agentPlace(route.agentId).tab : "brief");
  const chatId = route.tab ? route.chatId : route.agentId ? agentPlace(route.agentId).chatId : undefined;
  useEffect(() => {
    if (route.agentId && selected) remember(AGENT_SCOPE, route.agentId, { tab, chatId: tab === "chats" ? chatId : lastChat(route.agentId) });
  }, [route.agentId, selected, tab, chatId]);

  // ------------------------------------------------ search, filter, sort, select
  const engineOf = (agent: Agent) => engines.find((item) => item.id === agent.engine);
  const codeLive = (agentId: string) => sessions.some((session) => session.agentId === agentId && !session.chatId);
  const chatLive = (agentId: string) => codeLive(agentId) || chats.some((chat) => chat.agentId === agentId && chat.live);
  const unreadOf = (agentId: string) => inbox.filter((run) => run.agentId === agentId).length;
  // Its latest Code session or chat, else when it was last changed.
  const activeAt = (agent: Agent) =>
    Math.max(
      timeOf(agent.updatedAt),
      ...sessions.filter((s) => s.agentId === agent.id).map((s) => timeOf(s.startedAt)),
      ...chats.filter((chat) => chat.agentId === agent.id).map((chat) => timeOf(chat.updatedAt)),
    );
  const collator = nameOrder(t.language);
  const rules: ListRules<Agent, AgentFilter, AgentSort> = {
    test: (filter, agent) => {
      if (filter === "live") return chatLive(agent.id);
      if (filter === "waiting") return wants(agent.id);
      if (filter === "review") return unreadOf(agent.id) > 0;
      const engine = engineOf(agent);
      return Boolean(engine && !engine.available);
    },
    search: (query, agent) => matchesQuery(query, agent.name, engineOf(agent)?.label ?? agent.engine, agent.goodAt),
    compare: (sort, a, b) => {
      if (sort === "recent") return Number(chatLive(b.id)) - Number(chatLive(a.id)) || activeAt(b) - activeAt(a);
      if (sort === "engine") return collator.compare(engineOf(a)?.label ?? a.engine, engineOf(b)?.label ?? b.engine) || collator.compare(a.name, b.name);
      return collator.compare(a.name, b.name);
    },
  };
  const view = useList(AGENT_LIST, list, rules, (agent) => agent.id);
  const { selection } = view;
  const labels: ListLabels<AgentFilter, AgentSort> = {
    filters: { live: t("agents.filter.live"), waiting: t("list.filter.waiting"), review: t("agents.filter.review"), missing: t("agents.filter.missing") },
    sorts: { name: t("list.sort.name"), recent: t("list.sort.recent"), engine: t("list.sort.engine") },
    sortChips: { name: t("list.sortShort.name"), recent: t("list.sortShort.recent"), engine: t("list.sortShort.engine") },
  };
  const [deletePicked, deleting] = useAction(async () => {
    const picked = selection.picked;
    if (!picked.length) return;
    // Deleting is undone from the toast. Only a running session asks first: stopping it can't be undone.
    const running = picked.filter((agent) => sessions.some((session) => session.agentId === agent.id && session.runId)).length;
    if (running) {
      const one = picked.length === 1;
      const ok = await confirm({
        title: one ? t("common.deleteNamed", { name: picked[0].name }) : t.count("agents.deleteManyTitle", picked.length),
        body: one ? t("agents.deleteRunningBody") : t.count("list.deleteLiveBody", running),
        confirm: t("common.stopAndDelete"),
        danger: true,
      });
      if (!ok) return;
    }
    const { gone, deleted: undo, error } = await deleteEach(picked, (agent) => call("agents.delete", agent.id));
    for (const agent of gone) forget(AGENT_SCOPE, agent.id);
    if (selected && gone.includes(selected)) go({ view: "agents" });
    if (gone.length === 1) deleted(t("common.deletedNamed", { name: gone[0].name }), undo[0]);
    else deletedMany(t.count("agents.deletedMany", gone.length), undo);
    if (error) throw error;
    selection.setSelecting(false);
  }, t("agents.deleteFailed"));
  // All of them syncing already: the button stops them; otherwise it starts the rest.
  const pickedSync = selection.picked.length > 0 && selection.picked.every((agent) => library?.agents[agent.id]?.on);
  const [syncPicked, syncing] = useAction(async () => {
    for (const agent of selection.picked) if (Boolean(library?.agents[agent.id]?.on) === pickedSync) await call("sync.setAgent", agent.id, !pickedSync);
  }, t("library.setFailed"));

  const startNew = () => {
    // A template looked at and left as it was isn't a draft worth coming back to.
    if (!ownAgentDraft(t)) forgetDraft(NEW_AGENT_DRAFT);
    setCreating(true);
  };
  const startFrom = (template: AgentTemplate) => {
    seedDraft(NEW_AGENT_DRAFT, { ...BLANK_AGENT, ...templateText(t, template) });
    setCreating(true);
  };

  return (
    <div className="view split-list agents-view">
      <SidePanel
        id="agents"
        title={t("agents.title")}
        overview={{ icon: Bot, shown: !route.agentId, go: () => go({ view: "agents" }) }}
        actions={
          <Button size="sm" icon={Plus} onClick={startNew} tip={t("agents.newTip")}>
            {t("common.new")}
          </Button>
        }
        strip={
          <>
            <StripItem label={t("agents.empty.action")} onClick={startNew}>
              <Plus size={16} />
            </StripItem>
            {view.ordered.map((agent) => (
              <StripItem
                key={agent.id}
                label={agent.name}
                selected={agent.id === selected?.id}
                onClick={() => go({ view: "agents", ...agentPlace(agent.id) })}
                badge={wants(agent.id) ? <span className="ws-state waiting in-strip" /> : chatLive(agent.id) ? <span className="strip-live" /> : undefined}
              >
                <Avatar name={agent.name} />
              </StripItem>
            ))}
          </>
        }
      >
        <ListBar
          list={view}
          labels={labels}
          placeholder={t("agents.search")}
          selectTip={t("list.selectDeleteTip")}
          actions={
            <>
              {syncReady && (
                <Button size="sm" icon={RefreshCw} busy={syncing} disabled={!selection.picked.length} onClick={() => void syncPicked()} tip={t(pickedSync ? "library.stopPickedTip" : "library.syncPickedTip")}>
                  {t(pickedSync ? "library.stopPicked" : "library.syncPicked")}
                </Button>
              )}
              <Button size="sm" variant="danger" icon={Trash2} busy={deleting} disabled={!selection.picked.length} onClick={() => void deletePicked()} tip={t("list.deleteSelectedTip")}>
                {t("common.delete")}
              </Button>
            </>
          }
        />
        <div className="list-scroll" onKeyDown={selection.onKeyDown}>
          <LoadFailed query={agents} />
          <UnreadableFiles kind="agent" reload={agents.reload} />
          {agents.loaded && !unreadable && !unreadableFiles && list.length === 0 && <div className="faint" style={{ padding: "12px 10px" }}>{t("agents.none")}</div>}
          {list.length > 0 && view.shown.length === 0 && <NoMatch hasQuery={view.hasQuery} filters={activeFilterLabels(view, labels)} onClear={view.clear} />}
          {view.shown.map((agent) => {
            const live = chatLive(agent.id);
            const unread = unreadOf(agent.id);
            const engine = engineOf(agent);
            return (
              <button
                key={agent.id}
                type="button"
                className={`row${wants(agent.id) ? " needs-you" : ""}`}
                aria-current={(!selection.selecting && agent.id === selected?.id) || undefined}
                aria-pressed={selection.selecting ? selection.isPicked(agent.id) : undefined}
                onClick={() => (selection.selecting ? selection.toggle(agent.id) : go({ view: "agents", ...agentPlace(agent.id) }))}
              >
                {selection.selecting ? <PickMark picked={selection.isPicked(agent.id)} /> : <Avatar name={agent.name} />}
                <span className="vstack grow" style={{ gap: 0 }}>
                  <span className="row-title truncate">{agent.name}</span>
                  {agent.goodAt && <span className="agent-specialty truncate-2" title={agent.goodAt}>{agent.goodAt}</span>}
                  <span className="row-sub truncate" style={engine && !engine.available ? { color: "var(--red)" } : undefined}>
                    {engine?.label ?? agent.engine}
                    {engine && !engine.available ? ` · ${t("common.missing")}` : ""}
                  </span>
                </span>
                <SyncMark item={library?.agents[agent.id]} />
                {proposedCounts[agent.id] > 0 && (
                  <Chip icon={Brain} title={t.count("agents.proposedCount", proposedCounts[agent.id])}>
                    {proposedCounts[agent.id]}
                  </Chip>
                )}
                {unread > 0 && (
                  <Chip tone="accent" title={t.count("home.status.review", unread).replaceAll("**", "")}>
                    {unread}
                  </Chip>
                )}
                {live && <StatusDot status="running" title={t("agents.chatLive")} />}
              </button>
            );
          })}
        </div>
      </SidePanel>
      {selected ? (
        <AgentDetail key={selected.id} agent={selected} tab={tab} chatId={chatId} />
      ) : route.agentId || !agents.loaded || unreadable ? null : (
        <AgentsWelcome agents={list} chats={chats} sessions={sessions} unreadOf={unreadOf} proposed={proposedCounts} onNew={startNew} onTemplate={startFrom} />
      )}
      {creating && (
        <NewAgent
          onClose={() => setCreating(false)}
          onCreated={(agent) => {
            setCreating(false);
            go({ view: "agents", agentId: agent.id, tab: "brief" });
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ create

function FolderList({ places, onRemove }: { places: string[]; onRemove?: (place: string) => void }) {
  const t = useT();
  const shownPath = useShownPath();
  const exists = useQuery(`exists:${places.join("|")}`, [], async () => Promise.all(places.map((place) => call("app.pathExists", place))));
  return (
    <div className="vstack" style={{ gap: 6 }}>
      {places.map((place, index) => (
        <div key={place} className="card hstack" style={{ padding: "8px 10px" }}>
          <FolderOpen size={14} className={exists.data?.[index] === false ? undefined : "accent-text"} style={exists.data?.[index] === false ? { color: "var(--red)" } : undefined} />
          <span className="mono truncate grow">{shownPath(place)}</span>
          {exists.data?.[index] === false && <Chip tone="bad">{t("common.missing")}</Chip>}
          <Button size="sm" variant="ghost" icon={FolderOpen} title={t("common.open")} onClick={() => void call("app.openPath", place)} />
          {onRemove && <Button size="sm" variant="ghost" icon={X} title={t("common.remove")} onClick={() => onRemove(place)} />}
        </div>
      ))}
    </div>
  );
}

const NEW_AGENT_DRAFT = "agent:new";
const BLANK_AGENT: {
  name: string;
  brief: string;
  engine: string;
  places: string[];
  allowRoutines: boolean;
  goodAt: string;
  model: string;
  effort: string;
  cliMode: string;
  agyOrchestrator: AgyOrchestratorConfig | null;
} = {
  name: "",
  brief: "",
  engine: "",
  places: [],
  allowRoutines: true,
  goodAt: "",
  model: "",
  effort: "",
  cliMode: "",
  agyOrchestrator: null,
};
const TEMPLATES = ["builder", "reviewer", "fixer", "tester"] as const;
type AgentTemplate = (typeof TEMPLATES)[number];

function templateText(t: Translator, id: AgentTemplate): { name: string; goodAt: string; brief: string } {
  return { name: t(`agents.template.${id}.name`), goodAt: t(`agents.template.${id}.goodAt`), brief: t(`agents.template.${id}.brief`) };
}

/** Whether an unsaved new agent holds anything the person put there: more than a template's text and the engine filled in for them. */
function ownAgentDraft(t: Translator): boolean {
  const draft = readDraft<Partial<typeof BLANK_AGENT>>(NEW_AGENT_DRAFT);
  if (!draft) return false;
  if (draft.places?.length) return true;
  const text = [draft.name, draft.goodAt, draft.brief].map((part) => part ?? "");
  if (!text.join("").trim()) return false;
  return !TEMPLATES.some((id) => {
    const from = templateText(t, id);
    return [from.name, from.goodAt, from.brief].every((part, index) => part === text[index]);
  });
}

/** Agents with none of them open: who wants something, the chats to go back to, or the templates when there are no agents yet. */
function AgentsWelcome({
  agents,
  chats,
  sessions,
  unreadOf,
  proposed,
  onNew,
  onTemplate,
}: {
  agents: Agent[];
  chats: ChatView[];
  sessions: LiveSession[];
  unreadOf: (agentId: string) => number;
  proposed: Record<string, number>;
  onNew: () => void;
  onTemplate: (template: AgentTemplate) => void;
}) {
  const t = useT();
  const { go } = useNav();
  const marks = useChatAttention();
  const named = new Map(agents.map((agent) => [agent.id, agent]));
  const liveInCode = sessions.filter((s) => s.agentId && named.has(s.agentId) && !s.chatId && s.workspaceId);
  const talks = chats
    .filter((chat) => chat.agentId && named.has(chat.agentId))
    .sort((a, b) => Number(b.live) - Number(a.live) || timeOf(b.updatedAt) - timeOf(a.updatedAt));
  const asks = (chat: ChatView) => marks.get(chat.id)?.attention === "waiting";
  const openChat = (chat: ChatView) => go({ view: "agents", agentId: chat.agentId!, tab: "chats", chatId: chat.id });
  const waiting = [
    ...talks.filter(asks).map((chat) => ({ key: chat.id, agent: named.get(chat.agentId!)!, title: chat.title, meta: t("status.question"), asks: true, open: () => openChat(chat) })),
    ...agents.flatMap((agent) => {
      const runs = unreadOf(agent.id);
      const lines = proposed[agent.id] ?? 0;
      return [
        ...(runs ? [{ key: `${agent.id}:runs`, agent, title: agent.name, meta: t.count("home.status.review", runs).replaceAll("**", ""), asks: false, open: () => go({ view: "agents", agentId: agent.id, tab: "runs" }) }] : []),
        ...(lines ? [{ key: `${agent.id}:memory`, agent, title: agent.name, meta: t.count("agents.proposedCount", lines), asks: false, open: () => go({ view: "agents", agentId: agent.id, tab: "memory" }) }] : []),
      ];
    }),
  ];
  const recent = talks.filter((chat) => !asks(chat));
  const kept = ownAgentDraft(t);

  return (
    <Welcome
      icon={Bot}
      title={t("welcome.agents.title")}
      body={<Rich text={t("welcome.agents.body")} />}
      actions={
        <Button variant="primary" icon={Plus} onClick={onNew}>
          {kept ? t("welcome.continueDraft") : t("agents.empty.action")}
        </Button>
      }
    >
      {agents.length === 0 && !kept && (
        <WelcomeList
          title={t("agents.templates")}
          items={TEMPLATES}
          limit={TEMPLATES.length}
          row={(id) => <WelcomeRow key={id} icon={<Avatar name={t(`agents.template.${id}.name`)} />} title={t(`agents.template.${id}.label`)} meta={t(`agents.template.${id}.goodAt`)} onClick={() => onTemplate(id)} />}
        />
      )}
      <WelcomeList title={t("home.waiting.title")} items={waiting} row={(item) => <WelcomeRow key={item.key} icon={<Avatar name={item.agent.name} />} title={item.title} meta={item.asks ? `${item.agent.name} · ${item.meta}` : item.meta} wants={item.asks} onClick={item.open} />} />
      <WelcomeList
        title={t("agents.liveInCode")}
        items={liveInCode}
        row={(session) => {
          const agent = named.get(session.agentId!)!;
          return (
            <WelcomeRow
              key={session.ptyId}
              icon={<Avatar name={agent.name} />}
              title={agent.name}
              meta={session.title}
              end={<ShortAgo iso={session.startedAt} />}
              onClick={() => go({ view: "code", workspaceId: session.workspaceId!, ptyId: session.ptyId })}
            />
          );
        }}
      />
      <WelcomeList
        title={t("welcome.recent")}
        items={recent}
        row={(chat) => {
          const agent = named.get(chat.agentId!)!;
          return <WelcomeRow key={chat.id} icon={<Avatar name={agent.name} />} title={chat.title} meta={chat.live ? `${agent.name} · ${t("session.live")}` : agent.name} end={<ShortAgo iso={chat.updatedAt} />} onClick={() => openChat(chat)} />;
        }}
      />
      {talks.length === 0 && liveInCode.length === 0 && (
        <WelcomeList
          title={t("welcome.agents.start")}
          items={agents}
          row={(agent) => <WelcomeRow key={agent.id} icon={<Avatar name={agent.name} />} title={agent.name} meta={agent.goodAt || undefined} onClick={() => go({ view: "agents", agentId: agent.id, tab: "brief" })} />}
        />
      )}
    </Welcome>
  );
}

function NewAgent({ onClose, onCreated }: { onClose: () => void; onCreated: (agent: Agent) => void }) {
  const t = useT();
  const { go } = useNav();
  const engines = useEngines().data ?? [];
  const settings = useSettings().data;
  const available = engines.filter((engine) => engine.available);
  // Kept as a draft, as a new task, skill or routine is: Esc or a click outside doesn't lose a long brief.
  const [form, setForm] = useDraftState(NEW_AGENT_DRAFT, BLANK_AGENT);
  const { name, brief, engine, places, allowRoutines, agyOrchestrator } = form;
  const goodAt = form.goodAt ?? "";
  const model = form.model ?? "";
  const effort = form.effort ?? "";
  const cliMode = form.cliMode ?? "";
  const selectedEngineRow = engines.find((item) => item.id === engine) ?? null;
  const isAgyEngine = Boolean(selectedEngineRow && launchKind(selectedEngineRow) === "agy");
  const setName = (next: string) => setForm((prev) => ({ ...prev, name: next }));
  const setBrief = (next: string) => setForm((prev) => ({ ...prev, brief: next }));
  const setEngine = (next: string) => setForm((prev) => ({ ...prev, engine: next, model: "", effort: "", cliMode: "", agyOrchestrator: null }));
  const setPlaces = (update: (prev: string[]) => string[]) => setForm((prev) => ({ ...prev, places: update(prev.places) }));
  const setAllowRoutines = (next: boolean) => setForm((prev) => ({ ...prev, allowRoutines: next }));

  useEffect(() => {
    if (engine || !available.length) return;
    const preferred = available.find((item) => item.id === settings?.defaultEngine) ?? available[0];
    setEngine(preferred.id);
  }, [available, engine, settings]);

  const [pick] = useAction(async () => {
    const folder = await call("app.pickFolder", t("agents.pickFolder"));
    if (folder && !places.includes(folder)) setPlaces((prev) => [...prev, folder]);
  });
  const [save, saving] = useAction(async () => {
    const agent = await call("agents.save", {
      name,
      brief,
      engine,
      places,
      allowRoutines,
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(effort.trim() ? { effort: effort.trim() } : {}),
      ...(cliMode.trim() ? { cliMode: cliMode.trim() } : {}),
      ...(isAgyEngine && agyOrchestrator ? { agyOrchestrator } : {}),
      ...(goodAt.trim() ? { goodAt: goodAt.trim() } : {}),
    });
    forgetDraft(NEW_AGENT_DRAFT);
    onCreated(agent);
  }, t("agents.createFailed"));

  const missing = [
    !name.trim() && t("agents.need.name"),
    !brief.trim() && t("agents.need.brief"),
    !engine && t("agents.need.engine"),
    places.length === 0 && t("agents.need.folder"),
  ].filter(Boolean) as string[];

  return (
    <Modal
      title={t("agents.newTitle")}
      icon={Bot}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="faint grow">{missing.length ? t("agents.needs", { list: listText(missing, t.language) }) : t("agents.ready")}</span>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" busy={saving} disabled={missing.length > 0} onClick={() => void save()}>
            {t("agents.create")}
          </Button>
        </>
      }
    >
      {engines.length > 0 && available.length === 0 && (
        <Notice tone="warn">
          <div className="hstack wrap" style={{ gap: 8 }}>
            <span className="grow">{t("agents.noEngines")}</span>
            <Button
              size="sm"
              icon={Settings2}
              onClick={() => {
                onClose();
                go({ view: "settings", section: "engines" });
              }}
            >
              {t("orch.openSettings")}
            </Button>
          </div>
        </Notice>
      )}
      <Field label={t("agents.templates")}>
        <div className="hstack wrap" style={{ gap: 6 }}>
          {TEMPLATES.map((id) => (
            <Button
              key={id}
              size="sm"
              variant="ghost"
              icon={Sparkles}
              onClick={() => setForm((prev) => ({ ...prev, ...templateText(t, id) }))}
            >
              {t(`agents.template.${id}.label`)}
            </Button>
          ))}
        </div>
      </Field>
      <div className="form-grid">
        <Field label={t("common.name")}>
          <Input autoFocus placeholder={t("agents.namePlaceholder")} value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label={t("common.engine")} hint={t("agents.engineHint")}>
          <EngineSelect engines={engines} value={engine} onChange={setEngine} />
        </Field>
      </div>
      {selectedEngineRow && (
        <LaunchOptionsFields
          engines={engines}
          baseEngineId={engine}
          value={{ model, effort, cliMode, agyOrchestrator }}
          onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
          testId="agent-new"
        />
      )}
      <Field label={t("agents.brief")} hint={t("agents.briefHint")}>
        <TextArea value={brief} placeholder={t("agents.briefPlaceholder")} style={{ minHeight: 150 }} onChange={(event) => setBrief(event.target.value)} />
      </Field>
      <SecretNote />
      <Field label={t("agents.folders")} hint={t("agents.foldersHint")}>
        {places.length > 0 && <FolderList places={places} onRemove={(place) => setPlaces((prev) => prev.filter((item) => item !== place))} />}
        <div>
          <Button icon={FolderPlus} onClick={() => void pick()}>
            {t("agents.addFolder")}
          </Button>
        </div>
      </Field>
      <Toggle checked={allowRoutines} onChange={setAllowRoutines} label={t("agents.allowRoutines")} />
    </Modal>
  );
}

// ------------------------------------------------------------------ detail

/** How many of an agent's runs its Runs tab lists; the rest are in Runs. */
const AGENT_RUNS = 100;

function AgentDetail({ agent, tab, chatId }: { agent: Agent; tab: AgentTab; chatId?: string }) {
  const t = useT();
  const { go } = useNav();
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const agents = useAgents().data ?? [];
  const skills = useSkills().data ?? [];
  const sessions = useLive().data ?? [];
  const engine = engines.find((item) => item.id === agent.engine);
  const chats = useChats(agent.id).data ?? [];
  const liveCode = sessions.filter((session) => session.agentId === agent.id && !session.chatId && session.workspaceId);
  const runs = useQuery(`runs:agent:${agent.id}`, ["runs"], () => call("runs.list", { agentId: agent.id, limit: AGENT_RUNS }));
  const memory = useQuery(`memory:${agent.id}`, ["agents"], () => call("agents.readMemory", agent.id), { what: "load.memory" });
  const proposals = useProposals(agent.id).data ?? [];
  const [openingCode, setOpeningCode] = useState(false);
  const setTab = (next: AgentTab) => go({ view: "agents", agentId: agent.id, tab: next, chatId: next === "chats" ? (chatId ?? lastChat(agent.id)) : undefined });
  const showChatsTab = chats.length > 0 || tab === "chats";

  const budget = useMemo(() => {
    const est = (text: string) => Math.ceil(text.trim().length / 4);
    const briefTokens = est(agent.brief);
    const cleanMem = (memory.data ?? "").replace(/^\s*<!--[\s\S]*?-->\s*/, "").trim();
    const memoryTokens = est(cleanMem);
    const attached = skills.filter((item) => agent.skills.includes(item.id));
    const skillsTokens = attached.reduce((sum, item) => sum + est(item.body), 0);
    const total = briefTokens + memoryTokens + skillsTokens;
    return { total, briefTokens, memoryTokens, skillsTokens, skillCount: attached.length, heavy: total > 8000 };
  }, [agent.brief, agent.skills, memory.data, skills]);

  const [duplicateAgent, duplicating] = useAction(async () => {
    const created = await call("agents.save", {
      name: t("common.copyName", { name: agent.name }),
      engine: agent.engine,
      brief: agent.brief,
      places: agent.places,
      skills: agent.skills,
      allowRoutines: agent.allowRoutines,
      goodAt: agent.goodAt,
      tier: agent.tier,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
      ...(agent.cliMode ? { cliMode: agent.cliMode } : {}),
      ...(agent.agyOrchestrator ? { agyOrchestrator: agent.agyOrchestrator } : {}),
    });
    go({ view: "agents", agentId: created.id, tab: "brief" });
  }, t("agents.createFailed"));

  return (
    <div className="main">
      <div className="page-head">
        <Avatar name={agent.name} size="lg" />
        <div className="vstack grow" style={{ gap: 1 }}>
          <h1 className="truncate">{agent.name}</h1>
          <div className="sub truncate">
            {engine?.label ?? agent.engine}
            {agent.agyOrchestrator?.enabled ? ` · ${formatAgyOrchestratorSummary(agent.agyOrchestrator)}` : ""}
            {engine && !engine.available && <span style={{ color: "var(--red)" }}> {t("common.notOnPath")}</span>} · {t.count("agents.folderCount", agent.places.length)} ·{" "}
            {t.count("agents.skillCount", agent.skills.length)}
            {agent.allowRoutines ? "" : ` · ${t("agents.routinesOff")}`}
          </div>
        </div>
        <Chip
          icon={Gauge}
          tone={budget.heavy ? "warn" : undefined}
          title={t("agents.budgetTip", {
            total: budget.total.toLocaleString(t.language),
            brief: budget.briefTokens.toLocaleString(t.language),
            memory: budget.memoryTokens.toLocaleString(t.language),
            skills: budget.skillsTokens.toLocaleString(t.language),
            count: budget.skillCount,
          })}
        >
          {t("agents.budgetChip", { total: budget.total.toLocaleString(t.language) })}
        </Chip>
        <Button size="sm" variant="ghost" icon={Copy} busy={duplicating} tip={t("common.duplicate")} onClick={() => void duplicateAgent()} />
        {liveCode.length > 0 && (
          <Button
            icon={SquareTerminal}
            onClick={() => go({ view: "code", workspaceId: liveCode[0].workspaceId!, ptyId: liveCode[0].ptyId })}
          >
            {t("agents.jumpToCode")}
          </Button>
        )}
        <Button icon={SquareTerminal} variant="primary" onClick={() => setOpeningCode(true)}>
          {t("agents.openInCode")}
        </Button>
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "brief", label: t("agents.brief"), icon: BookOpen },
          {
            value: "memory",
            label: t("agents.tab.memory"),
            icon: Brain,
            badge: proposals.length ? (
              <Chip tone={proposals.some((item) => item.flags.length) ? "warn" : "accent"} title={t.count("agents.proposedCount", proposals.length)}>
                {proposals.length}
              </Chip>
            ) : undefined,
          },
          { value: "skills", label: t("skills.title"), icon: Sparkles, badge: agent.skills.length ? <Chip>{agent.skills.length}</Chip> : undefined },
          { value: "folders", label: t("agents.folders"), icon: FolderOpen },
          { value: "runs", label: t("runs.title"), icon: History, badge: liveCode.length > 0 ? <span className="dot running" /> : undefined },
          { value: "settings", label: t("settings.title"), icon: Settings2 },
          ...(showChatsTab
            ? [{ value: "chats" as AgentTab, label: t("agents.chats"), icon: MessagesSquare, badge: chats.some((chat) => chat.live) ? <span className="dot running" /> : undefined }]
            : []),
        ]}
      />
      {tab === "chats" && <ChatsTab agent={agent} chats={chats} chatId={chatId} onOpenCode={() => setOpeningCode(true)} />}
      {tab === "brief" && <BriefTab agent={agent} />}
      {tab === "memory" && <MemoryTab agent={agent} />}
      {tab === "skills" && <SkillsTab agent={agent} />}
      {tab === "folders" && <FoldersTab agent={agent} />}
      {tab === "runs" && (
        <div className="page-body">
          <div className="vstack page-narrow" style={{ gap: 10 }}>
            {liveCode.length > 0 && (
              <div className="vstack" style={{ gap: 6 }} data-testid="agent-live-code">
                <div className="list-label">{t("agents.liveInCode")}</div>
                {liveCode.map((session) => {
                  const wsName = workspaces.find((w) => w.id === session.workspaceId)?.name ?? session.cwd;
                  return (
                    <button
                      key={session.ptyId}
                      type="button"
                      className="card row"
                      onClick={() => go({ view: "code", workspaceId: session.workspaceId!, ptyId: session.ptyId })}
                    >
                      <StatusDot status="running" title={t("pane.running")} />
                      <span className="vstack grow" style={{ gap: 1, textAlign: "left" }}>
                        <strong className="truncate">{wsName}</strong>
                        <span className="row-sub truncate">{session.program || session.title}</span>
                      </span>
                      <Chip tone="accent">{t("agents.jumpToCode")}</Chip>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="vstack" style={{ gap: 6 }}>
              {runs.data?.length === 0 && liveCode.length === 0 && <Notice>{t("runs.none")}</Notice>}
              {runs.data?.map((run) => {
                const liveMatch = liveCode.find((s) => s.runId === run.id);
                return (
                  <RunRow
                    key={run.id}
                    run={run}
                    onClick={() =>
                      liveMatch
                        ? go({ view: "code", workspaceId: liveMatch.workspaceId!, ptyId: liveMatch.ptyId })
                        : go({ view: "runs", runId: run.id, filter: "all" })
                    }
                  />
                );
              })}
              {(runs.data?.length ?? 0) >= AGENT_RUNS && <div className="list-cut faint">{t("runs.cutElsewhere", { count: AGENT_RUNS })}</div>}
            </div>
          </div>
        </div>
      )}
      {tab === "settings" && <SettingsTab agent={agent} />}
      {openingCode && (
        <AgentLaunchDialog
          request={{ agent }}
          workspaces={workspaces}
          agents={agents}
          engines={engines}
          live={sessions}
          onClose={() => setOpeningCode(false)}
          onLaunched={(outcome) => {
            setOpeningCode(false);
            go({ view: "code", workspaceId: outcome.workspaceId, ptyId: outcome.ptyId });
          }}
        />
      )}
    </div>
  );
}

function ChatsTab({ agent, chats, chatId, onOpenCode }: { agent: Agent; chats: ChatView[]; chatId?: string; onOpenCode: () => void }) {
  const t = useT();
  const { go } = useNav();
  const confirm = useConfirm();
  const chat = chats.find((item) => item.id === chatId) ?? null;
  // The chats are a menu on the conversation's title, not a column of their own: with the agents
  // beside it, a third column left the conversation too little room.
  const [browsing, setBrowsing] = useState(false);
  useEffect(() => setBrowsing(false), [agent.id]);
  const { list, labels, bar, waiting: chatWants } = useChatList(AGENT_CHAT_LIST, chats, (gone) => {
    if (gone.some((item) => item.id === chatId)) go({ view: "agents", agentId: agent.id, tab: "chats" });
  });
  const { selection } = list;
  const deleted = useDeleted();
  const [remove] = useAction(async (target: ChatView) => {
    // Deleting is undone from the toast. Only a live session asks first: stopping it can't be undone.
    if (target.live) {
      const ok = await confirm({
        title: t("common.deleteNamed", { name: target.title }),
        body: t("agents.deleteLiveChatBody"),
        confirm: t("common.stopAndDelete"),
        danger: true,
      });
      if (!ok) return;
    }
    const result = await call("chats.delete", target.id);
    if (target.id === chatId) go({ view: "agents", agentId: agent.id, tab: "chats" });
    deleted(t("common.deletedNamed", { name: target.title }), result);
  }, t("agents.deleteChatFailed"));

  const openChat = (id?: string) => {
    setBrowsing(false);
    go({ view: "agents", agentId: agent.id, tab: "chats", chatId: id });
  };
  const browser = (
    <>
      {bar}
      <div className="list-scroll" onKeyDown={selection.onKeyDown}>
        {!selection.selecting && (
          <button type="button" className="row" aria-current={!chat || undefined} onClick={() => openChat()}>
            <MessageSquarePlus size={15} className="accent-text" />
            <span className="row-title">{t("agents.newChat")}</span>
          </button>
        )}
        {chats.length > 0 && <div className="list-label">{t("agents.recent")}</div>}
        {chats.length > 0 && list.shown.length === 0 && <NoMatch hasQuery={list.hasQuery} filters={activeFilterLabels(list, labels)} onClear={list.clear} />}
        {list.shown.map((item) => {
          const picked = selection.isPicked(item.id);
          const open = () => (selection.selecting ? selection.toggle(item.id) : openChat(item.id));
          return (
            <div
              key={item.id}
              className={`row${chatWants(item.id) ? " needs-you" : ""}`}
              aria-current={(!selection.selecting && item.id === chat?.id) || undefined}
              aria-pressed={selection.selecting ? picked : undefined}
              role="button"
              tabIndex={0}
              onClick={open}
              onKeyDown={(event) => {
                if (event.key === "Enter" || (selection.selecting && event.key === " ")) {
                  event.preventDefault();
                  open();
                }
              }}
            >
              {selection.selecting ? <PickMark picked={picked} /> : <span className={`dot ${item.live ? "running" : item.lastRun?.status ?? ""}`} />}
              <span className="vstack grow" style={{ gap: 0 }}>
                <span className="row-title truncate">{item.title}</span>
                <span className="row-sub">
                  <TimeAgo iso={item.updatedAt} />
                </span>
              </span>
              {!selection.selecting && (
                <span className="row-actions">
                  <Button size="sm" variant="ghost" icon={Trash2} title={t("agents.deleteChat")} onClick={(event) => { event.stopPropagation(); void remove(item); }} />
                </span>
              )}
            </div>
          );
        })}
      </div>
    </>
  );

  const recent = [...chats].sort((a, b) => Number(chatWants(b.id)) - Number(chatWants(a.id)) || Number(b.live) - Number(a.live) || timeOf(b.updatedAt) - timeOf(a.updatedAt));

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div style={{ padding: "8px 14px 0" }}>
        <Notice icon={SquareTerminal}>
          <div className="hstack wrap" style={{ gap: 8 }}>
            <span className="grow">{t("agents.legacyChatsNote")}</span>
            <Button size="sm" icon={SquareTerminal} onClick={onOpenCode}>
              {t("agents.openInCode")}
            </Button>
          </div>
        </Notice>
      </div>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
      {browsing && (
        <Sheet width={360} label={t("agents.chats")} onClose={() => setBrowsing(false)}>
          <div className="page-head">
            <h1 className="grow truncate">{t("agents.chats")} · {agent.name}</h1>
            <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={() => setBrowsing(false)} />
          </div>
          {browser}
        </Sheet>
      )}
      <SessionPane
        key={chat?.id ?? "new"}
        chat={chat}
        create={() => call("chats.create", { agentId: agent.id })}
        newKey={agent.id}
        onCreated={(created) => go({ view: "agents", agentId: agent.id, tab: "chats", chatId: created.id })}
        placeholder={t("agents.placeholder", { name: agent.name })}
        slim
        head={chats.length ? (
          <Button size="sm" className="chat-picker" aria-haspopup="dialog" icon={MessagesSquare} tip={t("agents.chats")} onClick={() => setBrowsing(true)}>
            <span className="truncate">{chat?.title ?? t("agents.newChat")}</span>
            <ChevronDown size={12} />
          </Button>
        ) : <span className="row-title truncate">{t("agents.newChat")}</span>}
        below={
          !chat && (
            <WelcomeList
              title={t("welcome.recent")}
              items={recent}
              more={{ label: t("list.showAll"), onClick: () => setBrowsing(true) }}
              row={(item) => (
                <WelcomeRow
                  key={item.id}
                  icon={<span className={`dot ${item.live ? "running" : item.lastRun?.status ?? ""}`} />}
                  title={item.title}
                  meta={chatWants(item.id) ? t("status.question") : item.live ? t("session.live") : undefined}
                  end={<ShortAgo iso={item.updatedAt} />}
                  wants={chatWants(item.id)}
                  onClick={() => openChat(item.id)}
                />
              )}
            />
          )
        }
        empty={{
          icon: Bot,
          title: t("agents.chatEmpty.title", { name: agent.name }),
          body: t("agents.chatEmpty.body"),
        }}
      />
      </div>
    </div>
  );
}

function EditorShell({ children, dirty, saving, note }: { children: ReactNode; dirty: boolean; saving: boolean; note?: ReactNode }) {
  return (
    <div className="page-body">
      <div className="vstack page-narrow" style={{ gap: 12 }}>
        {children}
        <SaveState dirty={dirty} saving={saving} note={note} />
      </div>
    </div>
  );
}

function BriefTab({ agent }: { agent: Agent }) {
  const t = useT();
  const key = `agent:${agent.id}:brief`;
  const [brief, setBrief, discard] = useDraftState(key, agent.brief);
  const [left, settle] = useLeftDraft(key);
  const savedAway = useSavedAway(key);
  const [save, saving] = useAction(async () => {
    await call("agents.save", { ...agent, brief });
    savedAway();
  }, t("agents.briefFailed"));
  // Compared as the core keeps it (trailing space trimmed), or a trailing space would never count as saved.
  const dirty = brief.trimEnd() !== agent.brief;
  // A brief left from an earlier visit waits for Save: it may be older than the brief as it is now.
  const restored = left && dirty;
  useAutosave(brief, dirty, !restored && !saving && Boolean(brief.trim()), () => void save());
  return (
    <EditorShell dirty={dirty} saving={saving} note={`${t("common.saved")} · ${t("agents.briefSavedBody")}`}>
      {restored && (
        <RestoredNote text={t("agents.restoredNote")} saving={saving} canSave={Boolean(brief.trim()) && !saving} onSave={() => {
          settle();
          void save();
        }} onDiscard={() => {
          settle();
          discard();
        }} />
      )}
      <Notice icon={BookOpen}>{t("agents.briefNote")}</Notice>
      <LibraryConflicts kind="agent" id={agent.id} />
      <TextArea value={brief} aria-label={t("agents.brief")} placeholder={t("agents.briefPlaceholder")} style={{ minHeight: 320 }} onChange={(event) => {
        settle();
        setBrief(event.target.value);
      }} />
      <SecretNote />
    </EditorShell>
  );
}

/** Lines the agent proposed for its memory (`vibeforge remember`), waiting for the person. */
function useProposals(agentId: string) {
  return useQuery(`memory-proposals:${agentId}`, ["agents"], () => call("agents.proposals", agentId));
}

/**
 * The lines an agent proposed for its memory, each with Keep and Drop. Nothing here reaches the
 * agent until it is kept; a line with a command, link or instruction in it says so.
 */
export function ProposedMemory({
  agentName,
  proposals,
  busy,
  onKeep,
  onDrop,
}: {
  agentName: string;
  proposals: readonly MemoryProposal[];
  busy?: boolean;
  onKeep: (ids: string[]) => void;
  onDrop: (ids: string[]) => void;
}) {
  const t = useT();
  const nav = useOptionalNav();
  if (!proposals.length) return null;
  const all = proposals.map((item) => item.id);
  return (
    <section className="card vstack proposed-memory" style={{ gap: 10, padding: 12 }} aria-label={t("agents.proposedBy", { name: agentName })}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <Brain size={14} className="accent-text" />
        <strong className="grow">{t("agents.proposedBy", { name: agentName })}</strong>
        {proposals.length > 1 && (
          <>
            <Button size="sm" icon={CheckCheck} disabled={busy} onClick={() => onKeep(all)}>
              {t("agents.keepAll")}
            </Button>
            <Button size="sm" variant="ghost" icon={X} disabled={busy} onClick={() => onDrop(all)}>
              {t("agents.dropAll")}
            </Button>
          </>
        )}
      </div>
      <span className="faint">{t("agents.proposedNote", { name: agentName })}</span>
      <div className="vstack" style={{ gap: 8 }}>
        {proposals.map((item) => (
          <div key={item.id} className={`hstack proposed-line${item.flags.length ? " flagged" : ""}`} style={{ gap: 8, alignItems: "flex-start" }}>
            <div className="vstack grow" style={{ gap: 4, minWidth: 0 }}>
              <span className="mono selectable" style={{ overflowWrap: "anywhere" }}>
                {item.note}
              </span>
              <span className="hstack wrap faint" style={{ gap: 6 }}>
                <span>{dayKey(item.at)}</span>
                {item.runId && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => nav?.go({ view: "runs", runId: item.runId!, filter: "all" })}
                  >
                    {t("tasks.openRun")}
                  </button>
                )}
                {item.flags.length > 0 && (
                  <>
                    {item.flags.map((flag) => (
                      <Chip key={flag} tone="warn" icon={AlertTriangle}>
                        {t(`agents.memoryFlag.${flag}`)}
                      </Chip>
                    ))}
                    <span>{t("agents.proposedFlagged")}</span>
                  </>
                )}
              </span>
            </div>
            <Button size="sm" icon={Check} disabled={busy} onClick={() => onKeep([item.id])}>
              {t("agents.keep")}
            </Button>
            <Button size="sm" variant="ghost" icon={X} disabled={busy} onClick={() => onDrop([item.id])}>
              {t("agents.drop")}
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}

function MemoryTab({ agent }: { agent: Agent }) {
  const t = useT();
  const { push } = useToast();
  const memory = useQuery(`memory:${agent.id}`, ["agents"], () => call("agents.readMemory", agent.id), { what: "load.memory" });
  const proposals = useProposals(agent.id);
  const key = memory.data === undefined ? null : `agent:${agent.id}:memory`;
  const [text, setText, discard] = useDraftState<string | null>(key, memory.data ?? null);
  const [left, settle] = useLeftDraft(key);
  const savedAway = useSavedAway(key);
  const [save, saving] = useAction(async () => {
    await call("agents.writeMemory", agent.id, text ?? "");
    savedAway();
    await memory.reload();
  }, t("agents.memoryFailed"));
  const dirty = text !== null && text !== memory.data;
  // Memory left from an earlier visit waits for Save: lines kept or written since would be lost under it.
  const restored = left && dirty;
  // Lines added on disk under unsaved edits (a kept proposal, a note from Viby) join the edits, so saving them doesn't drop those lines.
  const seenMemory = useRef(memory.data);
  useEffect(() => {
    const before = seenMemory.current;
    seenMemory.current = memory.data;
    if (before === undefined || memory.data === undefined || before === memory.data) return;
    setText((prev) => (prev === null || prev === before ? prev : withAppendedLines(before, memory.data ?? "", prev)));
  }, [memory.data, setText]);
  useAutosave(text, dirty, !restored && !saving, () => void save());
  const deleted = useDeleted();
  const [keep, keeping] = useAction(async (ids: string[]) => {
    const { lines } = await call("agents.keepProposals", agent.id, ids);
    // Unsaved edits get the kept lines now, so an autosave in between can't write over them.
    setText((prev) => (prev === null || prev === memory.data ? prev : withAppendedLines("", lines.join("\n"), prev)));
    if (lines.length) push("success", t.count("agents.kept", lines.length));
  }, t("agents.keepFailed"));
  const [drop, dropping] = useAction(async (ids: string[]) => {
    const gone = await call("agents.dropProposals", agent.id, ids);
    deleted(t.count("agents.dropped", ids.length), gone);
  }, t("agents.dropFailed"));
  // Never an empty editor for a memory that couldn't be read: saving that would write over it.
  if (text === null) return <LoadFailed query={memory} />;
  return (
    <EditorShell dirty={dirty} saving={saving} note={`${t("common.saved")} · ${t("agents.memoryStored")}`}>
      {restored && (
        <RestoredNote text={t("agents.restoredNote")} saving={saving} canSave={!saving} onSave={() => {
          settle();
          void save();
        }} onDiscard={() => {
          settle();
          discard();
        }} />
      )}
      <Notice icon={Brain}>{t("agents.memoryNote")}</Notice>
      <LoadFailed query={proposals} what="load.proposals" />
      <ProposedMemory agentName={agent.name} proposals={proposals.data ?? []} busy={keeping || dropping} onKeep={(ids) => void keep(ids)} onDrop={(ids) => void drop(ids)} />
      <LibraryConflicts kind="agent" id={agent.id} />
      <TextArea code value={text} aria-label={t("agents.tab.memory")} style={{ minHeight: 320 }} onChange={(event) => {
        settle();
        setText(event.target.value);
      }} />
      <SecretNote />
    </EditorShell>
  );
}

function SkillsTab({ agent }: { agent: Agent }) {
  const t = useT();
  const { go } = useNav();
  const skills = useSkills().data ?? [];
  const [toggle] = useAction(async (skillId: string, on: boolean) => {
    const next = on ? [...agent.skills, skillId] : agent.skills.filter((id) => id !== skillId);
    await call("agents.save", { ...agent, skills: next });
  }, t("agents.skillsFailed"));
  return (
    <div className="page-body">
      <div className="vstack page-narrow" style={{ gap: 8 }}>
        <Notice icon={Sparkles}>{t("agents.skillsNote")}</Notice>
        {skills.length === 0 && (
          <Empty icon={Sparkles} title={t("agents.noSkills.title")} actions={<Button icon={Plus} onClick={() => go({ view: "skills" })}>{t("skills.write")}</Button>}>
            {t("agents.noSkills.body")}
          </Empty>
        )}
        {skills.map((skill) => (
          <div key={skill.id} className="card hstack">
            <Sparkles size={15} className="accent-text" />
            <span className="vstack grow" style={{ gap: 1 }}>
              <strong>{skill.name}</strong>
              <span className="faint truncate">{skill.description || t("common.noDescription")}</span>
            </span>
            <Toggle checked={agent.skills.includes(skill.id)} aria-label={skill.name} onChange={(on) => void toggle(skill.id, on)} />
          </div>
        ))}
      </div>
    </div>
  );
}

function FoldersTab({ agent }: { agent: Agent }) {
  const t = useT();
  const [add] = useAction(async () => {
    const folder = await call("app.pickFolder", t("agents.allowIn", { name: agent.name }));
    if (folder) await call("agents.save", { ...agent, places: [...agent.places, folder] });
  }, t("agents.addFolderFailed"));
  const [remove] = useAction(async (place: string) => {
    await call("agents.save", { ...agent, places: agent.places.filter((item) => item !== place) });
  }, t("agents.removeFolderFailed"));
  return (
    <div className="page-body">
      <div className="vstack page-narrow" style={{ gap: 12 }}>
        <Notice icon={FolderOpen}>{t("agents.foldersNote")}</Notice>
        {agent.places.length === 0 && <Notice tone="warn">{t("library.noFolderHere")}</Notice>}
        <FolderList places={agent.places} onRemove={agent.places.length > 1 ? (place) => void remove(place) : undefined} />
        <WaitingFolders agent={agent} />
        <div>
          <Button icon={FolderPlus} onClick={() => void add()}>
            {t("agents.addFolder")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** An agent's Settings tab as its form shows it. */
type AgentSettings = {
  name: string;
  engine: string;
  allow: boolean;
  goodAt: string;
  tier: AgentTier;
  model: string;
  effort: string;
  cliMode: string;
  agyOrchestrator: AgyOrchestratorConfig | null;
};

function settingsOf(agent: Agent): AgentSettings {
  return {
    name: agent.name,
    engine: agent.engine,
    allow: agent.allowRoutines,
    goodAt: agent.goodAt,
    tier: agent.tier,
    model: agent.model ?? "",
    effort: agent.effort ?? "",
    cliMode: agent.cliMode ?? "",
    agyOrchestrator: agent.agyOrchestrator ?? null,
  };
}

/** Compared as the core keeps them, so a stray space doesn't keep an autosave going. */
const SETTINGS_RULES: EditRules<AgentSettings> = {
  name: (value, saved) => value.trim() !== saved,
  goodAt: (value, saved) => oneLine(value ?? "") !== saved,
  tier: (value, saved) => (value ?? "") !== saved,
  model: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  effort: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  cliMode: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  agyOrchestrator: (value, saved) => !sameAgyOrchestrator(value ?? undefined, saved ?? undefined),
};

/** The agent as `agents.save` takes it: as it is now, with only what was changed in Settings over it. */
export function agentWithSettings(agent: Agent, changed: Partial<AgentSettings>): Omit<Agent, "agyOrchestrator"> & { agyOrchestrator?: AgyOrchestratorConfig | null } {
  const { agyOrchestrator: existingOrch, ...rest } = agent;
  return {
    ...rest,
    ...(changed.name !== undefined ? { name: changed.name.trim() } : {}),
    ...(changed.engine !== undefined ? { engine: changed.engine } : {}),
    ...(changed.allow !== undefined ? { allowRoutines: changed.allow } : {}),
    ...(changed.goodAt !== undefined ? { goodAt: changed.goodAt ?? "" } : {}),
    ...(changed.tier !== undefined ? { tier: changed.tier ?? "" } : {}),
    ...(changed.model !== undefined ? { model: changed.model.trim() } : {}),
    ...(changed.effort !== undefined ? { effort: changed.effort.trim() } : {}),
    ...(changed.cliMode !== undefined ? { cliMode: changed.cliMode.trim() } : {}),
    ...(changed.agyOrchestrator !== undefined ? { agyOrchestrator: changed.agyOrchestrator } : existingOrch ? { agyOrchestrator: existingOrch } : {}),
  };
}

function SettingsTab({ agent }: { agent: Agent }) {
  const t = useT();
  const { go } = useNav();
  const { push } = useToast();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const running = (useLive().data ?? []).some((session) => session.agentId === agent.id && session.runId);
  const engines = useEngines().data ?? [];
  // Only what is changed is held, over the agent as it is now: a rename or a new engine from Viby
  // or another computer shows here, and the next save doesn't undo it (see useDraftEdits).
  const form = useDraftEdits(`agent:${agent.id}:settings`, settingsOf(agent), SETTINGS_RULES);
  const { name, engine, allow, goodAt, tier, agyOrchestrator } = form.fields;
  const model = form.fields.model ?? "";
  const effort = form.fields.effort ?? "";
  const cliMode = form.fields.cliMode ?? "";
  const setName = (next: string) => form.set({ name: next });
  const setEngine = (next: string) => form.set({ engine: next, model: "", effort: "", cliMode: "", agyOrchestrator: null });
  const setAllow = (next: boolean) => form.set({ allow: next });
  const setGoodAt = (next: string) => form.set({ goodAt: next });
  const setTier = (next: AgentTier) => form.set({ tier: next });
  const dirty = form.dirty;
  const engineRow = useMemo(() => engines.find((item) => item.id === engine), [engines, engine]);

  const [save, saving] = useAction(async () => {
    const changed = form.changed;
    await call("agents.save", agentWithSettings(agent, changed));
    form.saved();
    // A new engine is worth a word; the rest just saves.
    if (changed.engine !== undefined && changed.engine !== agent.engine) push("success", t("agents.updated"), t("agents.engineFromNext", { engine: engineRow?.label ?? changed.engine }));
  }, t("common.saveFailed"));
  const cancelAutosave = useAutosave(form.fields, dirty, !form.restored && !saving && Boolean(name.trim()), () => void save());
  const [remove, removing] = useAction(async () => {
    // Deleting is undone from the toast. Only a running session asks first: stopping it can't be undone.
    if (running) {
      const ok = await confirm({ title: t("common.deleteNamed", { name: agent.name }), body: t("agents.deleteRunningBody"), confirm: t("common.stopAndDelete"), danger: true });
      if (!ok) return;
    }
    cancelAutosave();
    const result = await call("agents.delete", agent.id);
    go({ view: "agents" });
    forget(AGENT_SCOPE, agent.id);
    deleted(t("common.deletedNamed", { name: agent.name }), result);
  }, t("agents.deleteFailed"));

  return (
    <div className="page-body">
      <div className="vstack page-narrow" style={{ gap: 16 }}>
        {form.restored && (
          <RestoredNote text={t("agents.restoredNote")} saving={saving} canSave={Boolean(name.trim()) && !saving} onSave={() => {
            form.keep();
            void save();
          }} onDiscard={form.discard} />
        )}
        <SyncSwitch kind="agent" id={agent.id} />
        <LibraryConflicts kind="agent" id={agent.id} />
        <div className="form-grid">
          <Field label={t("common.name")}>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t("common.engine")} hint={t("agents.engineChangeHint")}>
            <EngineSelect engines={engines} value={engine} onChange={setEngine} allowMissing={agent.engine} />
          </Field>
        </div>
        {engine !== agent.engine && (
          <Notice tone="accent">{t("agents.switching", { engine: engineRow?.label ?? engine })}</Notice>
        )}
        {engine === agent.engine && <EngineStandIn agentId={agent.id} />}
        {engineRow && (
          <LaunchOptionsFields
            engines={engines}
            baseEngineId={engine}
            value={{ model, effort, cliMode, agyOrchestrator }}
            onChange={(patch) => form.set(patch)}
            testId="agent-settings"
          />
        )}
        <Toggle checked={allow} onChange={setAllow} label={t("agents.allowRoutines")} />
        <div className="form-grid">
          <Field label={t("agents.goodAt")} hint={t("agents.goodAtHint")}>
            <Input value={goodAt ?? ""} maxLength={160} placeholder={t("agents.goodAtPlaceholder")} onChange={(event) => setGoodAt(event.target.value)} />
          </Field>
          <Field label={t("agents.tier")}>
            <Segmented<AgentTier>
              value={tier ?? ""}
              onChange={setTier}
              options={[
                { value: "", label: t("agents.tierNone") },
                { value: "fast", label: t("agents.tierFast") },
                { value: "everyday", label: t("agents.tierEveryday") },
                { value: "strong", label: t("agents.tierStrong") },
              ]}
            />
          </Field>
        </div>
        <SaveState dirty={dirty} saving={saving} />
        <div className="section-title" style={{ marginTop: 28 }}>
          {t("common.dangerZone")}
        </div>
        <div className="card hstack">
          <span className="grow muted">{t("agents.deleteNote")}</span>
          <Button variant="danger" icon={Trash2} busy={removing} onClick={() => void remove()}>
            {t("agents.delete")}
          </Button>
        </div>
      </div>
    </div>
  );
}
