import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Agent } from "../../src/shared/api.js";
import { addToDraft, changedEdits, forgetDraft, heldEdits, readDraft, seedDraft, useDraftEdits, useLeftDraft } from "../../src/ui/drafts.js";
import { agentWithSettings } from "../../src/ui/views/Agents.js";
import { routineInput } from "../../src/ui/views/Routines.js";
import { skillInput } from "../../src/ui/views/Skills.js";

// Audit M-2: an editor's draft holds only what the person changed, over the thing as it is now, so
// a change made elsewhere meanwhile (Pause in the list, Viby, another computer) isn't undone by the
// next save, and a draft left from an earlier visit says so before anything is saved on its own.

type Fields = { name: string; prompt: string; enabled: boolean };
const SAVED: Fields = { name: "Nightly", prompt: "Check the build", enabled: false };

function Probe({ draftKey, saved }: { draftKey: string; saved: Fields }) {
  const form = useDraftEdits<Fields>(draftKey, saved, { name: (value, was) => value.trim() !== was });
  return <output>{JSON.stringify({ fields: form.fields, changed: form.changed, dirty: form.dirty, restored: form.restored })}</output>;
}

function read(html: string) {
  return JSON.parse(html.replace(/^<output>|<\/output>$/g, "").replace(/&quot;/g, '"')) as {
    fields: Fields;
    changed: Partial<Fields>;
    dirty: boolean;
    restored: boolean;
  };
}

function Left({ draftKey }: { draftKey: string }) {
  const [left] = useLeftDraft(draftKey);
  return <b>{left ? "left" : "fresh"}</b>;
}

describe("drafts that hold only the person's edits (M-2)", () => {
  it("keeps only edits that still differ, and sends only edits a save would change", () => {
    expect(heldEdits<Fields>({ prompt: "Check the build", name: "Nightly 2" }, SAVED)).toEqual({ name: "Nightly 2" });
    // A name the core trims: the held edit stays (so the field shows it) but isn't sent.
    expect(changedEdits<Fields>({ name: "Nightly " }, SAVED, { name: (value, was) => value.trim() !== was })).toEqual({});
    expect(changedEdits<Fields>({ name: "Weekly" }, SAVED)).toEqual({ name: "Weekly" });
  });

  it("shows a paused routine still paused under a prompt draft, and calls the draft restored", () => {
    const key = "test:routine:paused";
    seedDraft(key, { prompt: "Check the build and the tests" });
    const state = read(renderToStaticMarkup(<Probe draftKey={key} saved={SAVED} />));
    expect(state.fields).toEqual({ name: "Nightly", prompt: "Check the build and the tests", enabled: false });
    expect(state.changed).toEqual({ prompt: "Check the build and the tests" });
    expect(state.dirty).toBe(true);
    expect(state.restored).toBe(true);
    forgetDraft(key);
  });

  it("doesn't call a draft restored when it matches what is saved, or when there is none", () => {
    const key = "test:routine:same";
    seedDraft(key, { prompt: "Check the build" });
    expect(read(renderToStaticMarkup(<Probe draftKey={key} saved={SAVED} />)).restored).toBe(false);
    forgetDraft(key);
    expect(read(renderToStaticMarkup(<Probe draftKey={key} saved={SAVED} />))).toMatchObject({ restored: false, dirty: false, changed: {} });
  });

  it("knows a draft was left from before the editor opened", () => {
    seedDraft("test:left", "words");
    expect(renderToStaticMarkup(<Left draftKey="test:left" />)).toContain("left");
    forgetDraft("test:left");
    expect(renderToStaticMarkup(<Left draftKey="test:left" />)).toContain("fresh");
  });
});

describe("what an editor's save sends", () => {
  const routine = { name: "Nightly", agentId: "a1", schedule: { kind: "cron" as const, expr: "0 9 * * *" }, prompt: "Check", notify: true, enabled: true, timeoutMinutes: 120, isolated: false, shareCheckout: false };

  it("leaves a routine paused elsewhere paused when only its prompt was edited", () => {
    const input = routineInput("r1", { ...routine, prompt: "Check twice" }, { prompt: "Check twice" });
    expect(input).toEqual({ id: "r1", name: "Nightly", agentId: "a1", schedule: routine.schedule, prompt: "Check twice" });
    expect(input).not.toHaveProperty("enabled");
    expect(input).not.toHaveProperty("timeoutMinutes");
  });

  it("sends every field for a new routine", () => {
    expect(routineInput(undefined, routine, {})).toEqual(routine);
  });

  it("sends only a skill's changed fields, with its trimmed name", () => {
    expect(skillInput("s1", { name: " Review ", description: "d", body: "new body" }, { body: "new body" })).toEqual({ id: "s1", name: "Review", body: "new body" });
    expect(skillInput(undefined, { name: " Review ", description: "d", body: "b" }, {})).toEqual({ name: "Review", description: "d", body: "b" });
  });

  it("keeps an agent's other settings as they are now when one setting is saved", () => {
    const agent = { id: "a1", name: "Builder", brief: "", engine: "codex", places: [], allowRoutines: true, goodAt: "tests", tier: "" } as unknown as Agent;
    // The engine was changed elsewhere to codex; only the name was edited here.
    expect(agentWithSettings(agent, { name: " Builder 2 " })).toMatchObject({ name: "Builder 2", engine: "codex", allowRoutines: true, goodAt: "tests" });
    expect(agentWithSettings(agent, { allow: false })).toMatchObject({ name: "Builder", allowRoutines: false });
  });
});

describe("adding to a message that is being written", () => {
  it("starts an empty one, and goes below words already there", () => {
    const key = "test:message:add";
    addToDraft(key, "Export the invoices.");
    expect(readDraft(key)).toBe("Export the invoices.");
    seedDraft(key, "Before that: ");
    addToDraft(key, "Export the invoices.");
    expect(readDraft(key)).toBe("Before that:\n\nExport the invoices.");
    forgetDraft(key);
  });
});
