import { BellPlus, BellRing, Check, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import type { VibyReminder } from "../../../shared/api.js";
import { localStamp, spanInWords } from "../../../shared/reminders.js";
import { capitalized, fireTime } from "../../../shared/text.js";
import { call, useOrchestrator, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input, Popover } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useCountdown } from "../../reminders.js";
import { useAction, useDeleted } from "../../state.js";

/** The leads the form offers, in minutes: a day, two hours, one hour, ten minutes. */
const LEADS = [1440, 120, 60, 10] as const;

/** Viby's reminders in its header: how long is left until the next, and all of them behind it. */
export function ReminderButton() {
  const t = useT();
  const reminders = (useOrchestrator().data?.reminders ?? []).filter((item) => !item.doneAt);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const next = [...reminders].sort((a, b) => Date.parse(a.due) - Date.parse(b.due)).find((item) => Date.parse(item.due) > Date.now()) ?? reminders[0];
  return (
    <>
      <button
        type="button"
        className={`viby-chip reminder-pill${reminders.some((item) => item.alert) ? " ringing" : ""}`}
        data-tour="viby-reminders"
        aria-expanded={Boolean(anchor)}
        aria-label={t("reminder.title")}
        {...tipProps(next ? `${t("reminder.title")} · ${next.text}` : t("reminder.buttonTip"))}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <BellRing size={12} />
        {next && <NextCount reminder={next} />}
      </button>
      {anchor && (
        <Popover anchor={anchor} align="end" wide onClose={() => setAnchor(null)}>
          <ReminderList reminders={reminders} />
        </Popover>
      )}
    </>
  );
}

function NextCount({ reminder }: { reminder: VibyReminder }) {
  return <span className="mono">{useCountdown(reminder.due).text}</span>;
}

export function ReminderList({ reminders }: { reminders: VibyReminder[] }) {
  const t = useT();
  const [editing, setEditing] = useState<VibyReminder | "new" | null>(null);
  return (
    <div className="viby-review-popover viby-threads-popover reminder-list">
      <div className="viby-detail-head">
        <strong className="grow">{t("reminder.title")}</strong>
        {!editing && (
          <Button size="sm" icon={BellPlus} onClick={() => setEditing("new")}>
            {t("reminder.add")}
          </Button>
        )}
      </div>
      {editing ? (
        <ReminderForm key={editing === "new" ? "new" : editing.id} reminder={editing === "new" ? null : editing} onDone={() => setEditing(null)} />
      ) : (
        <div className="orch-review-list">
          {reminders.length ? reminders.map((item) => <ReminderRow key={item.id} reminder={item} onEdit={() => setEditing(item)} />) : <p className="small faint viby-threads-empty">{t("reminder.empty")}</p>}
        </div>
      )}
      <p className="small faint reminder-foot">{t("reminder.running")}</p>
    </div>
  );
}

function ReminderRow({ reminder, onEdit }: { reminder: VibyReminder; onEdit: () => void }) {
  const t = useT();
  const deletedToast = useDeleted();
  const workspace = useWorkspaces().data?.workspaces.find((item) => item.id === reminder.workspaceId);
  const { text: left, over } = useCountdown(reminder.due);
  const [done] = useAction(async () => call("reminders.done", reminder.id), t("reminder.failed"));
  const [remove] = useAction(async () => {
    deletedToast(t("reminder.deleted"), await call("reminders.delete", reminder.id));
  }, t("reminder.failed"));
  const ahead = reminder.leads.filter((lead) => lead > 0 && !reminder.fired.includes(lead));
  return (
    <div className={`viby-thread-row reminder-row${reminder.alert ? " active" : ""}`}>
      <span className="vstack grow" style={{ gap: 2, minWidth: 0 }}>
        <span className="reminder-row-text">{capitalized(reminder.text, t.language)}</span>
        <span className="faint small">
          {[
            fireTime(reminder.due, t.language),
            workspace?.name,
            ahead.length ? t("reminder.alsoBefore", { times: ahead.map((lead) => spanInWords(lead * 60_000, t.language)).join(", ") }) : "",
            reminder.snoozedUntil ? t("reminder.snoozedUntil", { when: fireTime(reminder.snoozedUntil, t.language) }) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      <span className={`mono small${over ? " accent-text" : " faint"}`}>{left}</span>
      <Button size="sm" variant="ghost" icon={Check} tip={t("reminder.done")} onClick={() => void done()} />
      <Button size="sm" variant="ghost" icon={Pencil} tip={t("reminder.edit")} onClick={onEdit} />
      <Button size="sm" variant="ghost" icon={Trash2} tip={t("common.delete")} onClick={() => void remove()} />
    </div>
  );
}

/** A time for the form's date box, on this computer's clock. */
const boxTime = (value: Date | string) => localStamp(value).replace(" ", "T");

function ReminderForm({ reminder, onDone }: { reminder: VibyReminder | null; onDone: () => void }) {
  const t = useT();
  const [text, setText] = useState(reminder?.text ?? "");
  const [when, setWhen] = useState(() => boxTime(reminder && Date.parse(reminder.due) > Date.now() ? reminder.due : new Date(Date.now() + 60 * 60_000)));
  const [leads, setLeads] = useState<number[]>(() => (reminder?.leads ?? []).filter((lead) => lead > 0));
  const offered = [...new Set([...LEADS, ...leads])].sort((a, b) => b - a);
  const due = new Date(when);
  const ready = Boolean(text.trim()) && !Number.isNaN(due.getTime()) && due.getTime() > Date.now();
  const [save, saving] = useAction(async () => {
    await call("reminders.save", {
      ...(reminder ? { id: reminder.id } : {}),
      text,
      due: due.toISOString(),
      leads,
      ...(reminder?.workspaceId ? { workspaceId: reminder.workspaceId } : {}),
    });
    onDone();
  }, t("reminder.failed"));
  return (
    <form
      className="vstack reminder-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !saving) void save();
      }}
    >
      <Input value={text} onChange={(event) => setText(event.target.value)} placeholder={t("reminder.what")} aria-label={t("reminder.what")} maxLength={300} autoFocus />
      <label className="vstack small" style={{ gap: 4 }}>
        {t("reminder.when")}
        <Input type="datetime-local" value={when} min={boxTime(new Date())} onChange={(event) => setWhen(event.target.value)} />
      </label>
      <fieldset className="reminder-leads">
        <legend className="small">{t("reminder.before")}</legend>
        {offered.map((lead) => {
          const on = leads.includes(lead);
          return (
            <button key={lead} type="button" className={`viby-chip${on ? " on" : ""}`} aria-pressed={on} onClick={() => setLeads(on ? leads.filter((item) => item !== lead) : [...leads, lead])}>
              {on && <Check size={11} />}
              <span>{t("reminder.beforeOne", { time: spanInWords(lead * 60_000, t.language) })}</span>
            </button>
          );
        })}
      </fieldset>
      <div className="hstack" style={{ gap: 8 }}>
        <span className="grow" />
        <Button size="sm" variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!ready} busy={saving}>
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}
