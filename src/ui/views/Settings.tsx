import { Activity, ArrowDown, ArrowUp, AudioLines, Bell, Bug, Check, Compass, Cpu, Download, FolderOpen, HardDrive, Keyboard, Laptop, LifeBuoy, Lightbulb, MessagesSquare, Mic, Minus, MousePointerClick, PanelLeft, PanelTop, Palette as PaletteIcon, Pencil, Plus, RefreshCw, Save, Search, Server, Settings as SettingsIcon, ShieldCheck, Power, Smartphone, SquareTerminal, Stethoscope, Trash2, Undo2, Users, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Engine, EngineRow, Settings } from "../../shared/api.js";
import { joinArgs, splitArgs, tildify } from "../../shared/text.js";
import { call, useActivity, useAppInfo, useEngines, useSecurityStatus, useSettings, useSync, useUpdate } from "../api.js";
import { Credit, environmentText, issueUrl, SHOW_SHORTCUTS_EVENT, useCopyDiagnostics } from "../components/Help.js";
import { checkedAt, installText, showGoBack, showUpdate, updateStatus } from "../components/Update.js";
import { LANGUAGES, systemLanguageName } from "../i18n/index.js";
import { startTour } from "../components/Tour.js";
import { AccountsCard } from "../components/AccountsCard.js";
import { ComputerCard } from "../components/ComputerCard.js";
import { CompanionCard } from "../components/CompanionCard.js";
import { SecurityCard } from "../components/SecurityCard.js";
import { SyncCard } from "../components/SyncCard.js";
import { SoundsCard } from "../components/SoundsCard.js";
import { StorageCard } from "../components/StorageCard.js";
import { TalkCard } from "../components/TalkCard.js";
import { ComputerUseCard } from "../components/ComputerUseCard.js";
import { OrchestratorCard, WatchCard } from "../components/OrchestratorCard.js";
import { ProactiveVoiceCard } from "../components/ProactiveVoiceCard.js";
import { VibyWebCard } from "../components/VibyWebCard.js";
import { LocalCard } from "../components/LocalCard.js";
import { ThemeField } from "../components/ThemePicker.js";
import { TrayCard } from "../components/TrayCard.js";
import { VoiceCard } from "../components/VoiceCard.js";
import { Button, Chip, Field, Input, Notice, Segmented, Select, Skeleton, Toggle } from "../components/ui.js";
import { LoadFailed } from "../components/LoadState.js";
import { tipProps } from "../components/Tooltip.js";
import { maskPath, maskSecrets, PrivacyPill, usePrivacy } from "../privacy.js";
import { PINNED, railViews, type RailView } from "../rail.js";
import { useAction, useNav, useToast, type Route } from "../state.js";
import { useStepUp } from "../step-up.js";
import { SETTINGS_SECTIONS, sectionAnchor } from "../settings-sections.js";
import { shortcutKeys } from "../shortcuts.js";
import { useT } from "../i18n/index.js";

function toRow(engine: Engine | EngineRow): EngineRow {
  const row: EngineRow = { id: engine.id, label: engine.label, bin: engine.bin, args: engine.args };
  if (engine.promptArgs?.length) row.promptArgs = engine.promptArgs;
  if (engine.continueArgs?.length) row.continueArgs = engine.continueArgs;
  return row;
}

function EngineEditor({ engine, onSave, onCancel, isNew }: { engine: EngineRow; onSave: (row: EngineRow) => void; onCancel: () => void; isNew?: boolean }) {
  const t = useT();
  const [id, setId] = useState(engine.id);
  const [label, setLabel] = useState(engine.label);
  const [bin, setBin] = useState(engine.bin);
  const [args, setArgs] = useState(joinArgs(engine.args));
  const [promptArgs, setPromptArgs] = useState(joinArgs(engine.promptArgs));
  const [continueArgs, setContinueArgs] = useState(joinArgs(engine.continueArgs));
  const promptList = splitArgs(promptArgs);
  const badPrompt = promptList.length > 0 && !promptList.some((arg) => arg.includes("{prompt}"));
  return (
    <div className="card vstack" style={{ gap: 12, borderColor: "var(--sel-line)" }}>
      <div className="form-grid">
        {isNew && (
          <Field label={t("engine.id")} hint={t("engine.idHint")}>
            <Input autoFocus value={id} placeholder="aider" onChange={(event) => setId(event.target.value.trim())} />
          </Field>
        )}
        <Field label={t("engine.label")}>
          <Input value={label} onChange={(event) => setLabel(event.target.value)} />
        </Field>
        <Field label={t("engine.binary")} hint={t("engine.binaryHint")}>
          <Input className="mono" value={bin} onChange={(event) => setBin(event.target.value)} />
        </Field>
        <Field label={t("engine.args")} hint={t("engine.argsHint")}>
          <Input className="mono" value={args} onChange={(event) => setArgs(event.target.value)} />
        </Field>
        <Field
          label={t("engine.prompt")}
          hint={badPrompt ? undefined : t("engine.promptHint", { prompt: "{prompt}" })}
          error={badPrompt ? t("engine.promptMissing", { prompt: "{prompt}" }) : undefined}
        >
          <Input className="mono" value={promptArgs} placeholder="{prompt}" onChange={(event) => setPromptArgs(event.target.value)} />
        </Field>
        <Field label={t("engine.continue")} hint={t("engine.continueHint")}>
          <Input className="mono" value={continueArgs} placeholder="--continue" onChange={(event) => setContinueArgs(event.target.value)} />
        </Field>
      </div>
      <div className="hstack">
        <Button
          variant="primary"
          icon={Check}
          disabled={!id || !bin.trim() || badPrompt}
          onClick={() =>
            onSave({
              id,
              label: label.trim() || id,
              bin: bin.trim(),
              args: splitArgs(args),
              ...(promptList.length ? { promptArgs: promptList } : {}),
              ...(splitArgs(continueArgs).length ? { continueArgs: splitArgs(continueArgs) } : {}),
            })
          }
        >
          {isNew ? t("engine.add") : t("engine.save")}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}

/** Which views the left rail shows, and in what order (Ctrl+1…9 follow it). */
function RailCard({ rail, onChange }: { rail: Settings["rail"]; onChange: (rail: Settings["rail"]) => void }) {
  const t = useT();
  const { all, hidden } = railViews(rail);
  const order = all.map((item) => item.view);
  const move = (view: RailView, by: number) => {
    const next = order.slice();
    const from = next.indexOf(view);
    const to = from + by;
    if (to < 0 || to >= next.length) return;
    [next[from], next[to]] = [next[to], next[from]];
    onChange({ order: next, hidden: [...hidden], position: rail.position });
  };
  const show = (view: RailView, on: boolean) =>
    onChange({ order, hidden: on ? [...hidden].filter((item) => item !== view) : [...hidden, view], position: rail.position });
  return (
    <div className="card vstack" style={{ gap: 2 }}>
      <p className="faint" style={{ margin: "0 0 8px" }}>{t("settings.railHint")}</p>
      {all.map((item, index) => (
        <div key={item.view} className="rail-setting">
          <item.icon size={15} className={hidden.has(item.view) && item.view !== PINNED ? "faint" : "accent-text"} />
          <span className="grow">
            <Toggle checked={item.view === PINNED || !hidden.has(item.view)} disabled={item.view === PINNED} onChange={(on) => show(item.view, on)} label={t(item.label)} />
          </span>
          <Button size="sm" variant="ghost" icon={ArrowUp} tip={t("settings.railUp")} disabled={index === 0} onClick={() => move(item.view, -1)} />
          <Button size="sm" variant="ghost" icon={ArrowDown} tip={t("settings.railDown")} disabled={index === all.length - 1} onClick={() => move(item.view, 1)} />
        </div>
      ))}
    </div>
  );
}

/** Whether `gh` answered, as whom, or why not. */
function GithubStatus() {
  const t = useT();
  const query = useActivity();
  const [refresh, refreshing] = useAction(async () => {
    await call("activity.get", true);
    await query.reload();
  });
  const activity = query.data;
  if (!activity || activity.source !== "github") return null;
  return (
    <div className="hstack" style={{ gap: 8 }}>
      <span className="grow" style={activity.error ? { color: "var(--red)" } : undefined}>
        {activity.error ?? (activity.login ? t("settings.activity.signedIn", { login: activity.login }) : "")}
      </span>
      <Button size="sm" icon={RefreshCw} busy={refreshing} onClick={() => void refresh()}>
        {t("common.refresh")}
      </Button>
    </div>
  );
}

export function SettingsView({ route }: { route: Extract<Route, { view: "settings" }> }) {
  const t = useT();
  const { replace } = useNav();
  const { active: privacyOn } = usePrivacy();
  const { withStepUp } = useStepUp();
  const body = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [here, setHere] = useState<string>(SETTINGS_SECTIONS[0].id);
  const [filterQuery, setFilterQuery] = useState("");
  const [matchedSections, setMatchedSections] = useState<Set<string> | null>(null);
  const { push } = useToast();
  const settings = useSettings();
  const securityStatus = useSecurityStatus();
  const syncView = useSync().data;
  const engines = useEngines();
  const info = useAppInfo().data;
  const [shell, setShell] = useState("");
  const [font, setFont] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const current = settings.data;
  const rows = engines.data ?? [];
  const customRows = rows.filter((engine) => !engine.local);
  const update = useUpdate().data;
  const copyDiagnostics = useCopyDiagnostics();

  useEffect(() => {
    if (!current) return;
    setShell(current.defaultShell);
    setFont(current.terminalFontFamily);
  }, [current]);

  const [patch] = useAction(async (next: Partial<Settings>) => call("settings.save", next), t("settings.saveFailed"));
  const [testNotify] = useAction(async () => call("app.notify", { title: "VibeForge", body: t("settings.testNotifyBody"), always: true }));
  const [recheck, rechecking] = useAction(async () => {
    const found = await call("engines.recheck");
    push("success", t("settings.rechecked"), t("settings.recheckedBody", { found: found.filter((engine) => engine.available).length, total: found.length }));
  }, t("settings.recheckFailed"));
  const [saveEngines] = useAction(async (next: EngineRow[]) => {
    const saved = await withStepUp("edit-engines", async () => {
      await call("engines.save", next);
      return true;
    });
    if (!saved) return false;
    setEditing(null);
    return true;
  }, t("settings.enginesFailed"));
  // Undo puts the row back where it was, with its arguments: as every other delete can be undone.
  const removeEngine = (id: string) => {
    const before = customRows.map(toRow);
    const gone = customRows.find((item) => item.id === id);
    void saveEngines(before.filter((item) => item.id !== id)).then((saved) =>
      saved && push("info", t("common.deletedNamed", { name: gone?.label ?? id }), undefined, { label: t("common.undo"), run: () => void saveEngines(before) }),
    );
  };

  // Wait for security posture alongside settings so PosturePanel doesn't expand above lower sections after jump.
  const ready = Boolean(current) && (securityStatus.loaded || Boolean(securityStatus.error));
  useEffect(() => {
    if (!ready || !route.section) return;
    const target = document.getElementById(sectionAnchor(route.section));
    if (target && body.current) body.current.scrollTop = target.offsetTop - 12;
    setHere(route.section);
    replace({ view: "settings" });
  }, [ready, route.section, replace]);

  // The section list follows the page: the last heading above the top third of the view.
  const follow = () => {
    const scroller = body.current;
    if (!scroller) return;
    const line = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
    let current: string = SETTINGS_SECTIONS[0].id;
    for (const section of SETTINGS_SECTIONS) {
      const heading = document.getElementById(sectionAnchor(section.id));
      if (heading && heading.getBoundingClientRect().top <= line) current = section.id;
    }
    // The bottom of the page: the last section, even when its heading can't reach the line.
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) current = SETTINGS_SECTIONS[SETTINGS_SECTIONS.length - 1].id;
    setHere((prev) => (prev === current ? prev : current));
  };
  const jump = (id: string) => {
    const target = document.getElementById(sectionAnchor(id));
    if (target && body.current) body.current.scrollTo({ top: target.offsetTop - 12, behavior: "smooth" });
    setHere(id);
  };

  // Instant search across every settings section and card label/hint text.
  useEffect(() => {
    const container = contentRef.current;
    if (!container) return;
    const q = filterQuery.trim().toLowerCase();
    const children = [...container.children] as HTMLElement[];
    const groups: Array<{ id: string; nodes: HTMLElement[] }> = [];
    let currentGroup: { id: string; nodes: HTMLElement[] } | null = null;
    for (const child of children) {
      if (child.classList.contains("section-title") && child.id.startsWith("settings-")) {
        currentGroup = { id: child.id.slice("settings-".length), nodes: [child] };
        groups.push(currentGroup);
      } else if (currentGroup) {
        currentGroup.nodes.push(child);
      }
    }
    if (!q) {
      for (const group of groups) for (const node of group.nodes) node.classList.remove("settings-section-hidden");
      setMatchedSections(null);
      return;
    }
    const matched = new Set<string>();
    for (const group of groups) {
      const hay = group.nodes.map((node) => node.textContent ?? "").join(" ").toLowerCase();
      const ok = hay.includes(q);
      if (ok) matched.add(group.id);
      for (const node of group.nodes) node.classList.toggle("settings-section-hidden", !ok);
    }
    setMatchedSections(matched);
  }, [filterQuery, ready]);

  // Until settings and security posture are read: a stand-in page, or why settings couldn't be, never a blank page.
  if (!ready || !current) {
    return (
      <div className="main" data-viby-off-limits>
        <div className="page-head">
          <SettingsIcon size={17} className="accent-text" />
          <h1 className="grow">{t("settings.title")}</h1>
        </div>
        <div className="page-body">{settings.error ? <LoadFailed query={settings} /> : <Skeleton rows={6} page />}</div>
      </div>
    );
  }

  return (
    <div className="main" data-viby-off-limits>
      <div className="page-head">
        <SettingsIcon size={17} className="accent-text" />
        <h1 className="grow">{t("settings.title")}</h1>
        <div className="hstack settings-search" style={{ gap: 4 }}>
          <Search size={13} className="faint" />
          <Input
            value={filterQuery}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.searchPlaceholder")}
            data-testid="settings-search"
            onChange={(event) => setFilterQuery(event.target.value)}
          />
          {filterQuery && <Button size="sm" variant="ghost" icon={X} tip={t("common.clear")} onClick={() => setFilterQuery("")} />}
        </div>
        <Select className="settings-picker" value={here} aria-label={t("settings.sections")} onChange={(event) => jump(event.target.value)}>
          {SETTINGS_SECTIONS.map((section) => <option key={section.id} value={section.id}>{t(section.label)}</option>)}
        </Select>
        <PrivacyPill />
        <span className={`sub truncate${privacyOn ? " privacy-masked" : ""}`}>
          {t("settings.savedTo", { path: info ? (privacyOn ? maskPath(info.configRoot, info.home) : tildify(info.configRoot, info.home)) : "…" })}
        </span>
      </div>
      <div className="page-body settings-body" ref={body} onScroll={follow}>
        <div className="settings-layout">
        <nav className="settings-toc" aria-label={t("settings.sections")}>
          {SETTINGS_SECTIONS.filter((section) => !matchedSections || matchedSections.has(section.id)).map((section) => (
            <button key={section.id} type="button" aria-current={here === section.id ? "true" : undefined} onClick={() => jump(section.id)}>
              <section.icon size={13} />
              <span className="truncate">{t(section.label)}</span>
            </button>
          ))}
        </nav>
        <div className="vstack settings-content" ref={contentRef} style={{ gap: 14 }}>
          {matchedSections && matchedSections.size === 0 && (
            <div className="card faint" data-testid="settings-search-empty">
              {t("settings.searchEmpty")}
            </div>
          )}
          <div className="section-title" id="settings-appearance">
            <PaletteIcon size={13} /> {t("settings.appearance")}
          </div>
          <div className="card vstack" style={{ gap: 14 }}>
            <Field label={t("settings.language")} hint={t("settings.languageHint")}>
              <Select value={current.language} onChange={(event) => void patch({ language: event.target.value })} style={{ maxWidth: 320 }}>
                <option value="system">{t("settings.languageSystem", { name: systemLanguageName() })}</option>
                {LANGUAGES.map((language) => (
                  <option key={language.code} value={language.code}>
                    {language.name}
                  </option>
                ))}
              </Select>
            </Field>
            <ThemeField value={current.theme} onChange={(theme) => void patch({ theme })} />
            <Field label={t("settings.railPosition")} hint={t("settings.railPositionHint")}>
              <Segmented
                value={current.rail.position ?? "left"}
                onChange={(position) => void patch({ rail: { ...current.rail, position } })}
                options={[
                  { value: "left", label: t("settings.railPosition.left"), icon: PanelLeft },
                  { value: "top", label: t("settings.railPosition.top"), icon: PanelTop },
                ]}
              />
            </Field>
            <div className="form-grid">
              <Field label={t("settings.font")}>
                <Input value={font} onChange={(event) => setFont(event.target.value)} onBlur={() => font.trim() && font !== current.terminalFontFamily && void patch({ terminalFontFamily: font.trim() })} />
              </Field>
              <Field label={t("settings.fontSize")}>
                <div className="hstack">
                  <Button icon={Minus} tip={t("settings.smaller")} disabled={current.terminalFontSize <= 8} onClick={() => void patch({ terminalFontSize: current.terminalFontSize - 1 })} />
                  <strong style={{ width: 36, textAlign: "center" }}>{current.terminalFontSize}px</strong>
                  <Button icon={Plus} tip={t("settings.larger")} disabled={current.terminalFontSize >= 32} onClick={() => void patch({ terminalFontSize: current.terminalFontSize + 1 })} />
                </div>
              </Field>
            </div>
            <Field hint={t("settings.terminalPassthroughHint")}>
              <Toggle
                checked={current.terminalPassthrough}
                onChange={(terminalPassthrough) => void patch({ terminalPassthrough })}
                label={t("settings.terminalPassthrough")}
              />
            </Field>
            <Field hint={t("settings.zergHint")}>
              <Toggle checked={current.zergMode} onChange={(zergMode) => void patch({ zergMode })} label={t("settings.zerg")} />
            </Field>
          </div>

          <div className="section-title" id="settings-security">
            <ShieldCheck size={13} /> {t("security.title")}
          </div>
          <SecurityCard onJump={jump} />

          <div className="section-title" id="settings-rail">
            <PanelLeft size={13} /> {t("settings.rail")}
          </div>
          <RailCard rail={current.rail} onChange={(rail) => void patch({ rail })} />

          <div className="section-title" id="settings-defaults">
            <SquareTerminal size={13} /> {t("settings.defaults")}
          </div>
          <div className="card vstack" style={{ gap: 14 }}>
            <div className="form-grid">
              <Field label={t("settings.defaultEngine")} hint={t("settings.defaultEngineHint")}>
                <Select value={current.defaultEngine} onChange={(event) => void patch({ defaultEngine: event.target.value })}>
                  {rows.map((engine) => (
                    <option key={engine.id} value={engine.id}>
                      {engine.label}
                      {engine.available ? "" : ` ${t("common.notOnPath")}`}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t("settings.shell")}>
                <Input className="mono" value={shell} onChange={(event) => setShell(event.target.value)} onBlur={() => shell.trim() && shell !== current.defaultShell && void patch({ defaultShell: shell.trim() })} />
              </Field>
            </div>
            <div className="form-grid">
              <Field label={t("settings.terminalLocalLinks")} hint={t("settings.terminalLocalLinksHint")}>
                <Select
                  value={current.terminalLocalLinkTarget}
                  onChange={(event) => void patch({ terminalLocalLinkTarget: event.target.value as "dock" | "browser" | "system" })}
                >
                  <option value="dock">{t("settings.linkTarget.dock")}</option>
                  <option value="browser">{t("settings.linkTarget.browser")}</option>
                  <option value="system">{t("settings.linkTarget.system")}</option>
                </Select>
              </Field>
              <Field label={t("settings.terminalWebLinks")} hint={t("settings.terminalWebLinksHint")}>
                <Select
                  value={current.terminalWebLinkTarget}
                  onChange={(event) => void patch({ terminalWebLinkTarget: event.target.value as "dock" | "browser" | "system" })}
                >
                  <option value="system">{t("settings.linkTarget.system")}</option>
                  <option value="browser">{t("settings.linkTarget.browser")}</option>
                  <option value="dock">{t("settings.linkTarget.dock")}</option>
                </Select>
              </Field>
              <Field label={t("settings.terminalFileLinks")} hint={t("settings.terminalFileLinksHint")}>
                <Select
                  value={current.terminalFileLinkTarget}
                  onChange={(event) => void patch({ terminalFileLinkTarget: event.target.value as "preview" | "system" | "folder" })}
                >
                  <option value="preview">{t("settings.fileTarget.preview")}</option>
                  <option value="system">{t("settings.fileTarget.system")}</option>
                  <option value="folder">{t("settings.fileTarget.folder")}</option>
                </Select>
              </Field>
            </div>
            <Field hint={t("settings.terminalCtrlClickLinksHint")}>
              <Toggle
                checked={current.terminalCtrlClickLinks}
                onChange={(terminalCtrlClickLinks) => void patch({ terminalCtrlClickLinks })}
                label={t("settings.terminalCtrlClickLinks")}
              />
            </Field>
          </div>

          <div className="section-title" id="settings-accounts">
            <Users size={13} /> {t("accounts.title")}
          </div>
          <AccountsCard />

          <div className="section-title" id="settings-together">
            <MessagesSquare size={13} /> {t("settings.together")}
          </div>
          <TalkCard />

          <div className="section-title" id="settings-orchestrator">
            <AudioLines size={13} /> {t("orch.title")}
          </div>
          <OrchestratorCard />
          <WatchCard />
          <ProactiveVoiceCard />
          <VibyWebCard />

          <div className="section-title" id="settings-local">
            <Server size={13} /> {t("local.title")}
          </div>
          <LocalCard />

          <div className="section-title" id="settings-computer-use">
            <MousePointerClick size={13} /> {t("cu.title")}
          </div>
          <ComputerUseCard />

          <div className="section-title" id="settings-voice">
            <Mic size={13} /> {t("voice.title")}
          </div>
          <VoiceCard />

          <div className="section-title" id="settings-notifications">
            <Bell size={13} /> {t("settings.notifications")}
          </div>
          <div className="card hstack">
            <span className="grow">
              <Toggle checked={current.notify} onChange={(notify) => void patch({ notify })} label={t("settings.notify")} />
            </span>
            <Button size="sm" onClick={() => void testNotify()}>
              {t("settings.testNotify")}
            </Button>
          </div>

          <div className="section-title" id="settings-phone">
            <Smartphone size={13} /> {t("companion.title")}
          </div>
          <CompanionCard />

          <div className="section-title" id="settings-sync">
            <Laptop size={13} /> {t("sync.title")}
          </div>
          <SyncCard />

          <div className="section-title" id="settings-tray">
            <Power size={13} /> {t("tray.title")}
          </div>
          <TrayCard />

          <div className="section-title" id="settings-sounds">
            <Volume2 size={13} /> {t("sounds.title")}
          </div>
          <SoundsCard />

          <div className="section-title" id="settings-usage">
            <Activity size={13} /> {t("settings.insights")}
          </div>
          <div className="card vstack" style={{ gap: 12 }}>
            <Field hint={t("settings.usageHint")}>
              <Toggle checked={current.usage} onChange={(usage) => void patch({ usage })} label={t("settings.usage")} />
            </Field>
            <Field
              hint={
                !current.usage
                  ? t("settings.poolUsageNeedsUsage")
                  : !current.sync.enabled
                    ? t("settings.poolUsageNeedsSync")
                    : syncView && syncView.machines.length === 0
                      ? t("settings.poolUsageNeedsPair")
                      : t("settings.poolUsageHint")
              }
            >
              <Toggle
                checked={current.poolUsage}
                disabled={!current.usage}
                onChange={(poolUsage) => void patch({ poolUsage })}
                label={t("settings.poolUsage")}
              />
            </Field>
            <Field hint={t("settings.planLimitsHint")}>
              <Toggle checked={current.planLimits} onChange={(planLimits) => void patch({ planLimits })} label={t("settings.planLimits")} />
            </Field>
            <Field hint={current.notify ? t("settings.quotaAlertsHint") : t("settings.quotaAlertsNeedsNotify")}>
              <Toggle checked={current.quotaAlerts} disabled={!current.notify} onChange={(quotaAlerts) => void patch({ quotaAlerts })} label={t("settings.quotaAlerts")} />
            </Field>
            <Field label={t("settings.activity")} hint={t(`settings.activityHint.${current.activity}`)}>
              <Segmented
                value={current.activity}
                options={[
                  { value: "off", label: t("settings.activity.off") },
                  { value: "git", label: t("settings.activity.git") },
                  { value: "github", label: "GitHub" },
                ]}
                onChange={(activity) => void patch({ activity })}
              />
            </Field>
            {current.activity === "github" && <GithubStatus />}
          </div>

          <div className="section-title" id="settings-engines">
            <SquareTerminal size={13} /> {t("settings.engines")}
            <span className="count">
              {customRows.filter((engine) => engine.available).length}/{customRows.length}
            </span>
            <span className="grow" />
            <Button size="sm" variant="ghost" icon={RefreshCw} busy={rechecking} onClick={() => void recheck()}>
              {t("settings.recheck")}
            </Button>
            <Button size="sm" variant="ghost" icon={Plus} onClick={() => setEditing("__new__")}>
              {t("settings.add")}
            </Button>
          </div>
          <Notice>{t("settings.keysNote")}</Notice>
          {editing === "__new__" && (
            <EngineEditor
              isNew
              engine={{ id: "", label: "", bin: "", args: [], promptArgs: ["{prompt}"] }}
              onCancel={() => setEditing(null)}
              onSave={(row) => {
                if (customRows.some((engine) => engine.id === row.id) || row.id === "local") {
                  push("error", t("settings.idTaken"));
                  return;
                }
                void saveEngines([...customRows.map(toRow), row]);
              }}
            />
          )}
          <div className="vstack" style={{ gap: 6 }}>
            {customRows.map((engine) =>
              editing === engine.id ? (
                <EngineEditor
                  key={engine.id}
                  engine={engine}
                  onCancel={() => setEditing(null)}
                  onSave={(row) => void saveEngines(customRows.map((item) => (item.id === engine.id ? row : toRow(item))))}
                />
              ) : (
                <div key={engine.id} className="card hstack" style={{ padding: "9px 12px" }}>
                  <span className={`dot ${engine.available ? "exited" : ""}`} />
                  <span className="vstack grow" style={{ gap: 1 }}>
                    <strong className="truncate">{engine.label}</strong>
                    <span
                      className={`faint mono truncate${privacyOn && engine.available ? " privacy-masked" : ""}`}
                      style={{ fontSize: "var(--fs-xs)" }}
                      {...tipProps(
                        engine.path
                          ? privacyOn
                            ? maskPath(engine.path, info?.home ?? "")
                            : tildify(engine.path, info?.home ?? "")
                          : undefined,
                      )}
                    >
                      {engine.available
                        ? privacyOn
                          ? maskPath(engine.path ?? engine.bin, info?.home ?? "")
                          : tildify(engine.path ?? engine.bin, info?.home ?? "")
                        : t("settings.notFound", { bin: engine.bin })}
                      {engine.args.length ? ` ${joinArgs(engine.args)}` : ""}
                      {engine.promptArgs?.length ? ` ${joinArgs(engine.promptArgs)}` : ""}
                    </span>
                  </span>
                  <Chip title={engine.promptArgs?.length ? t("settings.promptArg") : t("settings.promptPaste")}>
                    {engine.promptArgs?.length ? t("settings.promptArgChip") : t("settings.promptPasteChip")}
                  </Chip>
                  {engine.continueArgs?.length ? <Chip title={joinArgs(engine.continueArgs)}>{t("settings.continueChip")}</Chip> : null}
                  <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setEditing(engine.id)} title={t("common.edit")} />
                  <Button size="sm" variant="ghost" icon={Trash2} onClick={() => removeEngine(engine.id)} title={t("common.remove")} />
                </div>
              ),
            )}
          </div>

          <div className="section-title" id="settings-computer">
            <Cpu size={13} /> {t("first.computer.title")}
          </div>
          <ComputerCard />

          <div className="section-title" id="settings-files">
            <FolderOpen size={13} /> {t("settings.files")}
          </div>
          <div className="card vstack" style={{ gap: 8 }}>
            {[
              [t("settings.config"), info?.configRoot ?? "", t("settings.configHint")],
              [t("settings.data"), info?.dataRoot ?? "", t("settings.dataHint")],
            ].map(([label, target, hint]) => (
              <div key={label} className="hstack">
                <span className="vstack grow" style={{ gap: 1 }}>
                  <strong>{label}</strong>
                  <span className={`mono faint${privacyOn ? " privacy-masked" : ""}`} style={{ fontSize: "var(--fs-sm)" }}>
                    {privacyOn ? maskPath(target, info?.home ?? "") : target}
                  </span>
                  <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
                    {hint}
                  </span>
                </span>
                <Button size="sm" icon={FolderOpen} onClick={() => void call("app.openPath", target)}>
                  {t("common.open")}
                </Button>
              </div>
            ))}
            {!info?.hostRunning && (
              <Notice tone="bad" icon={X}>
                {t("settings.hostDownNote")}
              </Notice>
            )}
          </div>

          <div className="section-title" id="settings-storage">
            <HardDrive size={13} /> {t("storage.title")}
          </div>
          <StorageCard />

          <div className="section-title" id="settings-updates">
            <Download size={13} /> {t("updates.title")}
          </div>
          <div className="card vstack" style={{ gap: 12 }}>
            <Field hint={t("updates.autoHint")}>
              <Toggle checked={current.checkUpdates} onChange={(checkUpdates) => void patch({ checkUpdates })} label={t("updates.auto")} />
            </Field>
            {update && (
              <div className="hstack wrap" style={{ gap: 8 }}>
                <span className="vstack grow" style={{ gap: 2 }}>
                  <span style={update.available ? { color: "var(--accent)" } : update.error ? { color: "var(--red)" } : undefined}>
                    {updateStatus(update, t)} <span className="faint">{checkedAt(update, t)}</span>
                  </span>
                  <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
                    {installText(update, info?.appPath ?? "", t)}
                  </span>
                </span>
                {update.goBack && (
                  <Button icon={Undo2} tip={t("updates.goBackHint")} onClick={showGoBack}>
                    {t("updates.goBack", { version: update.goBack.version })}
                  </Button>
                )}
                <Button icon={RefreshCw} busy={update.checking} onClick={() => void call("updates.check")}>
                  {t("updates.checkNow")}
                </Button>
                {update.available && (
                  <Button variant="primary" icon={Download} onClick={showUpdate}>
                    {t("updates.see")}
                  </Button>
                )}
              </div>
            )}
          </div>

          <div className="section-title" id="settings-help">
            <LifeBuoy size={13} /> {t("settings.help")}
          </div>
          <div className="card vstack" style={{ gap: 14 }}>
            <div className="hstack wrap" style={{ gap: 8 }}>
              <Button icon={Compass} onClick={() => startTour("full")} tip={t("settings.replayTourTip")}>
                {t("settings.replayTour")}
              </Button>
              <Button icon={Keyboard} kbd={shortcutKeys("app.shortcuts")} tip={t("settings.shortcutsTip")} onClick={() => window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT))}>
                {t("help.shortcuts")}
              </Button>
              <span className="grow" />
              <Button icon={Lightbulb} tip={t("settings.featureTip")} onClick={() => void call("app.openExternal", issueUrl("feature", info, rows))}>
                {t("help.feature")}
              </Button>
              <Button icon={Bug} tip={t("settings.bugTip")} onClick={() => void call("app.openExternal", issueUrl("bug", info, rows))}>
                {t("help.bug")}
              </Button>
            </div>
            <Field label={t("settings.aboutInstall")} hint={t("settings.aboutInstallHint")}>
              <pre className="about-env selectable">{privacyOn ? maskSecrets(environmentText(info, rows)) : environmentText(info, rows)}</pre>
            </Field>
            <Field label={t("diagnostics.title")} hint={t("diagnostics.hint")}>
              <div className="hstack wrap" style={{ gap: 8 }}>
                <Button icon={Stethoscope} onClick={() => void copyDiagnostics()}>
                  {t("diagnostics.copy")}
                </Button>
                <Button icon={FolderOpen} disabled={!info?.logFile} onClick={() => info && void call("app.openPath", info.logFile.replace(/\/[^/]+$/, ""))}>
                  {t("diagnostics.openLog")}
                </Button>
              </div>
            </Field>
          </div>
          <div className="faint" style={{ fontSize: "var(--fs-sm)", marginTop: 6 }}>
            <Save size={11} /> {t("settings.footer", { version: info?.version ?? "" })} · <Credit />
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
