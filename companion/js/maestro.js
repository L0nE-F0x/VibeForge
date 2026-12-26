// @ts-check
// The desktop's Orchestrator view on the phone (src/ui/views/Orchestrator.tsx): the same
// conversation, plan cards and Running list, read from and sent to the computer. The planning CLI
// runs there; the page only shows what it said and passes on what the person says and taps.

import { call, post, withBusy } from "./api.js";
import { brandMark } from "./art.js";
import { confirmDialog, editingIn, el, sheet } from "./dom.js";
import { callButton, paintCallButton } from "./call.js";
import { micParts, paintMic } from "./mic.js";
import { icon } from "./nav.js";
import { setView, update } from "./pages.js";
import { pendingSteps, planCard, sizePrompt, sizePrompts } from "./plan-card.js";
import { paintScreenButton, screenButton } from "./screen.js";
import { openSession } from "./session.js";
import { parts, state } from "./state.js";
import { clock, doingText, stateLabel, t, tCount, words } from "./words.js";

/** @typedef {import("./state.js").PhoneOrchestrator} PhoneOrchestrator */
/** @typedef {import("./state.js").PhoneTurn} PhoneTurn */
/** @typedef {import("./state.js").PhoneNote} PhoneNote */
/** @typedef {import("./state.js").PhoneRunning} PhoneRunning */
/** @typedef {import("./state.js").ThreadSummary} ThreadSummary */
/** @typedef {import("./state.js").OrchCheck} OrchCheck */

const MAX_ORCH_IMAGES = 4;
const MAX_ORCH_IMAGE_BYTES = 10 * 1024 * 1024;
/** A reply to a CLI's question, as long as the computer takes one. */
const MAX_ANSWER = 1200;

/** @param {string | null | undefined} id */
export function engineLabel(id) {
  return state.orch?.engines.find((engine) => engine.id === id)?.label || id || "";
}

export function maestroPage() {
  parts.orchTurns = new Map();
  parts.orchTurnsKey = null;
  parts.planner = el("select", { class: "orch-planner", "aria-label": t("orch.planner"), onchange: () => void saveOrch({ engine: parts.planner.value }) });
  parts.plannerKey = null;
  // How much Viby asks, each with what it means: the three are told apart by the sentence, not the name.
  parts.modes = ["plan", "go", "never"].map((mode) =>
    el(
      "button",
      { class: "orch-mode", type: "button", "data-mode": mode, "aria-pressed": "false", onclick: () => void saveOrch({ mode }) },
      el("span", { class: "orch-mode-name" }, t(`orch.mode.${mode}`)),
      el("span", { class: "small muted" }, t(`orch.mode.${mode}Hint`)),
    ),
  );
  parts.threadsOpen = el(
    "button",
    {
      class: "icon-btn",
      type: "button",
      "aria-label": t("orch.threads"),
      title: t("orch.threads"),
      onclick: () => {
        paintThreads();
        parts.threadsSheet.open();
      },
    },
    icon("history", 18),
  );
  parts.threadsList = el("div", { class: "stack" });
  parts.threadsKey = null;
  parts.threadsSheet = sheet(t("orch.threads"), parts.threadsList);
  parts.rambleInboxOpen = el(
    "button",
    {
      class: "icon-btn ramble-nav-btn",
      type: "button",
      hidden: true,
      "aria-label": t("orch.ramble.title"),
      title: t("orch.ramble.title"),
      onclick: () => setView("rambles"),
    },
    icon("inbox", 18),
  );
  parts.memoryOpen = el(
    "button",
    { class: "ghost orch-setup-row", type: "button", onclick: () => void openMemorySheet() },
    el("span", { class: "grow orch-member-copy" }, el("span", { class: "title" }, t("orch.memoryTitle")), el("span", { class: "small muted" }, t("orch.memoryHint"))),
    el("span", { class: "chev", "aria-hidden": "true" }),
  );
  parts.memoryBox = el("textarea", { class: "orch-memory-area", placeholder: t("orch.memoryPlaceholder"), "aria-label": t("orch.memoryTitle") });
  parts.memorySave = el("button", { class: "btn", type: "button", onclick: () => void saveMemorySheet() }, t("common.save"));
  parts.memorySheet = sheet(t("orch.memoryTitle"), el("p", { class: "small faint" }, t("orch.memoryHint")), parts.memoryBox, el("div", { class: "actions" }, parts.memorySave));
  parts.newTalk = el(
    "button",
    { class: "icon-btn", type: "button", "aria-label": t("orch.new"), title: t("orch.newTip"), onclick: () => void newTalk() },
    icon("plus", 18),
  );
  parts.setupText = el("span", { class: "grow orch-setup-text" });
  parts.setupOpen = el(
    "button",
    { class: "icon-btn", type: "button", "aria-label": t("orch.settings"), title: t("orch.settings"), onclick: () => parts.setupSheet.open() },
    icon("sliders", 18),
  );
  parts.setupSheet = sheet(
    t("orch.settings"),
    el("label", { class: "orch-planner-field" }, t("orch.planner"), parts.planner),
    el("div", { class: "orch-modes", role: "group", "aria-label": t("orch.modeLabel") }, el("span", { class: "orch-field-name" }, t("orch.modeLabel")), parts.modes),
    parts.memoryOpen,
  );
  parts.runningOpen = el("button", { class: "ghost orch-running-open", type: "button", hidden: true, onclick: () => parts.runningSheet.open() });
  parts.runningList = el("div", { class: "orch-team" });
  parts.runningKey = null;
  parts.runningSheet = sheet(t("orch.team"), parts.runningList);
  parts.watchText = el("span", { class: "grow title" });
  parts.watchStop = el("button", { class: "ghost small-btn", type: "button", onclick: () => void stopWatch() }, t("phone.stop"));
  parts.watchNeeds = el("ul", {});
  parts.watchKey = null;
  parts.watch = el("div", { class: "card orch-watch", hidden: true }, el("div", { class: "row" }, parts.watchText, parts.watchStop), parts.watchNeeds);
  parts.objective = el("div", { class: "card orch-objective", hidden: true });
  parts.objectiveKey = null;
  parts.orchLoading = el("p", { class: "small faint" }, t("phone.loading"));
  parts.earlier = el("p", { class: "small faint orch-earlier", hidden: true });
  parts.startBody = el("p", { class: "muted small" });
  // A short start: what to say, in one line. The box below shows an example.
  parts.startHere = el(
    "div",
    { class: "orch-start", hidden: true },
    el("span", { class: "orch-start-mark", "aria-hidden": "true" }, brandMark()),
    el("h2", {}, t("orch.empty.title")),
    parts.startBody,
  );
  parts.notReady = el("div", { class: "orch-problem", hidden: true });
  parts.turnList = el("div", { class: "orch-list" });
  parts.thinkingText = el("span", { class: "grow muted" });
  parts.thinkingStop = el("button", { class: "ghost small-btn", type: "button", onclick: () => void stopThinking() }, t("orch.stop"));
  parts.thinking = el("div", { class: "orch-turn from-vibeforge orch-thinking", hidden: true }, whoMark(), el("span", { class: "px working", "aria-hidden": "true" }), parts.thinkingText, parts.thinkingStop);
  parts.turns = el("div", { class: "orch-turns" }, parts.orchLoading, parts.earlier, parts.startHere, parts.notReady, parts.turnList, parts.thinking);
  parts.stickTurns = true;
  // Follow the conversation as it grows, unless the person scrolled up to read.
  const turnsNode = parts.turns;
  turnsNode.addEventListener("scroll", () => {
    if (parts.turns !== turnsNode) return;
    parts.stickTurns = turnsNode.scrollHeight - turnsNode.scrollTop - turnsNode.clientHeight < 32;
  });
  parts.box = el("textarea", { id: "orch-say", placeholder: t("phone.orchPlaceholder"), "aria-label": t("orch.title") });
  parts.box.value = state.orchDraft;
  parts.box.addEventListener("input", () => {
    state.orchDraft = parts.box.value;
  });
  parts.box.addEventListener("paste", (event) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const files = items
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter(/** @return {file is File} */ (file) => Boolean(file));
    if (!files.length) return;
    event.preventDefault();
    void addOrchImages(files);
  });
  parts.orchImageCache = new Map();
  parts.orchImagePreview = el("img", { class: "orch-lightbox-img", alt: "" });
  parts.orchImageSheet = sheet(t("orch.attachImage"), parts.orchImagePreview);
  parts.orchImageStrip = el("div", { class: "orch-image-strip", hidden: true });
  parts.orchImageInput = el("input", {
    type: "file",
    accept: "image/png,image/jpeg,image/webp,image/gif",
    multiple: true,
    hidden: true,
    onchange: () => {
      const files = Array.from(parts.orchImageInput.files ?? []);
      parts.orchImageInput.value = "";
      if (files.length) void addOrchImages(files);
    },
  });
  parts.orchAttach = el(
    "button",
    {
      class: "icon-btn orch-attach",
      type: "button",
      title: t("orch.attachImage"),
      "aria-label": t("orch.attachImage"),
      onclick: () => parts.orchImageInput.click(),
    },
    icon("image", 18),
  );
  paintOrchImages();
  micParts();
  parts.screenOpen = screenButton();
  parts.callOpen = callButton();
  parts.say = el("button", { class: "btn send-btn", type: "button", onclick: () => void askOrch() }, t("phone.send"));
  return el(
    "section",
    { class: "fit orch" },
    el(
      "div",
      { class: "top orch-top" },
      el("span", { class: "orch-title-mark", "aria-hidden": "true" }, brandMark()),
      el("div", { class: "orch-title-stack grow" }, el("h1", { class: "orch-title" }, t("orch.title")), parts.setupText),
      el("div", { class: "orch-top-actions" }, parts.rambleInboxOpen, parts.threadsOpen, parts.newTalk, parts.setupOpen),
    ),
    parts.watch,
    parts.objective,
    parts.runningOpen,
    parts.turns,
    el(
      "div",
      { class: "card stack composer orch-composer" },
      parts.orchImageInput,
      parts.orchImageStrip,
      parts.micNote,
      parts.box,
      el(
        "div",
        { class: "composer-bar" },
        el("div", { class: "composer-tools" }, parts.orchAttach, parts.mic, parts.screenOpen, parts.callOpen),
        parts.say,
      ),
    ),
    parts.setupSheet,
    parts.runningSheet,
    parts.threadsSheet,
    parts.memorySheet,
    parts.orchImageSheet,
  );
}

export function whoMark() {
  return el("span", { class: "orch-who", "aria-hidden": "true" }, brandMark());
}

export function updateMaestro() {
  if (!parts.turns) return;
  const orch = state.orch;
  paintPlanner();
  for (const button of parts.modes) {
    const on = orch?.mode === button.dataset.mode;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
    button.disabled = state.busy || !orch;
  }
  parts.newTalk.disabled = state.busy || !orch?.turns.length;
  parts.threadsOpen.disabled = state.busy || !orch;
  parts.memoryOpen.disabled = state.busy || !orch;
  parts.memoryOpen.classList.toggle("on", Boolean(orch?.hasMemory));
  parts.setupOpen.disabled = !orch;
  parts.setupText.textContent = orch ? `${engineLabel(orch.engineId)} · ${t(`orch.mode.${orch.mode}`)}` : t("orch.settings");
  if (parts.rambleInboxOpen) {
    const count = orch?.rambleCount || 0;
    parts.rambleInboxOpen.hidden = count <= 0;
    parts.rambleInboxOpen.classList.toggle("has-items", count > 0);
    parts.rambleInboxOpen.setAttribute("aria-label", count > 0 ? tCount("orch.ramble.count", count) : t("orch.ramble.title"));
    parts.rambleInboxOpen.dataset.count = count > 99 ? "99+" : String(count);
  }
  paintWatch();
  paintObjective();
  paintRunning();
  paintThreads();
  parts.orchLoading.hidden = Boolean(orch);
  parts.say.disabled = state.busy || !orch || orch.thinking;
  if (parts.orchAttach) parts.orchAttach.disabled = state.busy || !orch || orch.thinking || state.orchImages.length >= MAX_ORCH_IMAGES;
  paintMic();
  paintScreenButton(parts.screenOpen);
  paintCallButton(parts.callOpen);
  if (!orch) return;
  const label = engineLabel(orch.engineId);
  parts.earlier.hidden = !orch.earlier;
  if (orch.earlier) parts.earlier.textContent = tCount("phone.orchEarlier", orch.earlier);
  parts.startHere.hidden = orch.turns.length > 0 || orch.thinking;
  parts.startBody.textContent = t("phone.orchEmptyBody");
  parts.notReady.hidden = orch.engineReady;
  parts.notReady.textContent = t("phone.orchNotReady", { engine: label });
  const changed = paintTurns();
  parts.thinking.hidden = !orch.thinking;
  parts.thinkingText.textContent = orch.activity?.label
    ? t(`orch.work.${orch.activity.kind}`, { target: orch.activity.label })
    : t("orch.thinking", { engine: label });
  parts.thinkingStop.disabled = state.busy;
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (parts.turnList.querySelectorAll("button[data-act]"))) button.disabled = state.busy || button.dataset.off === "1";
  const key = JSON.stringify([orch.turns.length, orch.thinking, orch.engineReady, orch.activity?.kind, orch.activity?.label]);
  if (changed || key !== parts.orchTurnsKey) {
    parts.orchTurnsKey = key;
    if (parts.stickTurns && !editingIn(parts.turns)) parts.turns.scrollTop = parts.turns.scrollHeight;
  }
  // A link asked for one plan (the Android widget's waiting plan): it is brought into view once,
  // and the conversation stays there instead of following its end. A plan that has gone is let be.
  if (state.focusTurn) {
    const wanted = parts.orchTurns.get(state.focusTurn)?.node;
    state.focusTurn = "";
    if (wanted) {
      parts.stickTurns = false;
      wanted.scrollIntoView({ block: "start" });
    }
  }
}

/** @param {import("./state.js").Sheet} targetSheet */
function closeSheet(targetSheet) {
  /** @type {HTMLButtonElement | null} */ (targetSheet.querySelector(".sheet-close"))?.click();
}

function paintThreads() {
  const orch = state.orch;
  const threads = orch?.threads ?? [];
  const key = JSON.stringify([orch?.activeThreadId, threads, state.busy]);
  if (key === parts.threadsKey) return;
  parts.threadsKey = key;
  if (!threads.length) {
    parts.threadsList.replaceChildren(el("p", { class: "small faint" }, t("orch.threadsEmpty")));
    return;
  }
  const rows = threads.map((item) =>
    el(
      "div",
      { class: `orch-thread-row${item.id === orch?.activeThreadId ? " active" : ""}` },
      el(
        "button",
        {
          class: "orch-thread-open",
          type: "button",
          disabled: state.busy,
          onclick: () => void pickThread(item.id),
        },
        el("span", { class: "orch-thread-title" }, item.title),
        item.preview ? el("span", { class: "small faint" }, item.preview) : null,
      ),
      el(
        "button",
        {
          class: "ghost small-btn",
          type: "button",
          disabled: state.busy,
          onclick: () => void removeThread(item.id),
        },
        t("common.delete"),
      ),
    ),
  );
  parts.threadsList.replaceChildren(...rows);
}

/** @param {string} threadId */
async function pickThread(threadId) {
  closeSheet(parts.threadsSheet);
  await withBusy(() => post("/api/orchestrator/thread", { threadId }));
}

/** @param {string} threadId */
async function removeThread(threadId) {
  await withBusy(() => post("/api/orchestrator/deleteThread", { threadId }));
}

async function openMemorySheet() {
  parts.memoryBox.value = "";
  parts.memoryBox.disabled = true;
  parts.memorySave.disabled = true;
  parts.memorySheet.open();
  try {
    const res = /** @type {{ text?: string }} */ (await call("/api/orchestrator/memory"));
    parts.memoryBox.value = res.text || "";
    parts.memoryBox.disabled = false;
    parts.memorySave.disabled = false;
  } catch (err) {
    // A memory that didn't load is not an empty one: an open box would take a note and Save would
    // replace the whole memory with it. The sheet closes and the banner says why.
    closeSheet(parts.memorySheet);
    state.actionError = err.message;
    update();
  }
}

async function saveMemorySheet() {
  const saved = await withBusy(() => post("/api/orchestrator/memory", { text: parts.memoryBox.value }));
  if (saved !== false) closeSheet(parts.memorySheet);
}

/** @param {OrchCheck} check */
function checkNode(check) {
  const title = t(check.kind === "lookup" ? "orch.chip.lookedUp" : check.kind === "verify" ? "orch.chip.verified" : check.kind === "web" ? "orch.chip.web" : "orch.chip.checked", { target: check.label });
  return el(
    "details",
    { class: "orch-check-detail" },
    el("summary", {}, `${title}${check.summary ? ` · ${check.summary}` : ""}`),
    check.details ? el("pre", { class: "orch-check-pre" }, check.details) : null,
  );
}

/** The planner list, rebuilt only when it changes and never while it is open. */
function paintPlanner() {
  const select = parts.planner;
  const orch = state.orch;
  select.disabled = state.busy || !orch;
  if (!orch || document.activeElement === select) return;
  const key = JSON.stringify([orch.planners, orch.engineId]);
  if (key === parts.plannerKey) return;
  parts.plannerKey = key;
  const options = orch.planners.map((engine) => el("option", { value: engine.id }, `${engine.label}${engine.available ? "" : ` ${t("common.notOnPath")}`}`));
  if (!orch.planners.some((engine) => engine.id === orch.engineId)) options.unshift(el("option", { value: orch.engineId }, orch.engineId));
  select.replaceChildren(...options);
  select.value = orch.engineId;
}

/**
 * The conversation, one node per turn, rebuilt only when that turn changed. A plan card or a
 * question someone is typing in waits until they leave it. Returns whether anything moved.
 */
function paintTurns() {
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  // A plan card names CLIs, workspaces and running terminals, so it is redrawn when those change.
  const context = JSON.stringify([orch.engines, orch.workspaces, orch.copies, orch.running.map((item) => [item.ptyId, item.label]), [...pendingSteps], orch.ringing ?? []]);
  const seen = new Set(orch.turns.map((turn) => turn.id));
  let changed = false;
  // Turns that have gone leave first, so the others stay where they are: a node that is moved loses the focus, and with it the keyboard.
  for (const [id, entry] of parts.orchTurns) {
    if (seen.has(id)) continue;
    entry.node.remove();
    parts.orchTurns.delete(id);
    changed = true;
  }
  /** @type {HTMLElement | null} */
  let previous = null;
  for (const turn of orch.turns) {
    const key = JSON.stringify(turn) + context;
    let entry = parts.orchTurns.get(turn.id);
    let fresh = false;
    // A card is left alone while someone types in it, unless its plan has gone ahead (or been dropped), or its question was answered, meanwhile.
    if (!entry || (entry.key !== key && !((turn.plan === "waiting" || turn.note?.open) && editingIn(entry.node)))) {
      const node = turnNode(turn);
      if (entry) entry.node.replaceWith(node);
      entry = { key, node };
      parts.orchTurns.set(turn.id, entry);
      fresh = true;
    }
    /** @type {ChildNode | null} */
    const want = previous ? previous.nextSibling : parts.turnList.firstChild;
    if (entry.node !== want) {
      parts.turnList.insertBefore(entry.node, want);
      fresh = true;
    }
    // A box can only be measured once it is on the page.
    if (fresh) sizePrompts(entry.node);
    changed ||= fresh;
    previous = entry.node;
  }
  return changed;
}

/**
 * VibeForge's own word about a CLI Maestro started or told: its turn ended (with the start of its answer), it closed, or it has something to say or ask.
 * @param {PhoneNote} note
 */
function noteNode(note) {
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  const running = orch.running.find((item) => item.ptyId === note.ptyId);
  const said = el(
    "span",
    { class: "orch-said" },
    t(note.kind === "question" ? "orch.crew.question" : note.kind === "status" ? "orch.crew.status" : note.kind === "finished" ? "orch.note.finished" : note.kind === "waiting" ? "orch.note.waiting" : "orch.note.ended", { engine: note.engine, workspace: note.workspace }),
    note.background ? el("span", { class: "faint" }, ` · ${tCount("doing.background", note.background)}`) : null,
    note.changes ? el("span", { class: "faint" }, ` · ${note.changes}`) : null,
  );
  const open = running
    ? el("button", { class: "ghost small-btn", type: "button", "data-act": "open", disabled: state.busy, onclick: () => openSession({ ptyId: running.ptyId, runId: running.runId || "" }) }, t("phone.orchOpen"))
    : note.runId
      ? el("button", { class: "ghost small-btn", type: "button", "data-act": "open", disabled: state.busy, onclick: () => openSession({ ptyId: "", runId: /** @type {string} */ (note.runId) }) }, t("phone.orchOpen"))
      : null;
  const reply = note.reply ? el("span", { class: "orch-prompt-text" }, note.reply) : null;
  const answer = note.answer
    ? [
        el("span", { class: "orch-prompt-text" }, t(note.answer.by === "viby" ? "orch.crew.advice" : "orch.crew.person") + " · " + note.answer.text),
        note.answer.lost ? el("span", { class: "orch-warn" }, t(note.answer.lost === "unsure" ? "orch.crew.unsure" : "orch.crew.unsent")) : null,
      ]
    : note.question && !note.open
      ? el("span", { class: "small faint" }, t("orch.crew.closed"))
      : null;
  return el("div", { class: "orch-turn from-vibeforge orch-note" }, whoMark(), el("div", { class: "orch-body" }, said, reply, answer, note.open ? replyForm(note, open) : open ? el("div", { class: "orch-step-actions" }, open) : null));
}

/**
 * Under a question that is still open: what Viby leaves to the person, and a box to reply in.
 * @param {PhoneNote} note
 * @param {HTMLElement | null} open The button to the CLI that asked.
 */
function replyForm(note, open) {
  const id = /** @type {string} */ (note.question);
  const box = el("textarea", { class: "orch-prompt", maxlength: MAX_ANSWER, "aria-label": t("orch.crew.reply"), placeholder: t("orch.crew.reply") });
  box.value = state.answers[id] || "";
  box.addEventListener("input", () => {
    state.answers[id] = box.value;
    sizePrompt(box);
    box.scrollIntoView({ block: "nearest" });
  });
  const send = el("button", { class: "btn small-btn", type: "button", "data-act": "answer", disabled: state.busy, onclick: () => void sendReply(id, box, send) }, t("phone.send"));
  const dismiss = el("button", { class: "ghost small-btn", type: "button", "data-act": "dismiss", disabled: state.busy, onclick: () => void settleQuestion(id) }, t("orch.crew.dismiss"));
  return [
    note.passed ? el("span", { class: "orch-problem-text" }, t("orch.crew.passed"), el("br", {}), note.passed) : null,
    box,
    note.away ? el("span", { class: "small faint" }, t("orch.crew.away", { engine: note.engine })) : null,
    // The box keeps the focus until the tap is done: the page would move under the finger as the keyboard goes.
    el("div", { class: "orch-step-actions", onmousedown: (event) => event.preventDefault() }, send, dismiss, open),
  ];
}

/**
 * When the computer refuses it, the banner says why and the words stay in the box.
 * @param {string} id
 * @param {HTMLTextAreaElement} box
 * @param {HTMLButtonElement} send
 */
async function sendReply(id, box, send) {
  const text = box.value.trim();
  if (!text) return;
  // The card isn't drawn again while someone types in it.
  box.blur();
  send.textContent = t("phone.sending");
  if (!(await settleQuestion(id, text))) send.textContent = t("phone.send");
}

/**
 * Answers a question, or closes it without a reply. The card shows that at once rather than at the next poll, so nothing is sent twice.
 * @param {string} id
 * @param {string} [text]
 */
function settleQuestion(id, text) {
  return withBusy(async () => {
    await post(`/api/orchestrator/${text ? "answer" : "dismiss"}`, { questionId: id, text });
    delete state.answers[id];
    const note = state.orch?.turns.find((turn) => turn.note?.question === id)?.note;
    if (note) Object.assign(note, { open: false }, text ? { answer: { by: "person", text } } : {});
    return true;
  });
}

/** @param {Blob} file @returns {Promise<string | null>} */
function readOrchImage(file) {
  if (!file.size || file.size > MAX_ORCH_IMAGE_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

/** @param {File[]} files */
async function addOrchImages(files) {
  const urls = (await Promise.all(files.slice(0, MAX_ORCH_IMAGES).map(readOrchImage))).filter(/** @return {url is string} */ (url) => Boolean(url));
  if (!urls.length) return;
  const remaining = MAX_ORCH_IMAGES - state.orchImages.length;
  if (remaining <= 0) return;
  state.orchImages = [...state.orchImages, ...urls.slice(0, remaining)];
  paintOrchImages();
}

/** Attaches a captured screenshot data URL (e.g. Snap to Viby from Remote Screen) directly to the composer. @param {string} dataUrl */
export function attachOrchImage(dataUrl) {
  if (!dataUrl || state.orchImages.length >= MAX_ORCH_IMAGES) return;
  state.orchImages = [...state.orchImages, dataUrl];
  paintOrchImages();
  parts.box?.focus();
}

function paintOrchImages() {
  if (!parts.orchImageStrip) return;
  parts.orchImageStrip.hidden = state.orchImages.length === 0;
  parts.orchImageStrip.replaceChildren(
    ...state.orchImages.map((src, idx) =>
      el(
        "div",
        { class: "orch-image-thumb" },
        el("img", { src, alt: "" }),
        el(
          "button",
          {
            class: "orch-image-remove",
            type: "button",
            "aria-label": t("orch.removeImage"),
            onclick: () => {
              state.orchImages = state.orchImages.filter((_, at) => at !== idx);
              paintOrchImages();
            },
          },
          "×",
        ),
      ),
    ),
  );
  if (parts.orchAttach) parts.orchAttach.disabled = state.busy || !state.orch || state.orch.thinking || state.orchImages.length >= MAX_ORCH_IMAGES;
}

/** @param {string} name @param {HTMLElement} wrap */
async function fillTurnImage(name, wrap) {
  let url = parts.orchImageCache.get(name);
  if (url === undefined) {
    try {
      const res = /** @type {{ dataUrl?: string }} */ (await call(`/api/orchestrator/image?name=${encodeURIComponent(name)}`));
      url = typeof res.dataUrl === "string" ? res.dataUrl : null;
    } catch {
      url = null;
    }
    parts.orchImageCache.set(name, url);
  }
  if (!url || !wrap.isConnected) return;
  wrap.appendChild(
    el(
      "button",
      {
        class: "orch-turn-img-btn",
        type: "button",
        onclick: () => {
          parts.orchImagePreview.src = /** @type {string} */ (url);
          parts.orchImageSheet.open();
        },
      },
      el("img", { src: url, alt: "" }),
    ),
  );
}

/** The words for a yes the planner heard (`confirmed` on a turn), as the desktop says them: CONFIRMED_KEY in src/shared/orchestrator.ts. */
const CONFIRMED_KEY = { ran: "core.orchConfirmedRan", risky: "core.orchConfirmedRisky", read: "core.orchConfirmedRead", fix: "core.orchConfirmedFix" };

/**
 * What Viby said in a turn. A sentence VibeForge wrote itself, rather than the planner, is shown in
 * the phone's language; the English it was saved in stands in when the computer sent no such word.
 * @param {PhoneTurn} turn
 */
function saidText(turn) {
  const key = turn.confirmed ? CONFIRMED_KEY[turn.confirmed] : undefined;
  return (key && words[key]) || turn.text;
}

/** @param {PhoneTurn} turn */
function turnNode(turn) {
  if (turn.from === "you") {
    const imgs = turn.images?.length ? el("div", { class: "orch-turn-images" }) : null;
    if (imgs && turn.images) {
      for (const name of turn.images) void fillTurnImage(name, imgs);
    }
    return el("div", { class: "orch-turn from-you" }, imgs, turn.text ? el("span", { class: "orch-said" }, turn.text) : null);
  }
  if (turn.note) return noteNode(turn.note);
  const orch = /** @type {PhoneOrchestrator} */ (state.orch);
  const label = engineLabel(turn.by || orch.engineId);
  const said = turn.problem
    ? el("div", { class: "orch-problem-text" }, el("span", {}, t(`orch.problem.${turn.problem}`, { engine: label })), turn.detail ? el("span", { class: "orch-detail" }, turn.detail) : null)
    : turn.text
      ? el("span", { class: "orch-said" }, saidText(turn))
      : null;
  const checks = turn.checks?.length ? el("div", { class: "orch-checks" }, turn.checks.map((check) => checkNode(check))) : null;
  return el("div", { class: "orch-turn from-vibeforge" }, whoMark(), el("div", { class: "orch-body" }, said, checks, turn.steps ? planCard(turn) : null, turn.reminderId ? reminderButtons(turn.reminderId) : turn.problem || turn.watchId || turn.plan === "running" ? null : reactionRow(turn)));
}

/** The reactions, as on the desktop (REACTION_EMOJI in src/shared/reactions.ts). @type {Record<NonNullable<PhoneTurn["reaction"]>, string>} */
const REACTIONS = { up: "👍", heart: "❤️", laugh: "😂", confused: "😕", down: "👎" };

/** What the person thought of an answer: a tap sets it, another takes it back. @param {PhoneTurn} turn */
function reactionRow(turn) {
  return el(
    "div",
    { class: "reactions", role: "group", "aria-label": t("reaction.label") },
    Object.entries(REACTIONS).map(([reaction, emoji]) =>
      el(
        "button",
        {
          class: "reaction",
          type: "button",
          "aria-pressed": String(turn.reaction === reaction),
          "aria-label": t(`reaction.${reaction}`),
          disabled: state.busy,
          onclick: () => void withBusy(() => post("/api/orchestrator/react", { turnId: turn.id, reaction: turn.reaction === reaction ? null : reaction })),
        },
        emoji,
      ),
    ),
  );
}

/** Under Viby's word that a reminder is due, until it is answered here or on the computer. @param {string} reminderId */
function reminderButtons(reminderId) {
  if (!state.orch?.ringing?.includes(reminderId)) return null;
  /** @param {object} answer */
  const answer = (answer) => void withBusy(() => post("/api/orchestrator/reminder", { reminderId, ...answer }));
  return el(
    "div",
    { class: "orch-step-actions" },
    el("button", { class: "ghost small-btn", type: "button", disabled: state.busy, onclick: () => answer({}) }, t("reminder.done")),
    el("button", { class: "ghost small-btn", type: "button", disabled: state.busy, onclick: () => answer({ snooze: 10 }) }, t("reminder.snoozeTen")),
  );
}

async function askOrch() {
  const said = parts.box.value.trim();
  const images = state.orchImages.slice();
  if ((!said && !images.length) || !state.orch || state.orch.thinking) return;
  parts.stickTurns = true;
  const sent = await withBusy(async () => {
    await post("/api/orchestrator/ask", { text: said, ...(images.length ? { images } : {}) });
    return true;
  });
  if (!sent) return;
  state.orchDraft = "";
  state.orchImages = [];
  paintOrchImages();
  if (parts.box) parts.box.value = "";
}

function stopThinking() {
  return withBusy(() => post("/api/orchestrator/stop", {}));
}

function newTalk() {
  return withBusy(() => post("/api/orchestrator/new", {}));
}

/** @param {{ engine?: string, mode?: string }} patch */
function saveOrch(patch) {
  return withBusy(() => post("/api/orchestrator/settings", patch));
}

/** "On watch until 06:00 · 3 CLIs", and what waits for the person meanwhile. */
function paintWatch() {
  const watch = state.orch?.watch;
  parts.watch.hidden = !watch;
  if (!watch) return;
  parts.watchText.textContent = tCount("phone.watch.until", watch.clis, { time: clock(watch.until) });
  parts.watchStop.hidden = Boolean(state.desk?.readOnly);
  parts.watchStop.disabled = state.busy || Boolean(state.desk?.readOnly);
  const key = JSON.stringify(watch.needs);
  if (key === parts.watchKey) return;
  parts.watchKey = key;
  parts.watchNeeds.replaceChildren(...watch.needs.map((need) => el("li", {}, need)));
}

/** Active multi-step objective progress summary, kept accurate across reconnects. */
function paintObjective() {
  const obj = state.orch?.objective;
  const show = Boolean(obj && obj.items?.length && obj.status !== "cancelled");
  parts.objective.hidden = !show;
  if (!show || !obj) {
    parts.objectiveKey = null;
    return;
  }
  let verified = 0;
  let started = 0;
  let pending = 0;
  let failed = 0;
  let blocked = 0;
  for (const item of obj.items) {
    if (item.state === "verified") verified += 1;
    else if (item.state === "started") started += 1;
    else if (item.state === "failed") failed += 1;
    else if (item.state === "blocked") blocked += 1;
    else if (item.state === "pending" || item.state === "requested" || item.state === "running") pending += 1;
  }
  const key = JSON.stringify([obj.id, obj.status, obj.updatedAt, obj.requestText, verified, started, pending, failed, blocked]);
  if (key === parts.objectiveKey) return;
  parts.objectiveKey = key;
  const statusKey =
    obj.status === "waiting_approval"
      ? "orch.objective.waiting"
      : obj.status === "partial"
        ? "orch.objective.partial"
        : obj.status === "blocked"
          ? "orch.objective.blocked"
          : obj.status === "completed"
            ? "orch.objective.completed"
            : "orch.objective.running";
  const tone = obj.status === "running" ? "working" : obj.status === "completed" ? "done" : "waiting";
  const chips = [
    verified ? el("span", { class: "chip done" }, t("orch.objective.verified", { count: verified })) : null,
    started ? el("span", { class: "chip working" }, t("orch.objective.started", { count: started })) : null,
    pending ? el("span", { class: "chip waiting" }, t("orch.objective.pending", { count: pending })) : null,
    blocked ? el("span", { class: "chip waiting" }, t("orch.objective.blockedCount", { count: blocked })) : null,
    failed ? el("span", { class: "chip bad" }, t("orch.objective.failed", { count: failed })) : null,
  ].filter(/** @return {node is HTMLElement} */ (node) => Boolean(node));
  parts.objective.replaceChildren(
    el(
      "div",
      { class: "orch-objective-head" },
      el("span", { class: `px ${tone}`, "aria-hidden": "true" }),
      el("span", { class: "title small" }, t(statusKey)),
      obj.requestText ? el("span", { class: "small faint grow truncate orch-objective-req" }, obj.requestText) : null,
    ),
    ...(chips.length ? [el("div", { class: "orch-objective-counts" }, ...chips)] : []),
  );
}

/** Ends the watch that is on show, once more asked. The computer refuses it when that one is over already. */
async function stopWatch() {
  const watchId = state.orch?.watch?.id;
  const ok = await confirmDialog({
    title: t("phone.watch.stop"),
    message: t("phone.watch.askStop"),
    confirmLabel: t("phone.watch.stop"),
    danger: true,
  });
  if (!ok) return;
  await withBusy(() => post("/api/orchestrator/stopWatch", { watchId }));
}

/** "Running · 3": every coding CLI on the computer, the Orchestrator's first. The list opens over the page. */
function paintRunning() {
  const running = state.orch?.running ?? [];
  const own = running.filter((item) => item.orchestrated);
  const readOnly = Boolean(state.desk?.readOnly);
  parts.runningOpen.hidden = running.length === 0;
  const key = JSON.stringify([running, state.busy, readOnly, Math.floor(Date.now() / 60000)]);
  if (key === parts.runningKey) return;
  parts.runningKey = key;
  const lit = running.some((item) => item.state === "working") ? "working" : "waiting";
  parts.runningOpen.replaceChildren(
    .../** @type {HTMLElement[]} */ ([
      el("span", { class: `px ${lit}`, "aria-hidden": "true" }),
      el("span", { class: "grow" }, `${t("orch.team")} · ${running.length}`),
      own.length ? el("span", { class: "small faint" }, `${t("orch.mine")} · ${own.length}`) : null,
      el("span", { class: "chev", "aria-hidden": "true" }),
    ].filter(Boolean)),
  );
  const rows = running.map((item) => {
    const badges = [
      item.autoReply ? el("span", { class: "chip working orch-badge-auto" }, t("orch.crew.auto")) : null,
      item.watched ? el("span", { class: "chip waiting orch-badge-watch" }, t("orch.watched")) : null,
    ].filter(/** @return {node is HTMLElement} */ (node) => Boolean(node));
    const autoToggle = readOnly
      ? null
      : el(
          "button",
          {
            class: `ghost small-btn orch-auto-btn${item.autoReply ? " on" : ""}`,
            type: "button",
            "aria-pressed": String(Boolean(item.autoReply)),
            "aria-label": t(item.autoReply ? "phone.autoReplyDisable" : "phone.autoReplyEnable"),
            title: t("orch.autoReplyTip"),
            disabled: state.busy,
            onclick: () => void toggleAutoReply(item),
          },
          t("orch.crew.auto"),
        );
    const stopBtn = el(
      "button",
      { class: "ghost small-btn", type: "button", hidden: readOnly, disabled: state.busy || readOnly, onclick: () => void stopOne(item) },
      item.stop === "interrupt" ? t("phone.interrupt") : t("orch.stopOne"),
    );
    return el(
      "div",
      { class: `orch-member ${item.state}` },
      el(
        "button",
        { class: "orch-member-open", type: "button", onclick: () => openSession({ ptyId: item.ptyId, runId: item.runId || "" }) },
        el("span", { class: `px ${item.state}`, "aria-hidden": "true" }),
        el(
          "span",
          { class: "grow orch-member-copy" },
          el("span", { class: "title" }, item.name, item.orchestrated ? el("span", { class: "orch-mine" }, ` · ${t("orch.mine")}`) : null),
          el("span", { class: "small muted" }, item.handle ? `${item.workspace} · ${item.handle}` : item.workspace),
          item.doing ? el("span", { class: "small muted" }, doingText(item.doing)) : null,
          badges.length ? el("span", { class: "orch-member-badges" }, ...badges) : null,
        ),
        el("span", { class: `pill ${item.state}` }, stateLabel(item.state)),
      ),
      readOnly ? null : el("div", { class: "orch-member-actions" }, autoToggle, stopBtn),
    );
  });
  parts.runningList.replaceChildren(
    .../** @type {HTMLElement[]} */ ([
      own.length && !readOnly ? el("div", { class: "orch-team-head" }, el("button", { class: "ghost danger", type: "button", disabled: state.busy, onclick: () => void stopAll(own) }, t("orch.stopAll"))) : null,
      running.length ? null : el("p", { class: "small faint" }, t("orch.teamEmpty")),
      ...rows,
    ].filter(Boolean)),
  );
}

/**
 * Toggles independent per-session Viby auto-reply on the computer (works before any status/question card exists).
 * @param {PhoneRunning} item
 */
async function toggleAutoReply(item) {
  const next = !item.autoReply;
  await withBusy(async () => {
    await post("/api/orchestrator/autoReply", { ptyId: item.ptyId, enabled: next });
    item.autoReply = next;
    return true;
  });
}

/**
 * Stop as the phone stops: a run's terminal closes; a CLI typed into a shell is interrupted and the shell stays.
 * @param {PhoneRunning} item
 */
async function stopOne(item) {
  const isInterrupt = item.stop === "interrupt";
  const ok = await confirmDialog({
    title: isInterrupt ? t("phone.interrupt") : t("orch.stopOne"),
    message: isInterrupt ? t("phone.askInterrupt") : t("phone.askStop"),
    confirmLabel: isInterrupt ? t("phone.interrupt") : t("orch.stopOne"),
    danger: true,
  });
  if (!ok) return;
  await withBusy(() => post("/api/stop", { ptyId: item.ptyId }));
}

/**
 * Stop all: only the CLIs the Orchestrator started, as on the desktop, which asks first too.
 * @param {PhoneRunning[]} own
 */
async function stopAll(own) {
  const ok = await confirmDialog({
    title: tCount("orch.stopAllTitle", own.length),
    message: t("orch.stopAllBody"),
    confirmLabel: t("orch.stopAll"),
    danger: true,
  });
  if (!ok) return;
  await withBusy(() => Promise.all(own.map((item) => post("/api/stop", { ptyId: item.ptyId }))));
}
