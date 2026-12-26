import { ArrowLeft, CircleStop, FileDiff, ListChecks, MessageSquareText, MessagesSquare, Play, ScanEye, Send, SquarePlus, TextSelect, Trash2, Undo2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { TalkState } from "../../shared/api.js";
import { waitsForPerson, type MessageView } from "../../shared/inbox.js";
import type { MessageLimit } from "../../shared/message-limit.js";
import { worthSaying } from "../../shared/waits.js";
import { call, useLive } from "../api.js";
import { useT } from "../i18n/index.js";
import { guardStrayKeys } from "../overlays.js";
import { PressGuard } from "../press-guard.js";
import { useShownPath, useShownText } from "../privacy.js";
import { deleteEach, useDeleted, useDeletedMany, useToast } from "../state.js";
import { messageHold, messageRoute, talkText } from "../talk-text.js";
import { DoingChip } from "./DoingChip.js";
import { tipProps } from "./Tooltip.js";
import { Button, Menu, Popover, TimeAgo, type MenuItem } from "./ui.js";

/** Another coding CLI a pane can send to: its terminal, its name, and where it is when that isn't here. */
export interface TalkTarget {
  ptyId: string;
  label: string;
  where: string | null;
}

/**
 * Send to…, in a pane's header: this CLI's last answer, the selected text or its changes, left as
 * a draft in another CLI's prompt; or Review with…, which has the other CLI review this one's
 * changes once its turn ends, or a new CLI started beside it for that. The first step picks which
 * CLI, unless the only other one is in this workspace: one somewhere else is never picked unseen.
 */
export function TalkButton({
  ptyId,
  targets,
  engines,
  selection,
  onDraft,
  onNewReviewer,
}: {
  ptyId: string;
  targets: TalkTarget[];
  /** The CLIs that could be started beside this one to review it. */
  engines: Array<{ id: string; label: string }>;
  /** The terminal's selected text right now. */
  selection: () => string;
  /** A draft landed in `toPty`: bring that pane forward so Enter is one key away. */
  onDraft: (toPty: string) => void;
  /** Start `engineId` in a new pane beside this one; its terminal, or null when it didn't start. */
  onNewReviewer: (engineId: string) => Promise<string | null>;
}) {
  const t = useT();
  const { push, fail } = useToast();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [target, setTarget] = useState<TalkTarget | null>(null);
  const [picking, setPicking] = useState(false);
  const [newHere, setNewHere] = useState(false);
  // Read when the menu opens: a click elsewhere may clear it later.
  const [selected, setSelected] = useState("");
  if (!targets.length && !engines.length) return null;

  const close = () => {
    setAnchor(null);
    setTarget(null);
    setPicking(false);
    setNewHere(false);
  };
  const back = () => {
    setTarget(null);
    setNewHere(false);
    setPicking(true);
  };
  const send = async (to: TalkTarget, what: "reply" | "selection" | "changes") => {
    try {
      const result = await call("talk.sendDraft", ptyId, to.ptyId, what, what === "selection" ? selected : undefined);
      if (!result.sent) {
        push("info", what === "changes" ? t("talk.noChanges") : t("talk.nothing"));
        return;
      }
      push("info", t("talk.draftLeft", { name: to.label }), t("talk.draftLeftBody"));
      onDraft(to.ptyId);
    } catch (error) {
      fail(error, t("talk.failed"));
    }
  };
  const review = async (to: TalkTarget) => {
    try {
      const { changes } = await call("talk.review", ptyId, to.ptyId);
      if (changes) push("info", t("talk.reviewArmed", { name: to.label }), t("talk.reviewArmedBody"));
      else push("info", t("talk.reviewWaits", { name: to.label }), t("talk.reviewWaitsBody"));
    } catch (error) {
      fail(error, t("talk.failed"));
    }
  };
  const reviewWithNew = async (engine: { id: string; label: string }) => {
    try {
      const started = await onNewReviewer(engine.id);
      // A start that failed has said why already.
      if (started) await review({ ptyId: started, label: engine.label, where: null });
    } catch (error) {
      fail(error, t("talk.failed"));
    }
  };

  const only = !picking && targets.length === 1 && targets[0].where === null ? targets[0] : null;
  const chosen = newHere ? null : (target ?? only);
  const canGoBack = targets.length > 1 || engines.length > 0 || chosen?.where != null;
  const items: Array<MenuItem | "sep"> = newHere
    ? [
        { label: t("talk.newReviewer"), icon: ArrowLeft, onSelect: back, keepOpen: true },
        "sep",
        ...engines.map((engine): MenuItem => ({ label: engine.label, icon: ScanEye, hint: t("talk.newReviewerHint"), onSelect: () => void reviewWithNew(engine) })),
      ]
    : chosen
      ? [
          ...(canGoBack ? [{ label: chosen.label, icon: ArrowLeft, hint: chosen.where ?? undefined, onSelect: back, keepOpen: true } as MenuItem, "sep" as const] : []),
          { label: t("talk.lastAnswer"), icon: MessageSquareText, onSelect: () => void send(chosen, "reply") },
          { label: t("talk.selection"), icon: TextSelect, disabled: !selected.trim(), onSelect: () => void send(chosen, "selection") },
          { label: t("talk.changes"), icon: FileDiff, onSelect: () => void send(chosen, "changes") },
          "sep",
          { label: t("talk.review", { name: chosen.label }), icon: ScanEye, hint: t("talk.reviewHint"), onSelect: () => void review(chosen) },
        ]
      : [
          ...targets.map((item): MenuItem => ({ label: item.label, hint: item.where ?? undefined, onSelect: () => setTarget(item), keepOpen: true })),
          ...(engines.length
            ? [...(targets.length ? ["sep" as const] : []), { label: t("talk.newReviewer"), icon: SquarePlus, onSelect: () => setNewHere(true), keepOpen: true } as MenuItem]
            : []),
        ];

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon={Send}
        tip={t("talk.send")}
        pressed={Boolean(anchor)}
        onClick={(event) => {
          setSelected(selection());
          setTarget(null);
          setPicking(false);
          setNewHere(false);
          setAnchor(anchor ? null : event.currentTarget);
        }}
      />
      {anchor && (
        <Popover anchor={anchor} onClose={close} align="end">
          {!chosen && !newHere && <div className="menu-head faint">{t("talk.sendTo")}</div>}
          <Menu items={items} onClose={close} />
        </Popover>
      )}
    </>
  );
}

interface TalkChipProps {
  ptyId: string;
  /** Null while the CLI there isn't talking with any other. */
  talk: TalkState | null;
  /** The last waiting message has gone, and with it the button that had the keys: something else takes them. */
  focusBack: () => void;
}

/** What a CLI waits for. While it talks with others: with whom, how many messages, a review's step, those that wait, and Stop; and tasks it handed out that wait for Start. */
export function TalkChip({ ptyId, talk, focusBack }: TalkChipProps) {
  return (
    <>
      {talk && talk.toStart.length > 0 && <StartChip ptyId={ptyId} tasks={talk.toStart} />}
      <TalkStatus ptyId={ptyId} talk={talk} focusBack={focusBack} />
    </>
  );
}

/** For a CLI outside Code (a chat, a task, a run): what it waits for, and its messages only while some wait. A mark on it leads there, so you can send or withdraw them on the spot. */
export function WaitingChip({ ptyId, focusBack }: Omit<TalkChipProps, "talk">) {
  const talk = useLive().data?.find((session) => session.ptyId === ptyId)?.talk;
  return <TalkStatus ptyId={ptyId} talk={talk?.waiting.length ? talk : null} focusBack={focusBack} />;
}

/**
 * Tasks this CLI handed out that wait for you (Ask first, or past its limits): start one or all,
 * or discard them (Undo brings them back).
 */
function StartChip({ ptyId, tasks }: { ptyId: string; tasks: TalkState["toStart"] }) {
  const t = useT();
  const { push, fail } = useToast();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const start = async (ids: string[] | null) => {
    try {
      const result = await call("talk.startTasks", ptyId, ids);
      if (result.failed.length) push("info", t("talk.startFailed"), result.failed.join("\n"));
    } catch (error) {
      fail(error, t("talk.failed"));
    }
  };
  // One toast for them all, whose Undo brings every one back: one each would push each other (and any Undo) out.
  const discard = async () => {
    const { gone, deleted: undo, error } = await deleteEach(tasks, (task) => call("tasks.delete", task.taskId));
    if (gone.length === 1) deleted(t("common.deletedNamed", { name: gone[0].title }), undo[0]);
    else deletedMany(t.count("tasks.deletedMany", gone.length), undo);
    if (error) fail(error, t("talk.failed"));
  };
  const only = tasks.length === 1 ? tasks[0] : null;
  // One task is named in the heading; several are listed, each to start on its own.
  const items: Array<MenuItem | "sep"> = [
    { label: t.count("talk.startAll", tasks.length), hint: only?.agent ? t("talk.startTo", { agent: only.agent }) : undefined, icon: Play, accent: true, onSelect: () => void start(null) },
    ...(only
      ? []
      : [
          "sep" as const,
          ...tasks.map((task): MenuItem => ({ label: task.title, hint: task.agent ? t("talk.startTo", { agent: task.agent }) : undefined, icon: Play, onSelect: () => void start([task.taskId]) })),
        ]),
    "sep",
    { label: t.count("talk.discardAll", tasks.length), icon: Trash2, danger: true, onSelect: () => void discard() },
  ];
  return (
    <>
      <button type="button" className={`chip accent pane-start${anchor ? " is-open" : ""}`} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)} {...tipProps(t("talk.toStartTip"))}>
        <ListChecks size={11} />
        <span className="truncate">{t.count("talk.toStart", tasks.length)}</span>
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)}>
          <div className="menu-head faint">{t("talk.toStartHead")}</div>
          {only && <div className="menu-head truncate" style={{ maxWidth: 360 }}>{only.title}</div>}
          <Menu items={items} onClose={() => setAnchor(null)} />
        </Popover>
      )}
    </>
  );
}

/** What a CLI waits for, what its messages are up to, and Stop. While some wait, a click lists them. */
function TalkStatus({ ptyId, talk, focusBack }: TalkChipProps) {
  const t = useT();
  const said = worthSaying(useLive().data?.find((session) => session.ptyId === ptyId)?.doing);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const waiting = talk?.waiting.length ?? 0;
  useEffect(() => {
    if (!anchor || waiting) return;
    setAnchor(null);
    guardStrayKeys();
    if (document.activeElement === document.body) focusBack();
  }, [anchor, waiting, focusBack]);
  const doing = said && <DoingChip said={said} />;
  const text = talk && talkText(t, talk, said);
  if (!talk || text === null) return doing;
  const says = (
    <>
      <MessagesSquare size={11} />
      <span className="truncate">{text}</span>
    </>
  );
  return (
    <>
      {doing}
      <span className={`pane-talk${talk.held ? " is-held" : ""}`}>
        {waiting ? (
          <button type="button" className={`chip accent${anchor ? " is-open" : ""}`} aria-expanded={Boolean(anchor)} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)} {...tipProps(t("talk.waitingTip"))}>
            {says}
          </button>
        ) : text ? (
          <span className="chip accent" {...tipProps(t("talk.chipTip"))}>
            {says}
          </span>
        ) : null}
        {/* It drops what waits for good, so like Withdraw it is yours to press. */}
        <button type="button" className="pane-talk-stop" data-viby-off-limits onClick={() => void call("talk.stop", ptyId)} {...tipProps(t("talk.stop"))} aria-label={t("talk.stop")}>
          <CircleStop size={13} />
        </button>
        {anchor && waiting > 0 && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)}>
            <div className="menu-head faint">{t("talk.waitingHead")}</div>
            <WaitingMessages messages={talk.waiting} max={talk.max} />
          </Popover>
        )}
      </span>
    </>
  );
}

/** The messages that wait to go to or from this terminal, oldest first: send one now, or take it back. */
export function WaitingMessages({ messages, max }: { messages: readonly MessageView[]; max: MessageLimit }) {
  const t = useT();
  const { fail } = useToast();
  // Streamer Mode: what a CLI wrote is masked here as everywhere.
  const shownText = useShownText();
  const shownPath = useShownPath();
  const [guard] = useState(() => new PressGuard());
  const list = useRef<HTMLDivElement>(null);
  const buttons = (does: string) => [...(list.current?.querySelectorAll<HTMLElement>(`[data-does="${does}"]`) ?? [])];
  // What has the keys, a button or a text: what it does, and which of those it is.
  const keys = useRef<{ does: string; at: number } | null>(null);
  const noteKeys = () => {
    const button = document.activeElement as HTMLElement | null;
    const does = list.current?.contains(button) ? button?.dataset.does : undefined;
    keys.current = does ? { does, at: buttons(does).indexOf(button!) } : null;
  };
  // A message that leaves takes its buttons along. The same button of the next one gets the keys,
  // so that pressing Enter again never does the opposite.
  useLayoutEffect(() => {
    guard.look(list.current?.querySelectorAll("*") ?? []);
    if (keys.current && document.activeElement === document.body) {
      const { does, at } = keys.current;
      const left = buttons(does);
      (left[at] ?? left.at(-1) ?? list.current)?.focus();
    }
    noteKeys();
  });
  const press = (event: MouseEvent, act: () => Promise<void>, failed: string) => {
    if (guard.takes(event)) act().catch((error: unknown) => fail(error, failed));
  };
  return (
    <div ref={list} tabIndex={-1} onFocus={noteKeys} data-viby-off-limits>
      {messages.map((message) => {
        const route = messageRoute(t, message);
        const began = shownText(message.began);
        return (
          <div key={message.id} className="pane-message" role="group" aria-label={route}>
            <div className="pane-message-head">
              <span className="grow">{route}</span>
              <span className="faint">
                <TimeAgo iso={new Date(message.at).toISOString()} />
              </span>
            </div>
            {message.text === undefined ? (
              <div className="truncate" {...tipProps(began)}>
                {began}
              </div>
            ) : (
              // Drawn anew when its CLI has changed it, so that a press meant for the old text doesn't count.
              <WholeText key={message.at} text={shownText(message.text)} />
            )}
            {message.savedAt && <div className="menu-note pane-message-rest selectable">{t("talk.restIn", { file: shownPath(message.savedAt) })}</div>}
            <div className="menu-note">{messageHold(t, message, max)}</div>
            {message.state !== "typing" && (
              <div className="hstack">
                {/* One for a CLI that is still to be continued has nowhere to go yet, and one you sent already goes in as soon as it can. */}
                {message.hold !== "away" && !message.now && (
                  <Button size="sm" variant={waitsForPerson(message.hold) ? "primary" : "default"} icon={Send} data-does="send" onKeyDown={guard.onKeyDown} onMouseDown={guard.onMouseDown} onClick={(event) => press(event, () => call("talk.sendNow", message.id, message.at), t("talk.failed"))}>
                    {t("common.send")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" icon={Undo2} data-does="withdraw" onKeyDown={guard.onKeyDown} onMouseDown={guard.onMouseDown} onClick={(event) => press(event, () => call("talk.withdraw", message.id), t("talk.withdrawFailed"))}>
                  {t("talk.withdraw")}
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** All that a message says, for one you decide about. A long one scrolls, and Tab stops at it then. */
function WholeText({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setScrolls(node.scrollHeight > node.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  return (
    <div ref={ref} className="pane-message-text selectable" tabIndex={scrolls ? 0 : -1} data-does="read">
      {text}
    </div>
  );
}
