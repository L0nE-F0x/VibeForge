import { describe, expect, it } from "vitest";
import { createTask } from "../../src/core/tasks.js";
import type { TaskView } from "../../src/shared/api.js";
import { asInput, editsHeld, editsToSave, fieldsOf, type TaskEdits, type TaskFields } from "../../src/ui/views/tasks/task-form.js";

const fields: TaskFields = { title: "Fix the login page", body: "It loops.\n", agentId: "atlas", workspaceId: "web", isolated: false, shareCheckout: false };

/** A task as the board lists it, saved from what its page held. */
function saved(over: TaskEdits = {}): TaskView {
  const all = { ...fields, ...over };
  const task = createTask({ title: all.title, body: all.body, agentId: all.agentId || null, workspaceId: all.workspaceId || null, isolated: all.isolated, shareCheckout: all.shareCheckout });
  return { ...task, lastRun: null, blocker: null, copyOwned: true, writers: [], waiting: null };
}

describe("what a task's page saves", () => {
  it("is only what was changed, so a change made elsewhere meanwhile stays", () => {
    const edits = { body: "It loops on Safari." };
    expect(editsToSave(edits, saved())).toEqual(edits);
    // Viby gave it to another agent while the details were being typed: the save doesn't name an agent.
    const elsewhere = saved({ agentId: "spark", title: "Fix the sign-in page" });
    expect(asInput(editsToSave(edits, elsewhere))).toEqual(edits);
    expect(asInput({ agentId: "", workspaceId: "web" })).toEqual({ agentId: null, workspaceId: "web" });
  });

  it("is nothing once the task has it", () => {
    expect(editsToSave({ body: "It loops.\n", agentId: "atlas" }, saved())).toEqual({});
    expect(editsHeld({ body: "It loops.\n", agentId: "spark" }, saved())).toEqual({ agentId: "spark" });
  });

  it("compares the title the way the core keeps it, so a space typed at its end doesn't stay Unsaved", () => {
    const typed = { title: " Fix the login page  " };
    // The core trims the title it saves; the box still holds the spaces it was typed with.
    expect(saved(typed).title).toBe("Fix the login page");
    expect(editsToSave(typed, saved())).toEqual({});
    expect(editsHeld(typed, saved())).toEqual(typed);
    expect(editsToSave({ title: "Fix the signup page " }, saved())).toEqual({ title: "Fix the signup page " });
  });

  it("reads a whole form kept by an earlier version as the edits that differ", () => {
    const old = { ...fieldsOf(saved()), body: "Never saved.", isolated: undefined };
    expect(editsToSave(old, saved())).toEqual({ body: "Never saved." });
  });
});
