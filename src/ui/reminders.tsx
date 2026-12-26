import { AlarmClock, BellRing, Check, FolderOpen } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { VibyReminder } from "../shared/api.js";
import { askedWhen, countdown, nextAlertAt, spanInWords } from "../shared/reminders.js";
import { capitalized } from "../shared/text.js";
import { call, useNow, useOrchestrator, useWorkspaces } from "./api.js";
import { OverPage } from "./components/OverPage.js";
import { tipProps } from "./components/Tooltip.js";
import { Button } from "./components/ui.js";
import { useT } from "./i18n/index.js";
import { cue } from "./sounds.js";
import type { Box } from "./floating.js";
import { useAction, useNav } from "./state.js";

// The card one of Viby's reminders puts over whatever view is open when it comes due. It stays
// until the person answers it, through a reload or a restart too, as the alert is kept with the
// reminder. The desktop notification for the same moment comes from the main process.

/** How long a snooze can be, in minutes. */
const SNOOZES = [5, 10, 30, 60] as const;
/** An alert older than this was already there when the page loaded: shown, without its chime. */
const FRESH_MS = 60_000;

/** What is left until a reminder's time, or how long ago it was, counted as it is watched. */
export function useCountdown(due: string): { text: string; over: boolean } {
  const t = useT();
  const left = Date.parse(due) - useNow(1000);
  if (left > 0) return { text: countdown(left, t.language), over: false };
  return { text: left > -60_000 ? t("reminder.now") : t("reminder.ago", { time: spanInWords(-left, t.language) }), over: true };
}

export function ReminderCards() {
  const reminders = useOrchestrator().data?.reminders;
  const showing = (reminders ?? []).filter((item) => item.alert && !item.doneAt);
  const rung = useRef(new Set<string>());
  const newest = showing.map((item) => `${item.id} ${item.alert?.at}`).join("|");
  useEffect(() => {
    let chime = false;
    for (const key of newest ? newest.split("|") : []) {
      if (rung.current.has(key)) continue;
      rung.current.add(key);
      if (Date.now() - Date.parse(key.slice(key.indexOf(" ") + 1)) < FRESH_MS) chime = true;
    }
    if (chime) cue("reminder");
  }, [newest]);
  if (!showing.length) return null;
  return <CardStack reminders={showing} />;
}

function CardStack({ reminders }: { reminders: VibyReminder[] }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      setBox((prev) => (prev && prev.left === left && prev.top === top && prev.right === right && prev.bottom === bottom ? prev : { left, top, right, bottom }));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return createPortal(
    <section ref={ref} className="reminder-cards" aria-label={t("reminder.title")}>
      <OverPage name="reminders" className="reminder-cards" box={box}>
        {reminders.map((item) => (
          <ReminderCard key={item.id} reminder={item} />
        ))}
      </OverPage>
    </section>,
    document.body,
  );
}

function ReminderCard({ reminder }: { reminder: VibyReminder }) {
  const t = useT();
  const { go } = useNav();
  const workspace = useWorkspaces().data?.workspaces.find((item) => item.id === reminder.workspaceId);
  const { text: left, over } = useCountdown(reminder.due);
  const [snoozing, setSnoozing] = useState(false);
  const [answer, answering] = useAction(async (how: "dismiss" | "done" | number) => {
    if (typeof how === "number") await call("reminders.snooze", reminder.id, how);
    else await call(how === "done" ? "reminders.done" : "reminders.dismiss", reminder.id);
  }, t("reminder.failed"));
  // With an alert still to come, "Got it" keeps that one; after the last there is only Done.
  const more = nextAlertAt(reminder) !== null;
  const asked = askedWhen(reminder.askedAt, t.language);
  return (
    <div className={`reminder-card${over ? " over" : ""}`} role="alert">
      <div className="reminder-head">
        <BellRing size={15} className="reminder-bell" />
        <span className="grow truncate">{workspace ? `${t("reminder.one")} · ${workspace.name}` : t("reminder.one")}</span>
        {/* Its ticking is for the eye: a screen reader hears the card once, not every second. */}
        <span className="reminder-count mono" aria-hidden>
          {left}
        </span>
      </div>
      <strong className="reminder-text selectable">{capitalized(reminder.text, t.language)}</strong>
      <span className="small faint">
        {t("reminder.alert.asked", asked)}
        {reminder.alert?.late ? ` ${t("reminder.late")}` : ""}
      </span>
      <div className="reminder-actions">
        {snoozing ? (
          SNOOZES.map((minutes) => (
            <Button key={minutes} size="sm" disabled={answering} onClick={() => void answer(minutes)}>
              {spanInWords(minutes * 60_000, t.language)}
            </Button>
          ))
        ) : (
          <>
            {workspace && (
              <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => go({ view: "code", workspaceId: workspace.id })}>
                {t("reminder.open")}
              </Button>
            )}
            <span className="grow" />
            <Button size="sm" variant="ghost" icon={AlarmClock} onClick={() => setSnoozing(true)}>
              {t("reminder.snooze")}
            </Button>
            {more && (
              <span {...tipProps(t("reminder.gotItTip"))}>
                <Button size="sm" disabled={answering} onClick={() => void answer("dismiss")}>
                  {t("reminder.gotIt")}
                </Button>
              </span>
            )}
            <Button size="sm" variant="primary" icon={Check} disabled={answering} onClick={() => void answer("done")}>
              {t("reminder.done")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
