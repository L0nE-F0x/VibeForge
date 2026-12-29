import { Copy, Download, FolderOpen, Plus, RefreshCw, Save, Sparkles, Trash2, Upload, Users } from "lucide-react";
import { LibraryConflicts, SyncMark, SyncSwitch, useLibrary, useSyncReady } from "../components/LibrarySync.js";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, ExternalSkillCandidate, Skill, SkillInput } from "../../shared/api.js";
import { call, useAgents, useSkills } from "../api.js";
import { activeFilterLabels, ListBar, NoMatch, PickMark, useList, type ListLabels, type ListRules } from "../components/ListTools.js";
import { tipProps } from "../components/Tooltip.js";
import { SidePanel, StripItem, StripMark } from "../components/SidePanel.js";
import { stripMarks } from "../strip-marks.js";
import { LoadFailed, UnreadableFiles, useUnreadableOf } from "../components/LoadState.js";
import { forgetDraft, readDraft, seedDraft, useDraftEdits, type EditRules } from "../drafts.js";
import { Welcome, WelcomeList, WelcomeRow } from "../components/Welcome.js";
import { Avatar, Button, Chip, Field, Input, Modal, Notice, SecretNote, Spinner, TextArea, Toggle } from "../components/ui.js";
import { matchesQuery, nameOrder, type ListSpec } from "../list-view.js";
import { deleteEach, useAction, useDeleted, useDeletedMany, useDropMissing, useNav, useToast, type Route } from "../state.js";
import { RestoredNote, SaveState, useAutosave, useSaveShortcut } from "./Agents.js";
import { shortcutKeys } from "../shortcuts.js";
import { Rich } from "../i18n/Rich.js";
import { useT, type Translator } from "../i18n/index.js";

const TEMPLATE = `## When
Use this when …

## Steps
1. …

## Verify
- …

## Ask first
- Anything that pushes, publishes, deletes, spends or sends.
`;

const NEW_SKILL_DRAFT = "skill:new";
/** Skills to start from when there are none: opened as a new skill, to change before it is created. */
const IDEAS = ["notes", "review", "bug"] as const;
type SkillIdea = (typeof IDEAS)[number];
const IDEA_NAME: Record<SkillIdea, string> = { notes: "release-notes", review: "code-review", bug: "bug-report" };

function ideaForm(t: Translator, id: SkillIdea): { name: string; description: string; body: string } {
  return { name: IDEA_NAME[id], description: t(`welcome.skills.idea.${id}.description`), body: t(`welcome.skills.idea.${id}.body`) };
}

/** What a skill's editor holds. */
type SkillFields = { name: string; description: string; body: string };

/** A new skill's form before anything is written in it. */
const BLANK_SKILL: SkillFields = { name: "", description: "", body: TEMPLATE };

/** Whether an unsaved new skill holds anything the person wrote: more than the outline, or an idea left as it was. */
function ownSkillDraft(t: Translator): boolean {
  const held = readDraft<Partial<SkillFields>>(NEW_SKILL_DRAFT);
  if (!held) return false;
  // Only what was changed is kept (see useDraftEdits): the rest is still the outline.
  const draft = { ...BLANK_SKILL, ...held };
  const same = (from: { name: string; description: string; body: string }) => draft.name === from.name && draft.description === from.description && draft.body === from.body;
  return !same(BLANK_SKILL) && !IDEAS.some((id) => same(ideaForm(t, id)));
}

type SkillFilter = "used" | "unused" | "undescribed";
type SkillSort = "name" | "agents";
const SKILL_LIST: ListSpec<SkillFilter, SkillSort> = { key: "skills", filters: ["used", "unused", "undescribed"], sorts: ["name", "agents"], defaultSort: "name" };

export function SkillsView({ route }: { route: Extract<Route, { view: "skills" }> }) {
  const t = useT();
  const { go } = useNav();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const skills = useSkills();
  const unreadableFiles = useUnreadableOf("skill").length;
  const agents = useAgents().data ?? [];
  const library = useLibrary().data;
  const syncReady = useSyncReady().ready;
  const list = skills.data ?? [];
  const [importing, setImporting] = useState(false);
  const creating = route.skillId === "new";
  const selected = list.find((skill) => skill.id === route.skillId) ?? null;
  // A list that couldn't be read says so, and isn't taken for "no skills" (nor drops the one asked for).
  const unreadable = skills.error !== null && skills.data === undefined;
  useDropMissing(skills.loaded && !unreadable, Boolean(route.skillId) && !creating && !selected, { view: "skills" });

  // ------------------------------------------------ search, filter, sort, select
  const usedBy = (skill: Skill) => agents.filter((agent) => agent.skills.includes(skill.id)).length;
  const collator = nameOrder(t.language);
  const rules: ListRules<Skill, SkillFilter, SkillSort> = {
    test: (filter, skill) => (filter === "used" ? usedBy(skill) > 0 : filter === "unused" ? usedBy(skill) === 0 : !skill.description.trim()),
    search: (query, skill) => matchesQuery(query, skill.name, skill.description),
    compare: (sort, a, b) => (sort === "agents" ? usedBy(b) - usedBy(a) : 0) || collator.compare(a.name, b.name),
  };
  const view = useList(SKILL_LIST, list, rules, (skill) => skill.id);
  const { selection } = view;
  const labels: ListLabels<SkillFilter, SkillSort> = {
    filters: { used: t("skills.filter.used"), unused: t("skills.filter.unused"), undescribed: t("common.noDescription") },
    sorts: { name: t("list.sort.name"), agents: t("skills.sort.agents") },
    sortChips: { name: t("list.sortShort.name"), agents: t("skills.sortShort.agents") },
  };
  // The open skill's editor: deleting it from the list stops it saving, or its next save would bring it back.
  const cancelEditorSave = useRef<() => void>(() => undefined);
  // Deleting is undone from the toast, so nothing asks first.
  const [deletePicked, deleting] = useAction(async () => {
    const picked = selection.picked;
    if (!picked.length) return;
    if (selected && picked.includes(selected)) cancelEditorSave.current();
    const { gone, deleted: undo, error } = await deleteEach(picked, (skill) => call("skills.delete", skill.id));
    if (selected && gone.includes(selected)) go({ view: "skills" });
    if (gone.length === 1) deleted(t("skills.deleted", { name: gone[0].name }), undo[0]);
    else deletedMany(t.count("skills.deletedMany", gone.length), undo);
    if (error) throw error;
    selection.setSelecting(false);
  }, t("skills.deleteFailed"));
  const pickedSync = selection.picked.length > 0 && selection.picked.every((skill) => library?.skills[skill.id]?.on);
  const [syncPicked, syncing] = useAction(async () => {
    for (const skill of selection.picked) if (Boolean(library?.skills[skill.id]?.on) === pickedSync) await call("sync.setSkill", skill.id, !pickedSync);
  }, t("library.setFailed"));

  const stripLetters = stripMarks(view.ordered.map((skill) => skill.name));
  const startNew = () => {
    // An idea looked at and left as it was isn't a draft worth coming back to.
    if (!ownSkillDraft(t)) forgetDraft(NEW_SKILL_DRAFT);
    go({ view: "skills", skillId: "new" });
  };
  const startFrom = (idea: SkillIdea) => {
    seedDraft(NEW_SKILL_DRAFT, ideaForm(t, idea));
    go({ view: "skills", skillId: "new" });
  };

  return (
    <div className="view split-list skills-view">
      <SidePanel
        id="skills"
        title={t("skills.title")}
        overview={{ icon: Sparkles, shown: !route.skillId, go: () => go({ view: "skills" }) }}
        actions={
          <>
            <Button size="sm" variant="ghost" icon={Download} tip={t("skills.importTip")} onClick={() => setImporting(true)}>
              {t("skills.import")}
            </Button>
            <Button size="sm" icon={Plus} onClick={startNew}>
              {t("common.new")}
            </Button>
          </>
        }
        strip={
          <>
            <StripItem label={t("skills.new")} onClick={startNew}>
              <Plus size={16} />
            </StripItem>
            {view.ordered.map((skill, index) => (
              <StripItem key={skill.id} label={skill.name} selected={skill.id === selected?.id} onClick={() => go({ view: "skills", skillId: skill.id })}>
                <StripMark mark={stripLetters[index]} />
              </StripItem>
            ))}
          </>
        }
      >
        <ListBar
          list={view}
          labels={labels}
          placeholder={t("skills.search")}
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
          <LoadFailed query={skills} />
          <UnreadableFiles kind="skill" reload={skills.reload} />
          {skills.loaded && !unreadable && !unreadableFiles && list.length === 0 && <div className="faint" style={{ padding: "12px 10px" }}>{t("skills.none")}</div>}
          {list.length > 0 && view.shown.length === 0 && <NoMatch hasQuery={view.hasQuery} filters={activeFilterLabels(view, labels)} onClear={view.clear} />}
          {view.shown.map((skill) => (
            <button
              key={skill.id}
              type="button"
              className="row"
              aria-current={(!selection.selecting && skill.id === selected?.id) || undefined}
              aria-pressed={selection.selecting ? selection.isPicked(skill.id) : undefined}
              onClick={() => (selection.selecting ? selection.toggle(skill.id) : go({ view: "skills", skillId: skill.id }))}
            >
              {selection.selecting ? <PickMark picked={selection.isPicked(skill.id)} /> : <Sparkles size={14} className="accent-text" style={{ flex: "none" }} />}
              <span className="vstack grow" style={{ gap: 0 }}>
                <span className="row-title truncate">{skill.name}</span>
                <span className="row-sub truncate">{skill.description || t("common.noDescription")}</span>
              </span>
              <SyncMark item={library?.skills[skill.id]} />
            </button>
          ))}
        </div>
      </SidePanel>
      {creating || selected ? (
        <SkillEditor key={selected?.id ?? "new"} skill={creating ? null : selected} cancelSave={cancelEditorSave} />
      ) : route.skillId || !skills.loaded || unreadable ? null : (
        <SkillsWelcome skills={list} agents={agents} onNew={startNew} onImport={() => setImporting(true)} onIdea={startFrom} />
      )}
      {importing && (
        <ImportSkillModal
          onClose={() => setImporting(false)}
          onImported={(imported) => {
            setImporting(false);
            go({ view: "skills", skillId: imported.id });
          }}
        />
      )}
    </div>
  );
}

/** Discover and import SKILL.md files from Claude Code, Gemini, Codex, .agents, workspaces or any picked file. */
function ImportSkillModal({ onClose, onImported }: { onClose: () => void; onImported: (skill: Skill) => void }) {
  const t = useT();
  const { push } = useToast();
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<ExternalSkillCandidate[] | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);

  const [discover, loading] = useAction(async () => {
    setCandidates(await call("skills.discoverExternal"));
  }, t("skills.importFailed"));
  useEffect(() => {
    void discover();
  }, [discover]);

  const [importFile] = useAction(async (filePath: string) => {
    setBusyPath(filePath);
    try {
      const saved = await call("skills.importExternal", filePath);
      push("success", t("skills.imported", { name: saved.name }));
      onImported(saved);
    } finally {
      setBusyPath(null);
    }
  }, t("skills.importFailed"));

  const [pickFile] = useAction(async () => {
    const picked = await call("files.viewerPick");
    if (picked) await importFile(picked);
  }, t("skills.importFailed"));

  const filtered = useMemo(() => {
    const list = candidates ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q),
    );
  }, [candidates, query]);

  return (
    <Modal
      title={t("skills.importTitle")}
      icon={Download}
      wide
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" icon={FolderOpen} onClick={() => void pickFile()}>
            {t("skills.importPickFile")}
          </Button>
          <span className="grow" />
          <Button variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
        </>
      }
    >
      <div className="vstack" style={{ gap: 10 }}>
        <span className="faint">{t("skills.importHint")}</span>
        <Input value={query} placeholder={t("skills.search")} onChange={(event) => setQuery(event.target.value)} />
        {loading && candidates === null ? (
          <div className="hstack faint" style={{ gap: 8, padding: "10px 0" }}>
            <Spinner />
            <span>{t("phone.loading")}</span>
          </div>
        ) : filtered.length === 0 ? (
          <Notice>{t("skills.importEmpty")}</Notice>
        ) : (
          <div className="vstack" style={{ gap: 6, maxHeight: 340, overflow: "auto" }}>
            {filtered.map((item) => (
              <div key={item.path} className="card hstack" style={{ padding: "8px 10px", gap: 10 }}>
                <Sparkles size={14} className="accent-text" style={{ flex: "none" }} />
                <div className="vstack grow" style={{ gap: 2, minWidth: 0 }}>
                  <div className="hstack wrap" style={{ gap: 6 }}>
                    <strong className="truncate">{item.name}</strong>
                    <Chip>{item.label}</Chip>
                  </div>
                  {item.description && <span className="faint truncate">{item.description}</span>}
                </div>
                <Button size="sm" variant="primary" icon={Download} busy={busyPath === item.path} onClick={() => void importFile(item.path)}>
                  {t("skills.import")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Skills with none of them open: the ones no agent has, the ones most agents have, or a few to start from when there are none. */
function SkillsWelcome({ skills, agents, onNew, onImport, onIdea }: { skills: Skill[]; agents: Agent[]; onNew: () => void; onImport: () => void; onIdea: (idea: SkillIdea) => void }) {
  const t = useT();
  const { go } = useNav();
  const collator = nameOrder(t.language);
  const byName = [...skills].sort((a, b) => collator.compare(a.name, b.name));
  const on = (skill: Skill) => agents.filter((agent) => agent.skills.includes(skill.id));
  const kept = ownSkillDraft(t);
  const open = (skill: Skill) => go({ view: "skills", skillId: skill.id });
  return (
    <Welcome
      icon={Sparkles}
      title={t("welcome.skills.title")}
      body={<Rich text={t("welcome.skills.body")} />}
      actions={
        <div className="hstack wrap" style={{ gap: 8 }}>
          <Button variant="primary" icon={Plus} onClick={onNew}>
            {kept ? t("welcome.continueDraft") : t("skills.write")}
          </Button>
          <Button icon={Download} onClick={onImport}>
            {t("skills.import")}
          </Button>
        </div>
      }
    >
      {skills.length === 0 && !kept && (
        <WelcomeList
          title={t("welcome.ideas")}
          items={IDEAS}
          row={(id) => <WelcomeRow key={id} icon={<Sparkles size={14} className="accent-text" />} title={IDEA_NAME[id]} meta={t(`welcome.skills.idea.${id}.description`)} onClick={() => onIdea(id)} />}
        />
      )}
      {/* With no agents, every skill is on none of them and saying so helps nobody. */}
      {agents.length > 0 && (
        <WelcomeList
          title={t("welcome.skills.unused")}
          items={byName.filter((skill) => on(skill).length === 0)}
          row={(skill) => <WelcomeRow key={skill.id} icon={<Sparkles size={14} className="accent-text" />} title={skill.name} meta={skill.description || t("common.noDescription")} onClick={() => open(skill)} />}
        />
      )}
      <WelcomeList
        title={t("welcome.skills.used")}
        items={byName.filter((skill) => on(skill).length > 0).sort((a, b) => on(b).length - on(a).length)}
        row={(skill) => <WelcomeRow key={skill.id} icon={<Sparkles size={14} className="accent-text" />} title={skill.name} meta={on(skill).map((agent) => agent.name).join(", ")} onClick={() => open(skill)} />}
      />
    </Welcome>
  );
}

/** Name and description count as changed the way the core keeps them (trimmed), so a stray space doesn't keep an autosave going. */
const SKILL_RULES: EditRules<SkillFields> = {
  name: (value, saved) => value.trim() !== saved,
  description: (value, saved) => value.trim() !== saved,
  body: (value, saved) => value.trim() !== saved,
};

/**
 * As `skills.save` takes it. A new skill sends everything; one that exists sends its name (the core
 * always asks for it) and, of the rest, only what was changed, so an edit made elsewhere meanwhile stays.
 */
export function skillInput(id: string | undefined, fields: SkillFields, changed: Partial<SkillFields>): SkillInput {
  if (!id) return { name: fields.name.trim(), description: fields.description, body: fields.body };
  return { ...changed, id, name: fields.name.trim() };
}

function SkillEditor({ skill, cancelSave }: { skill: Skill | null; cancelSave: { current: () => void } }) {
  const t = useT();
  const { go } = useNav();
  const { push } = useToast();
  const deleted = useDeleted();
  const agents = useAgents().data ?? [];
  // Only what is changed is held, over the skill as it is now (see useDraftEdits).
  const form = useDraftEdits<SkillFields>(skill ? `skill:${skill.id}` : NEW_SKILL_DRAFT, skill ? { name: skill.name, description: skill.description, body: skill.body } : BLANK_SKILL, SKILL_RULES);
  const { name, description, body } = form.fields;
  const setName = (next: string) => form.set({ name: next });
  const setDescription = (next: string) => form.set({ description: next });
  const setBody = (next: string) => form.set({ body: next });
  const dirty = !skill || form.dirty;
  // A change left from an earlier visit waits for Save: the skill may have changed since.
  const restored = Boolean(skill) && form.restored;

  const [save, saving] = useAction(async () => {
    const saved = await call("skills.save", skillInput(skill?.id, form.fields, form.changed));
    if (!skill) {
      push("success", t("skills.created"), t("skills.savedBody"));
      forgetDraft(NEW_SKILL_DRAFT);
      go({ view: "skills", skillId: saved.id });
    } else form.saved();
  }, t("skills.saveFailed"));
  // An existing skill saves itself as you edit; a new one is made by Create.
  const cancelAutosave = useAutosave(form.fields, Boolean(skill) && dirty, Boolean(name.trim()) && !saving && !restored, () => void save());
  cancelSave.current = cancelAutosave;
  useSaveShortcut(() => void save(), !skill && Boolean(name.trim()) && !saving);
  const [remove, removing] = useAction(async () => {
    if (!skill) return;
    cancelAutosave();
    const result = await call("skills.delete", skill.id);
    go({ view: "skills" });
    deleted(t("skills.deleted", { name: skill.name }), result);
  }, t("skills.deleteFailed"));
  const [duplicateSkill] = useAction(async () => {
    if (!skill) return;
    const saved = await call("skills.save", {
      name: t("common.copyName", { name: skill.name }),
      description: skill.description,
      body: skill.body,
    });
    go({ view: "skills", skillId: saved.id });
  }, t("skills.saveFailed"));
  const [exportSkill, exporting] = useAction(async () => {
    if (!skill) return;
    const folder = await call("app.pickFolder", t("skills.exportPickFolder"));
    if (!folder) return;
    const res = await call("skills.exportToFolder", skill.id, folder);
    push("success", t("skills.exported"), res.path);
  }, t("skills.exportFailed"));
  const assignments = useRef<HTMLDivElement>(null);
  const installed = skill ? agents.filter((agent) => agent.skills.includes(skill.id)).map((agent) => agent.name) : [];
  const [install] = useAction(async (agentId: string, on: boolean) => {
    if (!skill) return;
    const current = agents.filter((agent) => agent.skills.includes(skill.id)).map((agent) => agent.id);
    await call("skills.setAgents", skill.id, on ? [...current, agentId] : current.filter((id) => id !== agentId));
  }, t("skills.agentFailed"));

  return (
    <div className="main">
      <div className="page-head">
        <Sparkles size={17} className="accent-text" />
        <div className="vstack grow" style={{ gap: 2 }}>
          <h1 className="truncate">{skill ? skill.name : t("skills.new")}</h1>
          {skill && (
            <button className="skill-assignments hstack" type="button" {...tipProps(t("skills.savedBody"))} onClick={() => {
              assignments.current?.focus({ preventScroll: true });
              assignments.current?.scrollIntoView({ block: "start" });
            }}>
              <Users size={13} />
              <span className="truncate">
                {t("skills.installedOn")} · {installed.length}{installed.length ? ` · ${installed.join(", ")}` : ""}
              </span>
            </button>
          )}
        </div>
        {skill && (
          <>
            <Button size="sm" variant="ghost" icon={Copy} tip={t("common.duplicate")} onClick={() => void duplicateSkill()} />
            <Button size="sm" variant="ghost" icon={Upload} busy={exporting} tip={t("skills.exportTip")} onClick={() => void exportSkill()} />
            <Button size="sm" variant="ghost" icon={Trash2} busy={removing} onClick={() => void remove()} title={t("skills.delete")} />
          </>
        )}
        {skill ? (
          <SaveState dirty={dirty} saving={saving} />
        ) : (
          <Button variant="primary" icon={Save} busy={saving} disabled={!name.trim()} kbd={shortcutKeys("form.save")} tip={t("skills.create")} onClick={() => void save()}>
            {t("skills.create")}
          </Button>
        )}
      </div>
      <div className="page-body skill-page">
        {restored && (
          <div style={{ maxWidth: 1180, margin: "0 auto 14px" }}>
            <RestoredNote text={t("skills.restoredNote")} saving={saving} canSave={Boolean(name.trim()) && !saving} onSave={() => {
              form.keep();
              void save();
            }} onDiscard={form.discard} />
          </div>
        )}
        {/* The text on the left, who has it on the right; in a narrow window, who has it comes first. */}
        <div className={skill ? "skill-columns" : "vstack page-narrow"} style={skill ? undefined : { gap: 14 }}>
          <div className="form-grid skill-fields">
            <Field label={t("common.name")}>
              <Input autoFocus={!skill} value={name} placeholder="release-notes" onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label={t("skills.description")} hint={t("skills.descriptionHint")}>
              <Input value={description} placeholder={t("skills.descriptionPlaceholder")} onChange={(event) => setDescription(event.target.value)} />
            </Field>
          </div>
          <div className="vstack skill-text" style={{ gap: 10 }}>
            <Field label="SKILL.md" hint={t("skills.bodyHint")}>
              <TextArea code className="skill-body" value={body} onChange={(event) => setBody(event.target.value)} />
            </Field>
            <SecretNote />
          </div>
          {skill && (
            <aside className="skill-aside" aria-label={t("skills.installedOn")}>
              <LibraryConflicts kind="skill" id={skill.id} />
              <div className="vstack" style={{ gap: 8 }}>
                <div ref={assignments} className="section-title" tabIndex={-1}>
                  {t("skills.installedOn")}
                </div>
                {agents.length === 0 && <Notice>{t("agents.none")}</Notice>}
                <div className="skill-agents">
                  {agents.map((agent) => (
                    <div key={agent.id} className="skill-agent">
                      <Avatar name={agent.name} />
                      <Toggle label={agent.name} checked={agent.skills.includes(skill.id)} onChange={(on) => void install(agent.id, on)} />
                    </div>
                  ))}
                </div>
                {agents.length > 0 && <p className="faint skill-aside-note">{t("skills.savedBody")}</p>}
              </div>
              <SyncSwitch kind="skill" id={skill.id} compact />
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
