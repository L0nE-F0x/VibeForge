// Viby's proactive voice header control: quick mode switch, snooze, test call, saved watch rules
// with natural-language condition parsing & editable interpreted chips, and missed proactive calls.

import { AlarmClock, AudioLines, Pause, Pencil, Play, Plus, Radar, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ProactiveEventKind, ProactiveVoiceMode, VibyWatch, WatchCondition } from "../../../shared/api.js";
import { freshDefaultProactiveVoice, PROACTIVE_EVENT_KINDS } from "../../../shared/proactive-voice.js";
import { call, useAgents, useProactiveVoice, useSettings, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input, Popover, Segmented } from "../../components/ui.js";
import { useT, type Key } from "../../i18n/index.js";
import { useAction, useDeleted } from "../../state.js";

function eventLabelKey(kind: ProactiveEventKind): Key {
  return `proactive.event.${kind}` as Key;
}

export function ProactiveButton() {
  const t = useT();
  const settings = useSettings().data;
  const view = useProactiveVoice().data;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const pv = settings?.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  const snoozed = Boolean(view?.snoozedUntil && Date.parse(view.snoozedUntil) > Date.now());
  const missedCount = view?.missed.length ?? 0;
  const activeCount = (view?.watches ?? []).filter((item) => item.active).length;

  return (
    <>
      <button
        type="button"
        className={`viby-chip proactive-pill${pv.mode !== "off" ? " on" : ""}${snoozed ? " snoozed" : ""}`}
        data-tour="viby-proactive"
        aria-expanded={Boolean(anchor)}
        aria-label={t("proactiveRule.title")}
        {...tipProps(t("proactiveRule.buttonTip"))}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <Radar size={12} />
        <span>
          {pv.mode === "off"
            ? t("proactiveRule.pillOff")
            : snoozed
              ? t("proactiveRule.pillSnoozed")
              : activeCount > 0
                ? `${t("proactiveRule.title")} · ${activeCount}`
                : t(`proactive.mode.${pv.mode}` as Key)}
        </span>
        {missedCount > 0 && <span className="mono">{missedCount}</span>}
      </button>
      {anchor && (
        <Popover anchor={anchor} align="end" wide onClose={() => setAnchor(null)}>
          <ProactivePanel />
        </Popover>
      )}
    </>
  );
}

export function ProactivePanel() {
  const t = useT();
  const settings = useSettings().data;
  const view = useProactiveVoice().data;
  const deletedToast = useDeleted();
  const [editing, setEditing] = useState<VibyWatch | "new" | null>(null);
  const pv = settings?.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  const snoozed = Boolean(view?.snoozedUntil && Date.parse(view.snoozedUntil) > Date.now());

  const [setMode, savingMode] = useAction(async (mode: ProactiveVoiceMode) => {
    if (!settings) return;
    await call("settings.save", {
      orchestrator: {
        ...settings.orchestrator,
        proactiveVoice: { ...pv, mode },
      },
    });
  }, t("proactive.actionFailed"));

  const [toggleSnooze] = useAction(async () => {
    if (snoozed) await call("proactive.clearSnooze");
    else await call("proactive.snooze", pv.snoozeMinutes);
  }, t("proactive.actionFailed"));

  const [testCall, testing] = useAction(async () => {
    await call("proactive.test");
  }, t("proactive.actionFailed"));

  const [toggleActive] = useAction(async (item: VibyWatch) => {
    await call("proactive.setRuleActive", item.id, !item.active);
  }, t("proactive.actionFailed"));

  const [remove] = useAction(async (item: VibyWatch) => {
    deletedToast(t("proactiveRule.deleted"), await call("proactive.deleteRule", item.id));
  }, t("proactive.actionFailed"));

  const [clearMissed] = useAction(async () => {
    await call("proactive.clearMissed");
  }, t("proactive.actionFailed"));

  const rules = view?.watches ?? [];
  const missed = view?.missed ?? [];

  return (
    <div className="viby-review-popover viby-threads-popover proactive-popover">
      <div className="viby-detail-head">
        <strong className="grow">{t("proactiveRule.title")}</strong>
        {!editing && (
          <Button size="sm" icon={Plus} onClick={() => setEditing("new")}>
            {t("proactiveRule.add")}
          </Button>
        )}
      </div>

      <div className="vstack" style={{ gap: 10 }}>
        <Segmented<ProactiveVoiceMode>
          value={pv.mode}
          onChange={(mode) => {
            if (!savingMode) void setMode(mode);
          }}
          options={[
            { value: "off", label: t("proactive.mode.off") },
            { value: "important", label: t("proactive.mode.important") },
            { value: "custom", label: t("proactive.mode.custom") },
          ]}
        />

        <div className="hstack wrap" style={{ gap: 6 }}>
          <Button size="sm" variant="ghost" icon={AlarmClock} onClick={() => void toggleSnooze()}>
            {snoozed ? t("proactiveRule.resumeCalls") : t("proactiveRule.snoozeMinutes", { minutes: pv.snoozeMinutes })}
          </Button>
          <Button size="sm" variant="ghost" icon={AudioLines} busy={testing} onClick={() => void testCall()}>
            {t("proactive.testButton")}
          </Button>
        </div>

        {editing ? (
          <ProactiveRuleForm
            key={editing === "new" ? "new" : editing.id}
            rule={editing === "new" ? null : editing}
            onDone={() => setEditing(null)}
          />
        ) : (
          <div className="proactive-list">
            {rules.length ? (
              rules.map((item) => (
                <div key={item.id} className={`proactive-rule-row${item.active ? "" : " paused"}`}>
                  <div className="hstack" style={{ gap: 6 }}>
                    <strong className="grow truncate">{item.name}</strong>
                    <span className="small faint">{t(item.active ? "proactiveRule.active" : "proactiveRule.paused")}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={item.active ? Pause : Play}
                      tip={t(item.active ? "proactiveRule.pause" : "proactiveRule.resume")}
                      onClick={() => void toggleActive(item)}
                    />
                    <Button size="sm" variant="ghost" icon={Pencil} tip={t("proactiveRule.edit")} onClick={() => setEditing(item)} />
                    <Button size="sm" variant="ghost" icon={Trash2} tip={t("common.delete")} onClick={() => void remove(item)} />
                  </div>
                  {item.naturalText && <span className="small faint">{item.naturalText}</span>}
                  <div className="proactive-conditions">
                    {item.events.map((kind) => (
                      <span key={kind} className="viby-chip">
                        {t(eventLabelKey(kind))}
                      </span>
                    ))}
                    {item.conditions.map((cond) => (
                      <span key={cond.id} className="proactive-condition-chip">
                        {cond.label}
                      </span>
                    ))}
                  </div>
                </div>
              ))
            ) : (
              <p className="small faint viby-threads-empty">{t("proactiveRule.empty")}</p>
            )}
          </div>
        )}

        {!editing && missed.length > 0 && (
          <div className="proactive-missed">
            <div className="hstack">
              <strong className="small grow">{t("proactiveRule.missedTitle", { count: missed.length })}</strong>
              <Button size="sm" variant="ghost" onClick={() => void clearMissed()}>
                {t("proactiveRule.clearMissed")}
              </Button>
            </div>
            {missed.slice(0, 5).map((entry) => (
              <div key={entry.id} className="small faint truncate">
                {entry.workspaceName ? `${entry.workspaceName} · ` : ""}
                {entry.title} ({t(`proactive.reason.${entry.reason}` as Key)})
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ProactiveRuleForm({ rule, onDone }: { rule: VibyWatch | null; onDone: () => void }) {
  const t = useT();
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const agents = useAgents().data ?? [];
  const [name, setName] = useState(rule?.name ?? "");
  const [naturalText, setNaturalText] = useState(rule?.naturalText ?? "");
  const [events, setEvents] = useState<ProactiveEventKind[]>(rule?.events ?? ["approval", "decision", "blocker"]);
  const [conditions, setConditions] = useState<WatchCondition[]>(rule?.conditions ?? []);
  const [workspaceIds, setWorkspaceIds] = useState<string[]>(rule?.scope.workspaceIds ?? []);
  const [agentIds, setAgentIds] = useState<string[]>(rule?.scope.agentIds ?? []);
  const [includeSwarms, setIncludeSwarms] = useState<boolean>(rule?.scope.includeSwarms ?? false);
  const [interpreting, setInterpreting] = useState(false);

  // Live preview of interpreted conditions as natural-language text changes.
  useEffect(() => {
    const clean = naturalText.trim();
    if (!clean) return;
    if (rule && clean === (rule.naturalText ?? "").trim()) return;
    let active = true;
    setInterpreting(true);
    const timer = setTimeout(() => {
      void call("proactive.interpret", clean)
        .then((parsed) => {
          if (!active) return;
          setEvents(parsed.events);
          setConditions(parsed.conditions);
          if (parsed.includeSwarms) setIncludeSwarms(true);
        })
        .finally(() => {
          if (active) setInterpreting(false);
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [naturalText, rule]);

  const toggleId = (list: string[], id: string, set: (next: string[]) => void) => {
    set(list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  };

  const toggleEvent = (kind: ProactiveEventKind) => {
    setEvents((prev) => (prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind]));
  };

  const [save, saving] = useAction(async () => {
    const mode = events.some((kind) => kind === "milestone" || kind === "review" || kind === "swarm") || conditions.length > 0 ? "custom" : "important";
    await call("proactive.saveRule", {
      ...(rule ? { id: rule.id } : {}),
      name: name.trim() || naturalText.trim().slice(0, 48) || t("proactiveRule.defaultName"),
      mode,
      naturalText: naturalText.trim(),
      events,
      conditions,
      scope: {
        ...(workspaceIds.length ? { workspaceIds } : {}),
        ...(agentIds.length ? { agentIds } : {}),
        ...(includeSwarms ? { includeSwarms: true } : {}),
      },
    });
    onDone();
  }, t("proactive.actionFailed"));

  const ready = Boolean(name.trim() || naturalText.trim()) && (events.length > 0 || conditions.length > 0);

  return (
    <div className="proactive-rule-form">
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={t("proactiveRule.namePlaceholder")}
        aria-label={t("proactiveRule.nameLabel")}
      />
      <textarea
        className="textarea"
        rows={3}
        value={naturalText}
        onChange={(event) => setNaturalText(event.target.value)}
        placeholder={t("proactiveRule.naturalPlaceholder")}
        aria-label={t("proactiveRule.naturalLabel")}
      />
      <div className="vstack" style={{ gap: 4 }}>
        <span className="small faint">
          {interpreting ? t("proactiveRule.interpreting") : t("proactiveRule.interpretedLabel")}
        </span>
        <div className="proactive-scope-grid">
          {PROACTIVE_EVENT_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`viby-chip proactive-scope-chip${events.includes(kind) ? " on" : ""}`}
              aria-pressed={events.includes(kind)}
              onClick={() => toggleEvent(kind)}
            >
              {t(eventLabelKey(kind))}
            </button>
          ))}
        </div>
        {conditions.length > 0 && (
          <div className="proactive-conditions">
            {conditions.map((cond) => (
              <span key={cond.id} className="proactive-condition-chip">
                <span>{cond.label}</span>
                <button
                  type="button"
                  aria-label={t("proactiveRule.removeCondition", { label: cond.label })}
                  onClick={() => setConditions((prev) => prev.filter((item) => item.id !== cond.id))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {workspaces.length > 0 && (
        <div className="vstack" style={{ gap: 4 }}>
          <span className="small faint">{t("proactiveRule.scopeWorkspaces")}</span>
          <div className="proactive-scope-grid">
            {workspaces.map((ws) => (
              <button
                key={ws.id}
                type="button"
                className={`viby-chip proactive-scope-chip${workspaceIds.includes(ws.id) ? " on" : ""}`}
                aria-pressed={workspaceIds.includes(ws.id)}
                onClick={() => toggleId(workspaceIds, ws.id, setWorkspaceIds)}
              >
                {ws.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {agents.length > 0 && (
        <div className="vstack" style={{ gap: 4 }}>
          <span className="small faint">{t("proactiveRule.scopeAgents")}</span>
          <div className="proactive-scope-grid">
            {agents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={`viby-chip proactive-scope-chip${agentIds.includes(agent.id) ? " on" : ""}`}
                aria-pressed={agentIds.includes(agent.id)}
                onClick={() => toggleId(agentIds, agent.id, setAgentIds)}
              >
                {agent.name}
              </button>
            ))}
            <button
              type="button"
              className={`viby-chip proactive-scope-chip${includeSwarms ? " on" : ""}`}
              aria-pressed={includeSwarms}
              onClick={() => setIncludeSwarms((prev) => !prev)}
            >
              {t("proactive.event.swarm")}
            </button>
          </div>
        </div>
      )}

      <div className="hstack" style={{ gap: 6 }}>
        <span className="grow" />
        <Button size="sm" variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" disabled={!ready || saving} onClick={() => void save()}>
          {t("common.save")}
        </Button>
      </div>
    </div>
  );
}
