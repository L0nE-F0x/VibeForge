import { Check, CircleSlash, Maximize2, Minimize2, X } from "lucide-react";
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { Swarm, SwarmAgent, SwarmEntry, SwarmVerb } from "../../shared/swarm.js";
import { useNow, useSwarms } from "../api.js";
import { useT, type Key } from "../i18n/index.js";
import { maskSecrets, usePrivacy } from "../privacy.js";
import { critter } from "../swarm-critter.js";
import { currentBatch, elapsed, retractAt, swarmPlan, type Box, type SwarmPlan } from "../swarm-layout.js";
import { PixelArt } from "./Pixel.js";
import { tipProps } from "./Tooltip.js";

// ZERG MODE. When the CLI in a terminal starts sub-agents, the terminal pulls into the top left
// corner of its pane and a panel deploys out of it for each one: who it is, what it was asked, and
// what it is thinking and doing right now. When the last has finished, they pull back.

/** How long panels take to deploy, move and pull back (swarm.css says the same). */
const MOVE_MS = 460;

// ------------------------------------------------------------------ shown or put away, per terminal

/** The person's own choice for a batch (its first sub-agent's id): shown, or put away. */
const choices = new Map<string, boolean>();
/** Terminals whose pane is too small for any panel. */
const tight = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const useChoices = () => useSyncExternalStore(subscribe, () => version);

function choose(batch: readonly SwarmAgent[], shown: boolean): void {
  if (!batch.length) return;
  if (choices.size > 200) choices.clear();
  choices.set(batch[0].id, shown);
  changed();
}

function setTight(ptyId: string, is: boolean): void {
  if (tight.has(ptyId) === is) return;
  if (is) tight.add(ptyId);
  else tight.delete(ptyId);
  changed();
}

const NONE: SwarmAgent[] = [];

/** A click on one of these leaves the keyboard in the terminal. */
const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

/** The swarm of one terminal, and whether its panels should be out now. `held`: someone is reading them. */
function useBatch(ptyId: string, held = false): { batch: SwarmAgent[]; out: boolean } {
  const swarms = useSwarms().data as Swarm[] | undefined;
  const agents = swarms?.find((swarm) => swarm.ptyId === ptyId)?.agents ?? NONE;
  const batch = useMemo(() => currentBatch(agents), [agents]);
  useChoices();
  const until = retractAt(batch);
  // The clock only has to tick while there is something to pull back.
  const now = useNow(batch.length && until !== null ? 1000 : 60_000);
  const chosen = batch.length ? choices.get(batch[0].id) : undefined;
  const out = batch.length > 0 && (chosen ?? (until === null || held || now < until));
  return { batch, out };
}

// ------------------------------------------------------------------ the pane's header

/** In a pane's header while its CLI has sub-agents: how many are at work. Click to show or put away their panels. */
export function SwarmChip({ ptyId }: { ptyId: string }) {
  const t = useT();
  const { batch, out } = useBatch(ptyId);
  if (!batch.length) return null;
  const working = batch.filter((agent) => agent.state === "working").length;
  const small = tight.has(ptyId);
  const tip = small ? t("swarm.tight") : out ? t("swarm.putAway") : t("swarm.show");
  return (
    <button
      type="button"
      className={`swarm-chip${working ? " working" : ""}${out && !small ? " out" : ""}`}
      aria-pressed={out}
      onMouseDown={keepFocus}
      onClick={() => choose(batch, !out)}
      onDoubleClick={(event) => event.stopPropagation()}
      {...tipProps(tip)}
    >
      <Critter seed={batch[0].id} working={working > 0} px={1} />
      <span>{t.count("swarm.count", batch.length)}</span>
      {working > 0 && working < batch.length && <span className="swarm-chip-sub">{t("swarm.atWork", { n: working })}</span>}
    </button>
  );
}

// ------------------------------------------------------------------ the stage

/**
 * Holds a terminal, and deploys its sub-agents' panels around it. The terminal stays the same
 * element whether there is a swarm or not, so it is only ever resized, never started over.
 */
export function SwarmStage({ ptyId, children }: { ptyId: string; children: ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  // `still`: the pane itself is changing size (a divider, the window), so everything follows at once.
  const [size, setSize] = useState({ w: 0, h: 0, still: false });
  const [hover, setHover] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const { batch, out } = useBatch(ptyId, hover || openId !== null);

  useLayoutEffect(() => {
    const node = stage.current;
    if (!node) return;
    let settle = 0;
    const measure = () => {
      const [w, h] = [node.offsetWidth, node.offsetHeight];
      // Hidden with its workspace: it keeps the size it had.
      if (w < 20 || h < 20) return;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h, still: true }));
      window.clearTimeout(settle);
      settle = window.setTimeout(() => setSize((prev) => (prev.still ? { ...prev, still: false } : prev)), 120);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      window.clearTimeout(settle);
      observer.disconnect();
    };
  }, []);

  const plan = useMemo(() => (out && size.w ? swarmPlan(batch, size.w, size.h) : null), [out, batch, size.w, size.h]);
  const cramped = out && size.w > 0 && !plan;
  useEffect(() => {
    setTight(ptyId, cramped);
    return () => setTight(ptyId, false);
  }, [ptyId, cramped]);

  // Pulling back: the last panels stay a moment, on their way into the terminal.
  const last = useRef<SwarmPlan | null>(null);
  if (plan) last.current = plan;
  const deployed = plan !== null;
  const [, redraw] = useState(0);
  useEffect(() => {
    if (deployed || !last.current) return;
    setOpenId(null);
    setHover(false);
    const timer = window.setTimeout(() => {
      last.current = null;
      redraw((n) => n + 1);
    }, MOVE_MS);
    return () => window.clearTimeout(timer);
  }, [deployed]);

  const shown = plan ?? last.current;
  const leaving = !plan && shown !== null;
  const main = plan?.main ?? { x: 0, y: 0, w: size.w, h: size.h };
  const opened = shown && openId ? [...shown.shown, ...shown.rest].find((agent) => agent.id === openId) : undefined;
  // One picked from the list has no panel of its own to grow from: it grows from the list's.
  const listed = opened && shown?.rest.includes(opened) ? opened : null;
  const whole: Box = { x: 0, y: 0, w: size.w, h: size.h };

  return (
    <div ref={stage} className={`swarm-stage${shown ? " has-swarm" : ""}${deployed ? " is-out" : ""}${size.still ? " is-still" : ""}`}>
      <div className="swarm-main" style={shown ? { width: main.w, height: main.h } : undefined}>
        {children}
      </div>
      {shown && (
        // A panel is only looked at: the terminal keeps the keyboard.
        <div className={`swarm-tiles${leaving ? " is-leaving" : ""}`} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
          {shown.shown.map((agent, index) => (
            <AgentTile key={agent.id} agent={agent} box={openId === agent.id ? whole : shown.tiles[index]} home={shown.main} order={index} open={openId === agent.id} onOpen={setOpenId} />
          ))}
          {shown.rest.length > 0 && <Roster agents={shown.rest} box={shown.tiles[shown.tiles.length - 1]} home={shown.main} order={shown.shown.length} onOpen={setOpenId} />}
          {listed && <AgentTile key={listed.id} agent={listed} box={whole} home={shown.main} order={0} open onOpen={setOpenId} />}
        </div>
      )}
    </div>
  );
}

/** Where a panel sits, and which way the terminal lies from it: it deploys from there. */
function place(box: Box, home: Box, order: number): CSSProperties {
  return {
    left: box.x,
    top: box.y,
    width: box.w,
    height: box.h,
    "--from-x": `${Math.round(home.x + home.w / 2 - (box.x + box.w / 2))}px`,
    "--from-y": `${Math.round(home.y + home.h / 2 - (box.y + box.h / 2))}px`,
    "--order": order,
  } as CSSProperties;
}

// ------------------------------------------------------------------ one sub-agent

const VERBS: Record<SwarmVerb, Key> = { read: "swarm.did.read", edit: "swarm.did.edit", run: "swarm.did.run", search: "swarm.did.search", web: "swarm.did.web", tool: "swarm.did.tool" };
const STATES: Record<SwarmAgent["state"], Key> = { working: "swarm.state.working", done: "swarm.state.done", failed: "swarm.state.failed", stopped: "swarm.state.stopped" };

interface TileProps {
  agent: SwarmAgent;
  box: Box;
  home: Box;
  order: number;
  open: boolean;
  onOpen: (id: string | null) => void;
}

const sameBox = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

function sameAgent(a: SwarmAgent, b: SwarmAgent): boolean {
  return a === b || (a.state === b.state && a.name === b.name && a.endedAt === b.endedAt && a.model === b.model && a.task === b.task && sameEntries(a.entries, b.entries));
}

function sameEntries(a: readonly SwarmEntry[], b: readonly SwarmEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry.id === b[index].id && entry.text === b[index].text && entry.open === b[index].open);
}

/** Every look brings new objects: a panel draws again only when its own sub-agent did something. */
const sameTile = (a: TileProps, b: TileProps) => a.open === b.open && a.order === b.order && sameBox(a.box, b.box) && sameBox(a.home, b.home) && sameAgent(a.agent, b.agent);

const AgentTile = memo(function AgentTile({ agent, box, home, order, open, onOpen }: TileProps) {
  const t = useT();
  const { active: hidden } = usePrivacy();
  const words = (text: string) => (hidden ? maskSecrets(text) : text);
  const tile = useRef<HTMLElement>(null);
  const working = agent.state === "working";
  const feed = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = agent.entries.at(-1);
  // Follows what comes in, unless someone scrolled up to read.
  useLayoutEffect(() => {
    const node = feed.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  }, [agent.entries.length, last?.text, last?.open, box.w, box.h, agent.state]);

  useEffect(() => {
    const node = feed.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Open, it takes the keyboard: Esc closes it, and never reaches the CLI, where it would interrupt the work.
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    tile.current?.focus();
    return () => back?.focus?.();
  }, [open]);

  return (
    <section
      ref={tile}
      tabIndex={open ? -1 : undefined}
      className={`swarm-tile is-${agent.state}${open ? " is-open" : ""}`}
      style={place(box, home, order)}
      aria-label={`${words(agent.name)}: ${t(STATES[agent.state])}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        onOpen(null);
      }}
    >
      <header className="swarm-head" onDoubleClick={() => onOpen(open ? null : agent.id)}>
        <Critter seed={agent.id} working={working} px={2} />
        <span className="swarm-name truncate">{words(agent.name)}</span>
        {agent.role && <span className="swarm-role truncate">{agent.role}</span>}
        <span className="grow" />
        <Clock agent={agent} />
        {!working && (
          <span className="swarm-verdict" {...tipProps(t(STATES[agent.state]))}>
            {agent.state === "done" ? <Check size={12} /> : agent.state === "failed" ? <X size={12} /> : <CircleSlash size={11} />}
          </span>
        )}
        <button type="button" className="swarm-open" onMouseDown={keepFocus} aria-label={t(open ? "swarm.shrink" : "swarm.enlarge")} onClick={() => onOpen(open ? null : agent.id)} {...tipProps(t(open ? "swarm.shrink" : "swarm.enlarge"))}>
          {open ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
        </button>
      </header>
      <div
        ref={feed}
        className="swarm-feed"
        onScroll={(event) => {
          const node = event.currentTarget;
          pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
        }}
      >
        {agent.task && (
          <div className="swarm-task">
            <p>{inline(words(agent.task))}</p>
          </div>
        )}
        {agent.entries.map((entry) => (
          <Step key={entry.id} entry={entry} hidden={hidden} />
        ))}
        {working && !last?.open && (
          <p className="swarm-thinking">
            <span className="swarm-beat" aria-hidden />
            {t("swarm.thinking")}
          </p>
        )}
      </div>
      {agent.model && <footer className="swarm-foot truncate">{agent.model}</footer>}
    </section>
  );
}, sameTile);

const Step = memo(
  function Step({ entry, hidden }: { entry: SwarmEntry; hidden: boolean }) {
    const t = useT();
    const text = hidden ? maskSecrets(entry.text) : entry.text;
    if (entry.kind !== "do") return <p className={`swarm-${entry.kind}`}>{inline(text)}</p>;
    return (
      <p className={`swarm-do${entry.open ? " is-open" : ""}`}>
        <span className="swarm-verb">{t(VERBS[entry.verb ?? "tool"])}</span>
        <span className="swarm-target">{text}</span>
      </p>
    );
  },
  (a, b) => a.entry.text === b.entry.text && a.entry.open === b.entry.open && a.hidden === b.hidden,
);

/** The little Markdown models write in passing: bold, code, headings. The rest stays as written. */
function inline(text: string): ReactNode {
  const plain = text.replace(/^#{1,6}\s+(.+)$/gm, "**$1**").replace(/^```.*\n?/gm, "").replace(/\n{3,}/g, "\n\n");
  return plain.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={index}>{part.slice(2, -2).replaceAll("`", "")}</strong>;
    if (/^`[^`]+`$/.test(part)) return <code key={index}>{part.slice(1, -1)}</code>;
    return <Fragment key={index}>{part}</Fragment>;
  });
}

function Clock({ agent }: { agent: SwarmAgent }) {
  const now = useNow(agent.endedAt ? 60_000 : 1000);
  return <time className="swarm-clock">{elapsed((agent.endedAt ?? now) - agent.startedAt)}</time>;
}

/** Those without a panel of their own: a line each. */
function Roster({ agents, box, home, order, onOpen }: { agents: SwarmAgent[]; box: Box; home: Box; order: number; onOpen: (id: string) => void }) {
  const t = useT();
  const { active: hidden } = usePrivacy();
  const words = (text: string) => (hidden ? maskSecrets(text) : text);
  return (
    <section className="swarm-tile swarm-roster" style={place(box, home, order)} aria-label={t("swarm.more", { n: agents.length })}>
      <header className="swarm-head">
        <span className="swarm-name truncate">{t("swarm.more", { n: agents.length })}</span>
      </header>
      <div className="swarm-feed">
        {agents.map((agent) => {
          const last = agent.entries.at(-1);
          return (
            <button type="button" key={agent.id} className={`swarm-row is-${agent.state}`} onMouseDown={keepFocus} onClick={() => onOpen(agent.id)}>
              <Critter seed={agent.id} working={agent.state === "working"} px={1} />
              <span className="swarm-row-name truncate">{words(agent.name)}</span>
              <span className="swarm-row-now truncate">{agent.state === "working" ? (last ? words(last.text.split("\n")[0]) : t("swarm.thinking")) : t(STATES[agent.state])}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function Critter({ seed, working, px }: { seed: string; working: boolean; px: number }) {
  const [still, stride] = critter(seed);
  return (
    <span className={`critter${working ? " is-working" : ""}`} aria-hidden>
      <PixelArt art={still} px={px} className="critter-a" />
      {working && <PixelArt art={stride} px={px} className="critter-b" />}
    </span>
  );
}
