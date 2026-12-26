// @ts-check
// A plan's card in the Orchestrator's conversation: its steps, fixed on the card before Go, then
// Go or Cancel, and what each step did.

import { post, refresh, withBusy } from "./api.js";
import { glyph } from "./art.js";
import { el } from "./dom.js";
import { engineLabel } from "./maestro.js";
import { openSession } from "./session.js";
import { parts, state } from "./state.js";
import { t, tCount } from "./words.js";

/** @typedef {import("./state.js").PhoneOrchestrator} PhoneOrchestrator */
/** @typedef {import("./state.js").PhoneTurn} PhoneTurn */
/** @typedef {import("./state.js").PhoneStep} PhoneStep */
/** A step's fields as the phone changes them (StepPatch in src/core/companion-http.ts). @typedef {Record<string, string>} StepPatch */
/** @typedef {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} Field */

/** A step's changes on their way to the computer, by step id, so a poll in between doesn't put the old words back. @type {Map<string, StepPatch>} */
export const pendingSteps = new Map();
/** Step changes go one after another, and Go waits for them. @type {Promise<unknown>} */
let stepQueue = Promise.resolve();
/** Changes on their way to the computer, each until it has answered. Go waits for all of them, and stops if one was refused. @type {Set<Promise<unknown>>} */
const stepSends = new Set();

/** @type {Record<string, string>} */
const ISSUE_KEYS = {
  workspace: "orch.issue.workspace",
  engine: "orch.issue.engine",
  engineMissing: "orch.issue.engineMissing",
  target: "orch.issue.target",
  prompt: "orch.issue.prompt",
  effort: "orch.issue.effort",
  folder: "orch.issue.folder",
  copy: "orch.issue.copy",
  schedule: "orch.issue.schedule",
  name: "orch.issue.name",
  reminder: "orch.issue.reminder",
  message: "orch.issue.message",
};
/** The word for each kind of step that isn't a start (which shows its CLI and workspace instead). @type {Record<string, string>} */
const KIND_KEYS = { tell: "orch.tell", stop: "orch.close", show: "orch.show", read: "orch.read", apply: "orch.applyStep", discard: "orch.discard" };

/** A reminder's time as the phone writes times. @param {string | undefined} schedule */
function reminderWhen(schedule) {
  const at = new Date(schedule || "");
  return Number.isNaN(at.getTime()) ? schedule || "" : at.toLocaleString(document.documentElement.lang || undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Human-readable names for a list of live ptyIds or planned `new:<stepId>` starts.
 * @param {readonly string[]} ids
 * @param {PhoneTurn} turn
 */
function plannedOrRunningNames(ids, turn) {
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  return ids
    .map((id) => {
      if (id.startsWith(PLANNED_PREFIX)) {
        const start = (turn.steps || []).find((item) => PLANNED_PREFIX + item.id === id);
        if (start) {
          const who = engineLabel(start.engineId) || start.asked || start.name || "";
          const ws = start.workspaceId ? workspaceName(turn, start) : "";
          return t("orch.planned", { name: [who, ws].filter(Boolean).join(" · ") });
        }
      }
      return orch.running.find((item) => item.ptyId === id)?.label || "";
    })
    .filter(Boolean)
    .join(", ");
}

/**
 * Which CLIs a watch step is about, until when, and what it lets Viby do: read before Go, as on the desktop (watchStepText).
 * @param {PhoneStep} step
 * @param {PhoneTurn} turn
 */
function watchText(step, turn) {
  if (step.action === "stop") return "";
  const allowMatch = /\ballow(?:ed)?["']?\s*[=:]\s*([^=:;}\]]*)/i.exec(step.options || "");
  const allowed = allowMatch ? (allowMatch[1].toLowerCase().match(/[a-z]+/g) || []).filter((extra) => extra && extra !== "none") : null;
  const may = allowed && `${t("watch.ui.may")}: ${allowed.map((extra) => t(`watch.ui.may.${extra}`)).join(", ") || t("watch.ui.nothing")}`;
  const targets = step.asked || step.summary || plannedOrRunningNames(step.agents || [], turn);
  return [targets, step.schedule ? t("watch.ui.until", { time: reminderWhen(step.schedule) }) : "", may].filter(Boolean).join(" · ");
}

/**
 * What a copy-setup step changes (copySetupChange in src/shared/copy-setup.ts), line by line, so
 * Go is pressed knowing the command every new copy runs and what it brings along. While the plan
 * can still be changed the command is in the box below instead.
 * @param {NonNullable<PhoneStep["copySetup"]>} change
 * @param {boolean} withCommand
 */
function copySetupLines(change, withCommand) {
  /** @param {string[]} items */
  const list = (items) => (items.length ? items.join("  ") : t("orch.copyNone"));
  /** @type {Array<[string, string, boolean]>} */
  const rows = [];
  if (change.files !== undefined) rows.push([t("orch.copyFiles"), change.files === null ? t("orch.copyFilesDefault") : list(change.files), Boolean(change.files?.length)]);
  if (change.folders !== undefined) rows.push([t("orch.copyFolders"), list(change.folders), change.folders.length > 0]);
  if (change.worktreeInclude !== undefined) rows.push([t("orch.copyInclude"), change.worktreeInclude ? t("orch.copyIncludeOn") : t("orch.copyIncludeOff"), false]);
  if (withCommand && change.command !== undefined) rows.push([t("orch.copyCommand"), change.command || t("orch.copyRemoved"), Boolean(change.command)]);
  return el("dl", { class: "orch-copy-setup" }, ...rows.map(([label, value, code]) => el("div", {}, el("dt", {}, label), el("dd", code ? { class: "mono" } : {}, value))));
}

/**
 * What a settings step saves (settingsStepDetails in src/shared/orchestrator-settings.ts), line by
 * line: a CLI's arguments, a command, a path, each whole and with what it replaces, so Go is
 * pressed knowing what it approves.
 * @param {NonNullable<PhoneStep["details"]>} details
 */
function settingsDetailLines(details) {
  return el(
    "dl",
    { class: "orch-copy-setup" },
    ...details.map((line) =>
      el(
        "div",
        {},
        el("dt", {}, t(`orch.detail.${line.kind}`)),
        el(
          "dd",
          line.value ? { class: "mono" } : {},
          line.value || t("orch.detail.none"),
          line.was !== undefined ? el("span", { class: "orch-detail-was" }, t("orch.detail.was", { value: line.was || t("orch.detail.none") })) : null,
        ),
      ),
    ),
  );
}

/**
 * What a non-start step will do, matching `otherStepKey` in src/ui/views/Orchestrator.tsx.
 * @param {PhoneStep} step
 */
function otherStepKey(step) {
  const act = (step.action || "").trim().toLowerCase();
  if (step.kind === "lookup") return "orch.lookup";
  if (step.kind === "web") return act === "fetch" ? "orch.webFetch" : "orch.webSearch";
  if (step.kind === "inspect") return "orch.inspect";
  if (step.kind === "shell") return "orch.shell";
  if (step.kind === "command") return "orch.command";
  if (step.kind === "adopt") return "orch.adopt";
  if (step.kind === "verify") return "orch.verify";
  if (step.kind === "computer") return "orch.computer";
  if (step.kind === "memory") return act === "clear" ? "orch.memoryClear" : act === "set" ? "orch.memorySet" : "orch.memoryAppend";
  if (step.kind === "reminder") return act === "edit" ? "orch.reminderEdit" : act === "snooze" ? "orch.reminderSnooze" : act === "done" ? "orch.reminderDone" : act === "delete" ? "orch.reminderDelete" : "orch.reminderNew";
  if (step.kind === "key") return "orch.key";
  if (step.kind === "workbench") return "orch.workbench";
  if (step.kind === "settings") return "orch.settings";
  if (step.kind === "workspace") {
    if (act === "rename") return "orch.workspaceRename";
    if (act === "remove") return "orch.workspaceRemove";
    if (act === "move") return "orch.workspaceMove";
    if (act === "copy-setup") return "orch.workspaceCopySetup";
    if (act === "mute") return "orch.workspaceMute";
    if (act === "unmute") return "orch.workspaceUnmute";
    if (act === "open-branch") return "orch.workspaceBranch";
    if (act.startsWith("category-")) return "orch.workspaceCategory";
    return "orch.makeWorkspace";
  }
  if (step.kind === "agent") {
    if (act === "create") return "orch.agentNew";
    if (act === "delete") return "orch.agentDelete";
    if (act === "drop-proposal") return "orch.agentDropProposal";
    if (act.startsWith("memory-")) return "orch.agentMemory";
    return "orch.agentEdit";
  }
  if (step.kind === "skill") {
    if (act === "create") return "orch.skillNew";
    if (act === "delete") return "orch.skillDelete";
    return "orch.skillEdit";
  }
  if (step.kind === "chat") {
    if (act === "create") return "orch.chatNew";
    if (act === "send") return "orch.chatSend";
    if (act === "delete") return "orch.chatDelete";
    return "orch.chat";
  }
  if (step.kind === "run") return act === "tidy" ? "orch.runTidy" : act === "restore" ? "orch.runRestore" : "orch.run";
  if (step.kind === "talk") {
    if (act === "auto-reply") return "orch.crew.auto";
    if (act === "stop-auto-reply") return "orch.crew.pause";
    if (act === "draft") return "orch.crew.draft";
    if (act === "dismiss") return "orch.crew.dismiss";
    if (act === "answer") return "orch.answer";
    if (act === "edit") return "orch.messageEdit";
    if (act === "withdraw") return "orch.messageBack";
    if (act === "go-on") return "orch.messageGo";
    return "orch.talk";
  }
  if (step.kind === "watch") return act === "stop" ? "orch.watchStop" : act === "change" ? "watch.ui.changeTitle" : "watch.ui.keep";
  if (step.kind === "task") {
    if (act === "edit") return "orch.taskEdit";
    if (act === "delete") return "orch.taskDelete";
    if (act === "status") return "orch.taskStatus";
    if (act === "stop") return "orch.taskStop";
    if (act === "continue") return "orch.taskContinue";
    if (act === "handoff") return "orch.taskHandoff";
    if (act === "say") return "orch.tell";
    if (act === "apply") return "orch.applyStep";
    if (act === "discard") return "orch.discard";
    return act === "create" || act === "create-run" || (!act && Boolean(step.name)) ? "orch.taskNew" : "orch.taskRun";
  }
  if (act === "apply") return "orch.applyStep";
  if (act === "discard") return "orch.discard";
  if (act === "create") return "orch.routineNew";
  if (act === "edit") return "orch.routineEdit";
  if (act === "delete") return "orch.routineDelete";
  const promptAct = step.prompt.trim().toLowerCase();
  return act === "enable" || promptAct === "enable" ? "orch.routineOn" : act === "disable" || promptAct === "disable" ? "orch.routineOff" : "orch.routineRun";
}

/**
 * It answers a question a CLI has open.
 * @param {PhoneStep} step
 */
const isAnswer = (step) => step.kind === "talk" && step.action === "answer";

/**
 * What stands in a step's way, in its own words.
 * @param {PhoneStep} step
 * @param {string} issue
 */
function issueKey(step, issue) {
  if (step.kind === "routine" && issue === "target") return "orch.issue.routine";
  if (step.kind === "routine" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "task" && issue === "target") return "orch.issue.task";
  if (step.kind === "task" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "agent" && issue === "target") return "orch.issue.agent";
  if (step.kind === "skill" && issue === "target") return "orch.issue.skill";
  if (step.kind === "skill" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "chat" && issue === "target") return "orch.issue.chat";
  if (step.kind === "run" && issue === "target") return "orch.issue.run";
  if (step.kind === "run" && issue === "engine") return "orch.issue.agent";
  if (step.kind === "show" && issue === "workspace") return "orch.issue.show";
  // A setting Viby won't change says why (the step's `asked`), not "say what it should do".
  if (step.kind === "settings" && issue === "prompt") return "orch.issue.setting";
  if ((step.kind === "reminder" || step.kind === "watch") && issue === "schedule") return "orch.issue.reminderTime";
  return ISSUE_KEYS[issue] || "orch.fixFirst";
}
/** A plan's own new workspace, as later steps in it name it until it is made. */
const PLANNED_PREFIX = "new:";
/** @type {Record<string, string>} */
const PLAN_TONE = { waiting: "waiting", running: "working", done: "done", cancelled: "done", replaced: "done" };

/** @param {PhoneTurn} turn */
export function planCard(turn) {
  const steps = turn.steps || [];
  const plan = turn.plan || "done";
  const waiting = plan === "waiting";
  const blocked = waiting ? steps.filter((step) => step.issue).length : 0;
  const card = el(
    "div",
    // A box keeps the focus until the tap on a button is done: the page would move under the finger as the keyboard goes.
    { class: `orch-plan state-${plan}`, onmousedown: (event) => void (/** @type {Element} */ (event.target).closest("button") && event.preventDefault()) },
    el("div", { class: "orch-plan-head" }, el("span", { class: `chip ${PLAN_TONE[plan] || "done"}` }, t(`orch.plan.${plan}`)), el("span", { class: "small faint" }, tCount("orch.steps", steps.length))),
    steps.map((step) => stepNode(turn, step, waiting)),
  );
  if (waiting) {
    const note = blocked > 0 && blocked < steps.length ? tCount("orch.skipNote", blocked) : blocked === steps.length ? t("orch.fixFirst") : "";
    card.append(
      el(
        "div",
        { class: "orch-plan-foot" },
        el("span", { class: "small faint grow" }, note),
        el("button", { class: "ghost", type: "button", "data-act": "cancel", disabled: state.busy, onclick: () => void cancelPlan(turn, card) }, t("common.cancel")),
        el("button", { class: "btn", type: "button", "data-act": "go", "data-off": blocked === steps.length ? "1" : "0", disabled: state.busy || blocked === steps.length, onclick: () => void goPlan(turn, card) }, t("orch.go")),
      ),
    );
  }
  return card;
}

/**
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {boolean} editable
 */
function stepNode(turn, step, editable) {
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  const pending = pendingSteps.get(step.id) || {};
  /** @param {string} key */
  const value = (key) => (key in pending ? pending[key] : /** @type {Record<string, any>} */ (step)[key]);
  const icon =
    step.state === "running"
      ? el("span", { class: "px working", "aria-hidden": "true" })
      : glyph(step.state === "done" ? "done" : step.state === "failed" ? "failed" : step.kind);
  const main = el("div", { class: "orch-step-main" });
  if (step.kind === "workspace" && (!step.action || step.action === "create")) {
    main.append(
      editable
        ? el("div", { class: "orch-step-line" }, el("strong", {}, t("orch.makeWorkspace")), textField(turn, step, "name", value("name") || "", t("orch.workspaceName")))
        : el("div", { class: "orch-step-line" }, el("strong", {}, t("orch.makeWorkspace")), el("span", {}, step.name || ""), step.git ? el("span", { class: "chip done" }, t("orch.gitInit")) : null),
      editable ? textField(turn, step, "folder", value("folder") || "", t("orch.folder")) : el("span", { class: "small faint orch-folder" }, step.folder || ""),
    );
  } else if (step.kind === "start") {
    if (editable) {
      main.append(el("div", { class: "orch-step-line" }, enginePick(turn, step, value("engineId")), workspacePick(turn, step, value("workspaceId"))), branchField(turn, step, value("branch")));
    } else {
      main.append(
        el(
          "div",
          { class: "orch-step-line" },
          el("strong", {}, engineLabel(step.engineId)),
          el("span", { class: "faint" }, "·"),
          el("span", {}, workspaceName(turn, step)),
          step.branch ? el("span", { class: "orch-branch-text" }, glyph("branch"), step.branch) : el("span", { class: "faint" }, t("orch.inPlace")),
        ),
      );
    }
    // Model, effort, mode, orchestrator, swarm, and auto-reply launch options show cleanly on the phone card.
    const autoReplyOn = Boolean(step.autoReply) || /\bautoReply\s*[=:]\s*(?:on|true|1|yes)\b/i.test(step.options || "");
    const options = [
      step.model,
      step.effort ? t("orch.effortIs", { effort: step.effort }) : "",
      step.cliMode || "",
      step.agyOrchestrator?.enabled ? "Orchestrator" : "",
      step.swarm ? t("orch.swarm") : "",
      autoReplyOn ? t("orch.crew.auto") : "",
    ].filter(Boolean);
    if (options.length) main.append(el("span", { class: "small faint" }, options.join(" · ")));
    if (editable && step.branch && step.dirty) main.append(el("span", { class: "orch-warn" }, tCount("orch.dirty", step.dirty, { workspace: workspaceName(turn, step) })));
  } else if (step.kind === "apply" || step.kind === "discard") {
    const copy = orch.copies?.find((item) => item.id === step.target);
    main.append(el("div", { class: "orch-step-line" }, el("strong", {}, t(KIND_KEYS[step.kind])), el("span", { class: "orch-target" }, copy?.name || step.asked || t("orch.copyGone"))));
  } else if (step.kind === "verify") {
    main.append(el("div", { class: "orch-step-line" }, el("strong", {}, t("orch.verify")), editable ? workspacePick(turn, step, value("workspaceId")) : el("span", { class: "orch-target" }, workspaceName(turn, step))));
  } else if (
    step.kind === "workspace" ||
    step.kind === "lookup" ||
    step.kind === "web" ||
    step.kind === "inspect" ||
    step.kind === "shell" ||
    step.kind === "command" ||
    step.kind === "adopt" ||
    step.kind === "key" ||
    step.kind === "workbench" ||
    step.kind === "settings" ||
    step.kind === "task" ||
    step.kind === "routine" ||
    step.kind === "agent" ||
    step.kind === "skill" ||
    step.kind === "chat" ||
    step.kind === "run" ||
    step.kind === "talk" ||
    step.kind === "memory" ||
    step.kind === "reminder" ||
    step.kind === "watch" ||
    step.kind === "computer"
  ) {
    // A key step says which key goes in, not only where: "yes" and Ctrl+C read the same otherwise.
    const what =
      step.kind === "task" && step.name && step.action !== "edit"
        ? [step.name, step.asked].filter(Boolean).join(" · ")
        : step.kind === "key"
          ? [step.prompt, step.asked].filter(Boolean).join(" · ")
          : step.kind === "reminder"
            ? [step.asked || (editable ? "" : step.prompt), reminderWhen(step.schedule)].filter(Boolean).join(" · ")
            : step.kind === "watch"
              ? watchText(step, turn)
              : step.kind === "talk"
                ? step.summary || step.asked || (step.agents?.length ? plannedOrRunningNames(step.agents, turn) : "") || step.prompt
                : step.asked || step.name || step.prompt;
    main.append(el("div", { class: "orch-step-line" }, el("strong", {}, t(otherStepKey(step))), el("span", { class: "orch-target" }, what)));
    if (step.copySetup) main.append(copySetupLines(step.copySetup, !editable));
    if (step.details?.length) main.append(settingsDetailLines(step.details));
    // It goes out in the person's name: Go is pressed knowing what was asked.
    if (step.question) main.append(el("span", { class: "orch-asked" }, step.question));
  } else {
    const target = orch.running.find((item) => item.ptyId === step.target);
    const plannedTarget = !target && step.target?.startsWith(PLANNED_PREFIX) ? plannedOrRunningNames([step.target], turn) : "";
    const kindKey = /** @type {Record<string, string>} */ (KIND_KEYS)[step.kind] || "orch.close";
    main.append(el("div", { class: "orch-step-line" }, el("strong", {}, t(kindKey)), el("span", { class: "orch-target" }, target?.label || plannedTarget || step.asked || t("orch.gone")), step.kind === "tell" && /\bwhen\s*=\s*free\b/i.test(step.options || "") ? el("span", { class: "small faint" }, t("orch.whenFree")) : null));
  }
  // Show prompt editor for steps carrying an instruction, brief, body, or message.
  const hasPrompt =
    (editable && Boolean(step.copySetup)) ||
    step.kind === "start" ||
    step.kind === "tell" ||
    isAnswer(step) ||
    (step.kind === "talk" && step.action === "edit") ||
    (step.kind === "watch" && step.action !== "stop") ||
    step.kind === "shell" ||
    step.kind === "verify" ||
    (step.kind === "memory" && step.action !== "clear") ||
    (step.kind === "reminder" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "task" && Boolean(step.name || step.action === "create" || step.action === "create-run" || step.action === "edit" || step.action === "continue" || step.action === "say")) ||
    (step.kind === "routine" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "agent" && (step.action === "create" || step.action === "edit" || step.action === "memory-set" || step.action === "memory-append")) ||
    (step.kind === "skill" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "chat" && (step.action === "create" || step.action === "send"));
  if (hasPrompt) {
    if (editable) main.append(promptField(turn, step, value("prompt")));
    else if (step.prompt) main.append(el("span", { class: "orch-prompt-text" }, step.prompt));
  }
  if (step.result) main.append(el("span", { class: "orch-warn" }, step.result));
  if (step.reply) main.append(el("div", { class: "orch-reply" }, step.reply));
  if (step.issue) main.append(el("span", { class: "orch-issue" }, t(issueKey(step, step.issue), { asked: step.asked || "?" })));
  if (step.state === "failed" && step.error) main.append(el("span", { class: "orch-error" }, step.error));
  if (step.state === "skipped") main.append(el("span", { class: "small faint" }, t("orch.skipped")));
  if (step.state === "done" && step.kind === "start" && step.ptyId) {
    main.append(
      el(
        "div",
        { class: "orch-step-actions" },
        el(
          "button",
          { class: "ghost small-btn", type: "button", "data-act": "open", "data-off": step.live ? "0" : "1", disabled: state.busy || !step.live, onclick: () => openSession({ ptyId: /** @type {string} */ (step.ptyId), runId: step.runId || "" }) },
          t("phone.orchOpen"),
        ),
      ),
    );
  }
  const remove = editable
    ? el("button", { class: "ghost orch-step-x", type: "button", "data-act": "remove", "aria-label": t("orch.removeStep"), title: t("orch.removeStep"), disabled: state.busy, onclick: () => void removeStep(turn, step) }, glyph("remove"))
    : null;
  return el("div", { class: `orch-step step-${step.state}${step.issue ? " has-issue" : ""}`, "data-step": step.id }, el("span", { class: "orch-step-icon" }, icon), main, remove);
}

/**
 * Every CLI, the ones not on the computer's PATH greyed out (EnginePick on the desktop).
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {string} value
 */
function enginePick(turn, step, value) {
  const engines = /** @type {PhoneOrchestrator} */ (state.orch).engines;
  const select = el(
    "select",
    { "aria-label": t("orch.engine"), "data-field": "engineId" },
    engines.some((engine) => engine.id === value) ? null : el("option", { value: "" }, t("orch.pickEngine")),
    engines.map((engine) => el("option", { value: engine.id, disabled: !engine.available && engine.id !== value }, `${engine.label}${engine.available ? "" : ` ${t("common.notOnPath")}`}`)),
  );
  select.value = value;
  select.addEventListener("change", () => editStep(turn, step, { engineId: select.value }));
  return select;
}

/**
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {string} value
 */
function workspacePick(turn, step, value) {
  const workspaces = /** @type {PhoneOrchestrator} */ (state.orch).workspaces;
  // The plan's own new workspaces, while their steps can still run.
  const planned = (turn.steps || []).filter((item) => item.kind === "workspace" && item.state !== "failed" && item.state !== "skipped");
  const known = workspaces.some((item) => item.id === value) || planned.some((item) => PLANNED_PREFIX + item.id === value);
  const select = el(
    "select",
    { "aria-label": t("orch.workspace"), "data-field": "workspaceId" },
    known ? null : el("option", { value: "" }, t("orch.pickWorkspace")),
    planned.map((item) => el("option", { value: PLANNED_PREFIX + item.id }, t("orch.planned", { name: item.name || "" }))),
    workspaces.map((item) => el("option", { value: item.id }, item.name)),
  );
  select.value = value;
  select.addEventListener("change", () => editStep(turn, step, { workspaceId: select.value }));
  return select;
}

/**
 * Where a start step works: a workspace on the computer, or one its plan makes first.
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 */
function workspaceName(turn, step) {
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  const known = orch.workspaces.find((item) => item.id === step.workspaceId)?.name;
  if (known) return known;
  const planned = (turn.steps || []).find((item) => PLANNED_PREFIX + item.id === step.workspaceId);
  return planned ? t("orch.planned", { name: planned.name || "" }) : step.asked;
}

/**
 * A new workspace's name or folder, sent once the box is left.
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {"name" | "folder"} key
 * @param {string} value
 * @param {string} label
 */
function textField(turn, step, key, value, label) {
  const input = el("input", { class: "orch-branch-input", "data-field": key, autocapitalize: "off", autocorrect: "off", spellcheck: "false", placeholder: label, "aria-label": label });
  input.value = value;
  input.addEventListener("keydown", (event) => {
    // An Enter that only picks the word an input method offered (Japanese, Chinese) leaves the box open, as on the desktop's card.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      input.blur();
    }
  });
  input.addEventListener("blur", () => {
    const next = input.value.trim();
    if (next !== currentStep(step, key)) editStep(turn, step, { [key]: next });
  });
  return el("label", { class: "orch-branch" }, input);
}

/**
 * The new branch, in its own copy of the workspace. Empty: no copy (a folder that isn't a git repository).
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {string} value
 */
function branchField(turn, step, value) {
  const input = el("input", { class: "orch-branch-input", "data-field": "branch", autocapitalize: "off", autocorrect: "off", spellcheck: "false", placeholder: t("orch.noBranch"), "aria-label": t("orch.branch") });
  input.value = value;
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      input.blur();
    }
  });
  input.addEventListener("blur", () => {
    const next = input.value.trim();
    if (next !== currentStep(step, "branch")) editStep(turn, step, { branch: next });
  });
  return el("label", { class: "orch-branch", title: t("orch.branchTip") }, glyph("branch"), input);
}

/**
 * What it is asked to do, as tall as its words (up to a point), so the whole instruction reads before Go.
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {string} value
 */
function promptField(turn, step, value) {
  // A copy-setup step's prompt is the setup command every new copy runs.
  const command = Boolean(step.copySetup);
  const box = el("textarea", {
    class: command ? "orch-prompt mono" : "orch-prompt",
    "data-field": "prompt",
    "aria-label": t(command ? "orch.copyCommand" : isAnswer(step) ? "orch.answer" : step.kind === "watch" ? "watch.ui.goal" : step.kind === "talk" ? "orch.messageNew" : "orch.prompt"),
    placeholder: command ? t("orch.copyCommandUnchanged") : null,
  });
  box.value = value;
  box.addEventListener("input", () => sizePrompt(box));
  box.addEventListener("blur", () => {
    if (box.value !== currentStep(step, "prompt")) editStep(turn, step, { prompt: box.value });
  });
  return box;
}

/** @param {HTMLTextAreaElement} box */
export function sizePrompt(box) {
  box.style.height = "0px";
  box.style.height = `${Math.min(240, Math.max(44, box.scrollHeight + 2))}px`;
}

/** @param {HTMLElement} node */
export function sizePrompts(node) {
  for (const box of /** @type {NodeListOf<HTMLTextAreaElement>} */ (node.querySelectorAll("textarea.orch-prompt"))) sizePrompt(box);
}

/**
 * A step's field as the computer will have it once the changes on their way have landed.
 * @param {PhoneStep} step
 * @param {string} key
 */
function currentStep(step, key) {
  const pending = pendingSteps.get(step.id);
  if (pending && key in pending) return pending[key];
  for (const turn of state.orch?.turns || []) {
    const found = turn.steps?.find((item) => item.id === step.id);
    if (found) return /** @type {Record<string, any>} */ (found)[key];
  }
  return /** @type {Record<string, any>} */ (step)[key];
}

/**
 * A change made on the card before Go, sent at once. A poll before it lands shows it too.
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 * @param {StepPatch} patch
 */
function editStep(turn, step, patch) {
  const pending = { ...(pendingSteps.get(step.id) || {}), ...patch };
  pendingSteps.set(step.id, pending);
  const sent = stepQueue.then(() => post("/api/orchestrator/step", { turnId: turn.id, stepId: step.id, patch }));
  stepQueue = sent.then(
    () => undefined,
    () => undefined,
  );
  stepSends.add(sent);
  sent
    .catch((err) => {
      state.actionError = err.message;
    })
    .finally(() => {
      stepSends.delete(sent);
      if (pendingSteps.get(step.id) === pending) pendingSteps.delete(step.id);
      void refresh();
    });
  return sent;
}

/**
 * Whatever is typed on the card and not sent yet: iOS doesn't always take the focus off a box when Go is tapped.
 * Returns the changes it sent.
 * @param {PhoneTurn} turn
 * @param {HTMLElement} card
 * @returns {Promise<unknown>[]}
 */
function flushStepEdits(turn, card) {
  /** @type {Promise<unknown>[]} */
  const sent = [];
  for (const step of turn.steps || []) {
    const row = [.../** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll("[data-step]"))].find((node) => node.dataset.step === step.id);
    if (!row) continue;
    /** @type {StepPatch} */
    const patch = {};
    for (const field of /** @type {NodeListOf<Field>} */ (row.querySelectorAll("[data-field]"))) {
      const key = /** @type {string} */ (field.dataset.field);
      const next = key === "branch" || key === "name" || key === "folder" ? field.value.trim() : field.value;
      if (next !== currentStep(step, key)) patch[key] = next;
    }
    if (Object.keys(patch).length) sent.push(editStep(turn, step, patch));
  }
  return sent;
}

/**
 * Done with the card: what was typed on it is sent, and the box lets go so the card can show what happens next.
 * @param {PhoneTurn} turn
 * @param {HTMLElement} card
 */
function leaveCard(turn, card) {
  flushStepEdits(turn, card);
  if (card.contains(document.activeElement)) /** @type {HTMLElement} */ (document.activeElement).blur();
}

/**
 * @param {PhoneTurn} turn
 * @param {HTMLElement} card
 */
async function goPlan(turn, card) {
  // Every change still on its way, this card's last ones included (the blur above sends them too, and
  // stepSends counts each once). One the computer refused or never got stops Go: the CLI would start
  // with what the card said before, and the banner says why.
  leaveCard(turn, card);
  const waiting = [...stepSends];
  parts.stickTurns = true;
  await withBusy(async () => {
    await Promise.all(waiting);
    await post("/api/orchestrator/go", { turnId: turn.id });
    return true;
  });
}

/**
 * @param {PhoneTurn} turn
 * @param {HTMLElement} card
 */
function cancelPlan(turn, card) {
  if (card.contains(document.activeElement)) /** @type {HTMLElement} */ (document.activeElement).blur();
  return withBusy(() => post("/api/orchestrator/cancel", { turnId: turn.id }));
}

/**
 * @param {PhoneTurn} turn
 * @param {PhoneStep} step
 */
function removeStep(turn, step) {
  if (document.activeElement?.closest?.(".orch-plan")) /** @type {HTMLElement} */ (document.activeElement).blur();
  return withBusy(() => post("/api/orchestrator/remove", { turnId: turn.id, stepId: step.id }));
}
