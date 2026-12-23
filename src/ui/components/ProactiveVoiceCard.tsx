// Settings → Viby → Proactive voice calls: 3 modes (Off / Important / Custom), reusable event
// conditions, separate Step-Up-gated opt-in automatic listening, quiet hours, cooldown, snooze,
// voice availability notice, and a safe test-call button.

import { AudioLines, Plus, X } from "lucide-react";
import { useState } from "react";
import type { ProactiveEventKind, ProactiveVoiceMode, ProactiveVoiceSettings } from "../../shared/api.js";
import {
  freshDefaultProactiveVoice,
  isValidClockHHMM,
  MAX_COOLDOWN_SECONDS,
  MAX_SNOOZE_MINUTES,
  MIN_COOLDOWN_SECONDS,
  MIN_SNOOZE_MINUTES,
  PROACTIVE_EVENT_KINDS,
} from "../../shared/proactive-voice.js";
import { call, useSettings } from "../api.js";
import { useVoiceStatus } from "../voice.js";
import { useT, type Key } from "../i18n/index.js";
import { useAction } from "../state.js";
import { useStepUp } from "../step-up.js";
import { Button, Field, Input, Notice, Segmented, Toggle } from "./ui.js";

export function ProactiveVoiceCard() {
  const t = useT();
  const settings = useSettings().data;
  const voiceStatus = useVoiceStatus().data;
  const { confirmStepUp } = useStepUp();
  const [newCondition, setNewCondition] = useState("");
  const [save] = useAction(async (next: ProactiveVoiceSettings) => {
    if (!settings) return;
    await call("settings.save", {
      orchestrator: {
        ...settings.orchestrator,
        proactiveVoice: next,
      },
    });
  }, t("settings.saveFailed"));
  const [testCall, testing] = useAction(async () => {
    await call("proactive.test");
  }, t("proactive.actionFailed"));

  if (!settings) return null;
  const pv = settings.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  const update = (patch: Partial<ProactiveVoiceSettings>) => {
    void save({ ...pv, ...patch });
  };
  const updateQuiet = (patch: Partial<ProactiveVoiceSettings["quietHours"]>) => {
    void save({ ...pv, quietHours: { ...pv.quietHours, ...patch } });
  };

  const canSpeak = Boolean(settings.voice.talkBack && voiceStatus?.piper && voiceStatus?.player && voiceStatus?.speaker);
  const startMins = isValidClockHHMM(pv.quietHours.start) ? pv.quietHours.start : "22:00";
  const endMins = isValidClockHHMM(pv.quietHours.end) ? pv.quietHours.end : "08:00";
  const overnight = pv.quietHours.enabled && startMins > endMins;

  const toggleEvent = (kind: ProactiveEventKind) => {
    const next = pv.events.includes(kind) ? pv.events.filter((item) => item !== kind) : [...pv.events, kind];
    update({ events: next });
  };

  const addCondition = () => {
    const clean = newCondition.trim();
    if (!clean) return;
    if (pv.customConditions.some((item) => item.toLowerCase() === clean.toLowerCase())) {
      setNewCondition("");
      return;
    }
    update({ customConditions: [...pv.customConditions, clean] });
    setNewCondition("");
  };

  return (
    <div className="card vstack" style={{ gap: 14 }} data-testid="proactive-voice-settings">
      <Field label={t("proactive.settings.title")} hint={t("proactive.settings.hint")}>
        <Segmented<ProactiveVoiceMode>
          value={pv.mode}
          onChange={(mode) => update({ mode })}
          options={[
            { value: "off", label: t("proactive.mode.off") },
            { value: "important", label: t("proactive.mode.important") },
            { value: "custom", label: t("proactive.mode.custom") },
          ]}
        />
      </Field>

      {!canSpeak && pv.mode !== "off" && <Notice tone="warn">{t("proactive.settings.noVoice")}</Notice>}

      <div className="vstack" style={{ gap: 8, opacity: pv.mode === "custom" ? 1 : 0.7 }}>
        <span className="small faint">{t("proactive.settings.eventsHint")}</span>
        <div className="proactive-events-list">
          {PROACTIVE_EVENT_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`viby-chip proactive-scope-chip${pv.events.includes(kind) ? " on" : ""}`}
              aria-pressed={pv.events.includes(kind)}
              onClick={() => toggleEvent(kind)}
            >
              {t(`proactive.event.${kind}` as Key)}
            </button>
          ))}
        </div>
        <div className="hstack" style={{ gap: 8 }}>
          <Input
            className="grow"
            value={newCondition}
            placeholder={t("proactive.settings.conditionPlaceholder")}
            aria-label={t("proactive.settings.conditionLabel")}
            onChange={(event) => setNewCondition(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") addCondition();
            }}
          />
          <Button size="sm" icon={Plus} onClick={addCondition}>
            {t("proactive.settings.addCondition")}
          </Button>
        </div>
        {pv.customConditions.length > 0 && (
          <div className="proactive-condition-list">
            {pv.customConditions.map((phrase) => (
              <span key={phrase} className="proactive-condition-chip">
                <span>{phrase}</span>
                <button
                  type="button"
                  aria-label={t("proactiveRule.removeCondition", { label: phrase })}
                  onClick={() => update({ customConditions: pv.customConditions.filter((item) => item !== phrase) })}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <Field label={t("proactive.settings.autoListen")} hint={t("proactive.settings.autoListenHint")}>
        <Toggle
          checked={pv.autoListen}
          label={t("proactive.settings.autoListenLabel")}
          onChange={async (checked) => {
            if (checked && !(await confirmStepUp("loosen-security"))) return;
            update({ autoListen: checked });
          }}
        />
      </Field>

      <Field label={t("proactive.settings.quietHours")} hint={overnight ? t("proactive.settings.quietOvernight") : t("proactive.settings.quietHoursHint")}>
        <Toggle
          checked={pv.quietHours.enabled}
          label={t("proactive.settings.quietHoursLabel")}
          onChange={(enabled) => updateQuiet({ enabled })}
        />
      </Field>

      <div className="proactive-settings-grid">
        <Field label={t("proactive.settings.quietStart")}>
          <Input
            type="time"
            value={pv.quietHours.start}
            disabled={!pv.quietHours.enabled}
            onChange={(event) => {
              if (isValidClockHHMM(event.target.value)) updateQuiet({ start: event.target.value });
            }}
          />
        </Field>
        <Field label={t("proactive.settings.quietEnd")}>
          <Input
            type="time"
            value={pv.quietHours.end}
            disabled={!pv.quietHours.enabled}
            onChange={(event) => {
              if (isValidClockHHMM(event.target.value)) updateQuiet({ end: event.target.value });
            }}
          />
        </Field>
        <Field label={t("proactive.settings.cooldown")}>
          <Input
            type="number"
            min={MIN_COOLDOWN_SECONDS}
            max={MAX_COOLDOWN_SECONDS}
            value={String(pv.cooldownSeconds)}
            onChange={(event) => {
              const n = Number(event.target.value);
              if (Number.isFinite(n)) update({ cooldownSeconds: Math.min(MAX_COOLDOWN_SECONDS, Math.max(MIN_COOLDOWN_SECONDS, Math.round(n))) });
            }}
          />
        </Field>
        <Field label={t("proactive.settings.snooze")}>
          <Input
            type="number"
            min={MIN_SNOOZE_MINUTES}
            max={MAX_SNOOZE_MINUTES}
            value={String(pv.snoozeMinutes)}
            onChange={(event) => {
              const n = Number(event.target.value);
              if (Number.isFinite(n)) update({ snoozeMinutes: Math.min(MAX_SNOOZE_MINUTES, Math.max(MIN_SNOOZE_MINUTES, Math.round(n))) });
            }}
          />
        </Field>
      </div>

      <div className="hstack wrap" style={{ gap: 8 }}>
        <Button size="sm" icon={AudioLines} busy={testing} onClick={() => void testCall()}>
          {t("proactive.testButton")}
        </Button>
        <span className="small faint">{t("proactive.settings.privacyNote")}</span>
      </div>
    </div>
  );
}
