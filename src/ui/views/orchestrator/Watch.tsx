import { ChevronDown, Eye, Pencil, Radar, Square, X } from "lucide-react";
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import type { LiveSession, OrchestratorTurn, WatchCondition } from "../../../shared/api.js";
import { freshDefaultProactiveVoice } from "../../../shared/proactive-voice.js";
import { localStamp, spanInWords } from "../../../shared/reminders.js";
import { fireTime, timeAgo } from "../../../shared/text.js";
import { getsOn, worthSaying } from "../../../shared/waits.js";
import { normalizeWatchSettings, WATCH_DEFAULT_MS, WATCH_EXTRAS, WATCH_LONGEST_MS, WATCH_MOST, type WatchEntry, type WatchExtra, type WatchLine, type WatchView } from "../../../shared/watch.js";
import { type WatchWords, watchLine, watchTime } from "../../../shared/watch-words.js";
import { call, useLive, useNow, useOrchestrator, useProactiveVoice, useSettings, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Field, Input, Modal, Notice, Segmented, TextArea, Toggle } from "../../components/ui.js";
import { coreText } from "../../core-text.js";
import { doingText } from "../../doing-text.js";
import { useDraftState } from "../../drafts.js";
import { type Key, type Translator, useT } from "../../i18n/index.js";
import { useShownBranch, useShownText } from "../../privacy.js";
import { routeForMark, useAction, useNav } from "../../state.js";
import { ProactivePanel } from "./ProactiveControl.js";
import { isCodingCli, LeaveBar, sessionLabel } from "./shared.js";

import { waiting, waitingBesides, WatchEye, watchTip } from "./watch-badge.js";
export { waiting, waitingBesides, WatchEye, watchTip };

// Viby on watch, in the window: the strip above the conversation while a watch is on, the form that
// starts or changes one, and what the rail says of it from every other view.

const HOUR = 60 * 60 * 1000;
/** So many lines of its log are shown. */
const LOG_SHOWN = 12;

// ------------------------------------------------------------------ what waits for the person

/**
 * The question that something that waits is about, by its message's id. The log's key says it, as far
 * back as the window has the log. Before that it is the one this CLI has open with the person.
 */
function questionOf(need: WatchLine, { log, watched }: WatchView, turns: readonly OrchestratorTurn[]): string | undefined {
  const entry = log.find((one) => one.key && one.ask === need.ask && one.name === need.name && one.detail === need.detail);
  if (entry) return /^question:(.+)$/.exec(entry.key ?? "")?.[1];
  if (need.ask !== "question" && need.ask !== "answer") return undefined;
  const cli = watched.find((one) => one.runId === need.runId);
  return turns.find(({ note }) => note?.crew?.pending && !note.crew.alone && note.ptyId === cli?.ptyId)?.note?.question;
}

/** What a CLI is doing, in a few words. */
function stateText(t: Translator, session: LiveSession, now: number): string {
  const state = session.doing?.doing;
  if (state === "needsYou") return t("watch.ui.asking");
  return doingText(t, worthSaying(session.doing), now) || t(getsOn(session) ? "watch.ui.working" : state === "ready" ? "watch.ui.ready" : "watch.ui.finished");
}

// ------------------------------------------------------------------ the strip

/** Above the conversation while a watch is on: until when, what waits for the person, and Stop. It opens to the rest. */
export function WatchStrip() {
  const watch = useOrchestrator().data?.watch;
  return watch ? <Strip key={watch.id} watch={watch} /> : null;
}

function Strip({ watch }: { watch: WatchView }) {
  const t = useT();
  const now = useNow(20_000);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  const [proactiveOpen, setProactiveOpen] = useState(false);
  const [stop, stopping] = useAction(async () => call("watch.stop"), t("watch.ui.stopFailed"));
  const needs = waiting(watch.needs);
  return (
    <div className="watch-strip">
      <div className="watch-row">
        <button type="button" className="watch-head" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
          <Eye size={14} />
          {/* What there is no room for goes, from the end. */}
          <span className="watch-says">
            <strong>{t("watch.ui.until", { time: watchTime(watch.until, now, t.language) })}</strong>
            {needs > 0 && <span className="watch-needs">{t.count("watch.ui.needs", needs)}</span>}
            <span className="faint">{t.count("watch.ui.clis", watch.watched.filter((cli) => !cli.closed).length)}</span>
            {watch.thinking && <span className="faint">{t("watch.ui.thinking")}</span>}
          </span>
          <ChevronDown size={13} className="watch-chevron" />
        </button>
        {open && (
          <Button size="sm" variant="ghost" icon={Pencil} tip={t("watch.ui.changeTitle")} aria-label={t("watch.ui.change")} data-viby-off-limits onClick={() => setChanging(true)}>
            <span>{t("watch.ui.change")}</span>
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={Radar} tip={t("proactiveRule.buttonTip")} aria-label={t("proactiveRule.title")} onClick={() => setProactiveOpen(true)} />
        <Button size="sm" icon={Square} busy={stopping} tip={t("watch.ui.stopTip")} data-viby-off-limits onClick={() => void stop()}>
          {t("watch.ui.stop")}
        </Button>
      </div>
      {open && <WatchDetails id={id} watch={watch} onLeave={() => setOpen(false)} />}
      {changing && <WatchForm watch={watch} onClose={() => setChanging(false)} />}
      {proactiveOpen && <ProactiveModal onClose={() => setProactiveOpen(false)} />}
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="watch-part" aria-labelledby={id}>
      <h4 className="list-label" id={id}>
        {title}
      </h4>
      {children}
    </section>
  );
}

/** One line of a part: a button where there is somewhere to go. */
function Line({ onClick, children }: { onClick?: () => void; children: ReactNode }) {
  if (!onClick) return <div className="watch-line">{children}</div>;
  return (
    <button type="button" className="menu-item watch-line" onClick={onClick}>
      {children}
    </button>
  );
}

/** What the strip opens to. `onLeave`: the person goes to something in it. */
export function WatchDetails({ id, watch, onLeave }: { id?: string; watch: WatchView; onLeave: () => void }) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const shownText = useShownText();
  const shownBranch = useShownBranch();
  const now = useNow(20_000);
  const view = useOrchestrator().data;
  const live = useLive().data ?? [];
  const box = useRef<HTMLDivElement>(null);
  const words: WatchWords = { language: t.language, say: (key, vars) => t(key as Key, vars), core: coreText };
  const aboutCopy = ({ what, ask }: WatchLine | WatchEntry) => what === "merged" || what === "discarded" || ask === "merge" || ask === "discard";
  // Streamer Mode masks a copy's name like that of its branch.
  const say = (line: WatchLine | WatchEntry) => shownText(watchLine(aboutCopy(line) ? { ...line, name: shownBranch(line.name) } : line, words, now));

  const terminal = (ptyId: string | null | undefined) => {
    const session = live.find((one) => one.ptyId === ptyId);
    return (
      session &&
      (() => {
        leaveBar?.();
        go(routeForMark({ ...session, attention: "waiting" }, true));
      })
    );
  };
  /** The card is in the conversation right under the strip, which makes room for it first. */
  const card = (question: string) => () => {
    const place = box.current?.closest(".viby-view, .orch-bar");
    onLeave();
    requestAnimationFrame(() => {
      const found = place?.querySelector(`[data-question="${CSS.escape(question)}"]`);
      found?.scrollIntoView({ block: "center" });
      found?.querySelector("input")?.focus({ preventScroll: true });
    });
  };
  const goTo = (need: WatchLine) => {
    const question = questionOf(need, watch, view?.turns ?? []);
    if (question) return card(question);
    const copy = aboutCopy(need) && view?.copies?.find((one) => one.name === need.name);
    if (!copy) return terminal(watch.watched.find((cli) => cli.runId === need.runId)?.ptyId);
    return () => {
      leaveBar?.();
      go({ view: "orchestrator", copyId: copy.id });
    };
  };

  const log = watch.log.filter(({ what }) => what !== "wants").slice(-LOG_SHOWN).reverse();
  return (
    <div className="watch-details" id={id} ref={box}>
      <div className="watch-parts">
        <Part title={t("watch.ui.goal")}>
          <p className="watch-goal selectable">{shownText(watch.goal)}</p>
        </Part>
        {watch.needs.length > 0 && (
          <Part title={t("watch.ui.waits")}>
            {watch.needs.map((need, index) => (
              <Line key={index} onClick={goTo(need)}>
                <span className="watch-time mono">{watchTime(need.at, now, t.language)}</span>
                <span>{say(need)}</span>
              </Line>
            ))}
          </Part>
        )}
        <Part title={t.count("watch.ui.clis", watch.watched.length)}>
          {watch.watched.map((cli, index) => {
            const session = live.find((one) => one.ptyId === cli.ptyId);
            const autoReply = Boolean(cli.ptyId && view?.runningStatuses?.find((s) => s.ptyId === cli.ptyId)?.autoReply);
            return (
              <Line key={index} onClick={terminal(cli.ptyId)}>
                <span className={`viby-dot${session && getsOn(session) ? " working" : ""}`} aria-hidden />
                <span>{cli.label}</span>
                {autoReply && <span className="viby-tag">{t("orch.crew.auto")}</span>}
                <span className="faint">{session ? stateText(t, session, now) : t(cli.ptyId || cli.closed ? "watch.ui.closed" : "watch.ui.away")}</span>
              </Line>
            );
          })}
        </Part>
        <Part title={t("watch.ui.may")}>
          <p className="watch-line">{watch.allowed.length ? watch.allowed.map((extra) => t(`watch.ui.may.${extra}` as const)).join(" · ") : t("watch.ui.nothing")}</p>
        </Part>
        <Part title={t("watch.ui.log")}>
          {log.map((entry, index) => (
            <Line key={index}>
              <span className="watch-time mono">{watchTime(entry.at, now, t.language)}</span>
              <span>{say(entry)}</span>
            </Line>
          ))}
          {!log.length && <p className="watch-line faint">{t("watch.ui.logEmpty")}</p>}
        </Part>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the form

/** In Viby's header while no watch is on: unifies Keep watch and Proactive calls in one entry point. */
export function WatchButton() {
  const t = useT();
  const view = useOrchestrator().data;
  const settings = useSettings().data;
  const proactive = useProactiveVoice().data;
  const [open, setOpen] = useState(false);
  if (!view || view.watch) return null;
  const pv = settings?.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  const activeProactive = pv.mode !== "off";
  const missedCount = proactive?.missed.length ?? 0;
  return (
    <>
      <button
        type="button"
        className={`viby-chip watch-button${activeProactive ? " on" : ""}`}
        data-tour="viby-watch"
        aria-label={t("watch.ui.keep")}
        {...tipProps(t("watch.ui.keepTip"))}
        onClick={() => setOpen(true)}
      >
        <Eye size={12} />
        <span>{t("watch.ui.keep")}</span>
        {activeProactive && <span className="viby-dot working" aria-hidden />}
        {missedCount > 0 && <span className="mono">{missedCount}</span>}
      </button>
      {open && <WatchHubModal initialTab="watch" onClose={() => setOpen(false)} />}
    </>
  );
}

/** Standalone modal opening the unified Watch / Proactive calls view directly on Proactive calls. */
export function ProactiveModal({ onClose }: { onClose: () => void }) {
  return <WatchHubModal initialTab="proactive" onClose={onClose} />;
}

/** Unified modal letting the user configure either a Keep watch session or Proactive voice rules. */
export function WatchHubModal({ initialTab = "watch", onClose }: { initialTab?: "watch" | "proactive"; onClose: () => void }) {
  const t = useT();
  const view = useOrchestrator().data;
  const [tab, setTab] = useState<"watch" | "proactive">(initialTab);
  const tabs = (
    <div className="watch-modal-tabs">
      <Segmented<"watch" | "proactive">
        value={tab}
        onChange={setTab}
        options={[
          { value: "watch", label: t("watch.ui.tabWatch") },
          { value: "proactive", label: t("watch.ui.tabProactive") },
        ]}
      />
    </div>
  );
  if (tab === "watch") {
    return <WatchForm watch={view?.watch} headerTabs={tabs} onClose={onClose} />;
  }
  return (
    <Modal title={t("proactiveRule.title")} icon={Radar} onClose={onClose}>
      <div className="vstack" style={{ gap: 12 }}>
        {tabs}
        <ProactivePanel />
      </div>
    </Modal>
  );
}

/** A time for the form's date box, on this computer's clock. */
const boxTime = (at: number) => localStamp(new Date(at)).replace(" ", "T");

/** The next time it is 07:00, but for one that is about to come. */
function morning(now: number): number {
  const at = new Date(now);
  at.setHours(7, 0, 0, 0);
  if (at.getTime() - now < HOUR) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** What a watch is for, whom it looks after, until when, and what Viby may do besides. `watch`: the one that is on, to change it. */
export function WatchForm({ watch, headerTabs, onClose }: { watch?: WatchView; headerTabs?: ReactNode; onClose: () => void }) {
  const t = useT();
  const { go } = useNav();
  const view = useOrchestrator().data;
  const settings = useSettings().data;
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const clis = (useLive().data ?? []).filter(isCodingCli);
  const now = useNow(20_000);
  const watchStatus = view?.watchStatus;
  const watchReady = Boolean(watch || !watchStatus || watchStatus.ready);
  const [switchWatchEngine, switchingEngine] = useAction(async (engine: string) => {
    if (!settings) return;
    const current = normalizeWatchSettings(settings.orchestrator.watch);
    await call("settings.save", { orchestrator: { ...settings.orchestrator, watch: { ...current, engine, model: "", effort: "" } } });
  }, t("settings.saveFailed"));
  // As it was when the form came up, or when Viby updates the live watch while the form is open.
  const [first, setFirst] = useState(() => ({
    at: Date.now(),
    picked: watch ? watch.watched.flatMap((cli) => cli.ptyId ?? []) : clis.filter(getsOn).map((cli) => cli.ptyId).slice(0, WATCH_MOST),
    when: boxTime(watch?.until ?? Date.now() + WATCH_DEFAULT_MS),
  }));
  const [goal, setGoal, forgetGoal] = useDraftState(watch ? null : "watch-goal", watch?.goal ?? "");
  const [picked, setPicked] = useState<readonly string[]>(first.picked);
  const [when, setWhen] = useState(first.when);
  const [allowed, setAllowed] = useState<readonly WatchExtra[]>(watch?.allowed ?? []);
  const [proactiveText, setProactiveText] = useState(watch?.proactiveNaturalText ?? "");
  const [proactiveConditions, setProactiveConditions] = useState<WatchCondition[]>(watch?.proactiveConditions ?? []);
  const [interpretingProactive, setInterpretingProactive] = useState(false);
  const dirty = useRef({ goal: false, picked: false, when: false, allowed: false, proactive: false });

  const watchAllowedKey = watch?.allowed.join(",") ?? "";
  const watchPickedKey = watch?.watched.flatMap((cli) => cli.ptyId ?? []).join(",") ?? "";
  const watchProactiveKey = JSON.stringify(watch?.proactiveConditions ?? []);

  useEffect(() => {
    if (!watch) return;
    if (!dirty.current.goal) setGoal(watch.goal);
    if (!dirty.current.allowed) setAllowed(watch.allowed);
    if (!dirty.current.when) {
      const nextWhen = boxTime(watch.until);
      setFirst((prev) => (prev.when === nextWhen ? prev : { ...prev, when: nextWhen }));
      setWhen(nextWhen);
    }
    if (!dirty.current.picked) {
      const nextPicked = watch.watched.flatMap((cli) => cli.ptyId ?? []);
      setFirst((prev) => ({ ...prev, picked: nextPicked }));
      setPicked(nextPicked);
    }
    if (!dirty.current.proactive) {
      setProactiveText(watch.proactiveNaturalText ?? "");
      setProactiveConditions(watch.proactiveConditions ?? []);
    }
  }, [watch, watch?.id, watch?.goal, watch?.until, watch?.proactiveNaturalText, watchAllowedKey, watchPickedKey, watchProactiveKey, setGoal]);

  useEffect(() => {
    const clean = proactiveText.trim();
    if (!clean) {
      setProactiveConditions([]);
      return;
    }
    if (watch && clean === (watch.proactiveNaturalText ?? "").trim()) return;
    let active = true;
    setInterpretingProactive(true);
    const timer = setTimeout(() => {
      void call("proactive.interpret", clean)
        .then((parsed) => {
          if (active) setProactiveConditions(parsed.conditions);
        })
        .catch(() => undefined)
        .finally(() => {
          if (active) setInterpretingProactive(false);
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [proactiveText, watch]);

  const ptyIds = clis.map((cli) => cli.ptyId).filter((ptyId) => picked.includes(ptyId));
  const samePicks = Boolean(watch) && picked === first.picked;
  const sameWhen = Boolean(watch) && when === first.when;
  const until = new Date(when).getTime();
  const goodTime = sameWhen || (until > now && until <= Date.now() + WATCH_LONGEST_MS);
  const ready = Boolean(goal.trim()) && (samePicks || ptyIds.length > 0) && goodTime && watchReady;
  const longest = t("watch.ui.whenHint", { hours: WATCH_LONGEST_MS / HOUR });
  const choices = [
    { at: first.at + 2 * HOUR, label: spanInWords(2 * HOUR, t.language) },
    { at: first.at + WATCH_DEFAULT_MS, label: spanInWords(WATCH_DEFAULT_MS, t.language) },
    { at: morning(first.at), label: fireTime(new Date(morning(first.at)).toISOString(), t.language, first.at) },
  ];

  const name = (session: LiveSession) => sessionLabel(session, workspaces);
  /** What it is doing, and since when it runs where another one has the same name. */
  const about = (session: LiveSession) =>
    [
      stateText(t, session, now),
      clis.some((other) => other !== session && name(other) === name(session)) && t("watch.ui.started", { time: timeAgo(session.cliSince ?? session.startedAt, now, t.language) }),
    ]
      .filter(Boolean)
      .join(" · ");

  const [save, saving] = useAction(async () => {
    const cleanProactive = proactiveText.trim();
    const proactivePatch =
      (!watch || dirty.current.proactive) && (cleanProactive || watch?.proactiveNaturalText)
        ? { proactiveNaturalText: cleanProactive, proactiveConditions }
        : {};
    if (watch) {
      await call("watch.change", {
        ...(dirty.current.goal ? { goal } : {}),
        ...(dirty.current.allowed ? { allowed } : {}),
        ...proactivePatch,
        ...(sameWhen ? {} : { until }),
        ...(samePicks ? {} : { ptyIds }),
      });
    } else {
      await call("watch.start", { goal, until, ptyIds, allowed, ...proactivePatch });
    }
    forgetGoal();
    onClose();
  }, t(watch ? "watch.ui.changeFailed" : "watch.ui.startFailed"));

  // No <form>: an Enter somewhere in it must not start a watch.
  return (
    <Modal
      title={t(watch ? "watch.ui.changeTitle" : "watch.ui.keep")}
      icon={Eye}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={!ready} busy={saving} data-viby-off-limits onClick={() => void save()}>
            {t(watch ? "common.save" : "watch.ui.start")}
          </Button>
        </>
      }
    >
      <div className="watch-form" data-viby-off-limits>
        {headerTabs}
        {!watch && watchStatus && !watchStatus.ready && (
          <Notice tone="warn">
            <div className="vstack" style={{ gap: 8 }}>
              <span>{watchStatus.reason || t("core.watchEngine")}</span>
              <div className="hstack wrap" style={{ gap: 6 }}>
                {watchStatus.eligible.map((opt) => (
                  <Button key={opt.id} size="sm" variant="primary" busy={switchingEngine} onClick={() => void switchWatchEngine(opt.id)}>
                    {t("watch.ui.useForWatch", { engine: opt.label })}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onClose();
                    go({ view: "settings", section: "orchestrator" });
                  }}
                >
                  {t("orch.openSettings")}
                </Button>
              </div>
            </div>
          </Notice>
        )}
        <Field label={t("watch.ui.goal")}>
          <TextArea
            value={goal}
            onChange={(event) => {
              dirty.current.goal = true;
              setGoal(event.target.value);
            }}
            placeholder={t("watch.ui.goalPlaceholder")}
            maxLength={2000}
            rows={3}
            required
            autoFocus
          />
        </Field>
        <Field label={t("proactiveRule.naturalLabel")} hint={interpretingProactive ? t("proactiveRule.interpreting") : t("proactiveRule.interpretedLabel")}>
          <TextArea
            value={proactiveText}
            onChange={(event) => {
              dirty.current.proactive = true;
              setProactiveText(event.target.value);
            }}
            placeholder={t("proactiveRule.naturalPlaceholder")}
            maxLength={400}
            rows={2}
          />
          {proactiveConditions.length > 0 && (
            <div className="proactive-conditions">
              {proactiveConditions.map((cond) => (
                <span key={cond.id} className="proactive-condition-chip">
                  <span>{cond.label}</span>
                  <button
                    type="button"
                    aria-label={t("proactiveRule.removeCondition", { label: cond.label })}
                    onClick={() => {
                      dirty.current.proactive = true;
                      setProactiveConditions((prev) => prev.filter((item) => item.id !== cond.id));
                    }}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </Field>
        <fieldset>
          <legend className="field-label">{t("watch.ui.which")}</legend>
          {clis.map((session) => {
            const on = picked.includes(session.ptyId);
            return (
              <label key={session.ptyId} className="orch-check watch-pick">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && ptyIds.length >= WATCH_MOST}
                  onChange={() => {
                    dirty.current.picked = true;
                    setPicked(on ? picked.filter((ptyId) => ptyId !== session.ptyId) : [...picked, session.ptyId]);
                  }}
                />
                <span className="truncate">{name(session)}</span>
                <span className="faint small truncate">{about(session)}</span>
              </label>
            );
          })}
          {clis.length > WATCH_MOST && <span className="faint small">{t("watch.ui.most", { count: WATCH_MOST })}</span>}
          {!clis.length && <span className="faint small">{t("watch.ui.none")}</span>}
        </fieldset>
        <fieldset>
          <legend className="field-label">{t("watch.ui.when")}</legend>
          <div className="watch-when">
            {choices.map(({ at, label }) => (
              <button
                key={label}
                type="button"
                className={`viby-chip${when === boxTime(at) ? " on" : ""}`}
                aria-pressed={when === boxTime(at)}
                onClick={() => {
                  dirty.current.when = true;
                  setWhen(boxTime(at));
                }}
              >
                <span>{label}</span>
              </button>
            ))}
            <Input
              type="datetime-local"
              value={when}
              min={boxTime(now)}
              max={boxTime(now + WATCH_LONGEST_MS)}
              invalid={!goodTime}
              aria-label={t("watch.ui.when")}
              onChange={(event) => {
                dirty.current.when = true;
                setWhen(event.target.value);
              }}
            />
          </div>
          <span className={goodTime ? "faint small" : "orch-warn"}>{longest}</span>
        </fieldset>
        <fieldset>
          <legend className="field-label">{t("watch.ui.may")}</legend>
          <p className="faint small">{t("watch.ui.always")}</p>
          {WATCH_EXTRAS.map((extra) => (
            <Field key={extra} hint={t(`watch.ui.may.${extra}Hint` as const)}>
              <Toggle
                checked={allowed.includes(extra)}
                onChange={(on) => {
                  dirty.current.allowed = true;
                  setAllowed(on ? [...allowed, extra] : allowed.filter((one) => one !== extra));
                }}
                label={t(`watch.ui.may.${extra}` as const)}
              />
            </Field>
          ))}
        </fieldset>
        {settings && !settings.agentTalk.on && <Notice tone="warn">{t("watch.ui.talkOff", { setting: t("settings.agentTalk"), section: t("settings.together") })}</Notice>}
        {settings?.security.pauseRemoteWhenLocked && <Notice>{t("watch.ui.lockPauses", { setting: t("security.lock.pauseRemote"), section: t("security.title") })}</Notice>}
      </div>
    </Modal>
  );
}
