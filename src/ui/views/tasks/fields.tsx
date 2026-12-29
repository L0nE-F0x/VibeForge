import { Link2, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { TaskView } from "../../../shared/api.js";
import { wouldCreateTaskCycle } from "../../../shared/task-graph.js";
import { useEngines, useTasks } from "../../api.js";
import { LaunchOptionsFields } from "../../components/LaunchOptionsFields.js";
import { useT } from "../../i18n/index.js";
import { Button, Field, Input, Select, TextArea, Toggle } from "../../components/ui.js";
import type { TaskForm } from "./task-form.js";
import { shownTitle } from "./task-state.js";

/** What the task says: its title, and the details handed to the agent. The box grows with its words. */
export function BriefFields({ form, autoFocus }: { form: TaskForm; autoFocus?: boolean }) {
  const t = useT();
  const { fields, set } = form;
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current?.querySelector("textarea");
    if (!node) return;
    // Measured without moving the page: shrinking the box first would scroll it up.
    const scroller = node.closest<HTMLElement>(".page-body");
    const top = scroller?.scrollTop ?? 0;
    node.style.height = "auto";
    node.style.height = `${node.scrollHeight + 2}px`;
    if (scroller) scroller.scrollTop = top;
  }, [fields.body]);
  return (
    <div className="brief-fields" ref={box}>
      <Field label={t("tasks.fieldTitle")}>
        <Input
          className="brief-title"
          autoFocus={autoFocus}
          value={fields.title}
          placeholder={t("tasks.titlePlaceholder")}
          onChange={(event) => set({ title: event.target.value })}
          // As the core keeps it, so a stray space isn't left behind as an unsaved edit.
          onBlur={() => fields.title !== fields.title.trim() && set({ title: fields.title.trim() })}
        />
      </Field>
      <Field label={t("tasks.details")} hint={t("tasks.detailsHint")}>
        <TextArea className="brief-body" value={fields.body} placeholder={t("tasks.detailsPlaceholder")} onChange={(event) => set({ body: event.target.value })} />
      </Field>
    </div>
  );
}

/** Who does it, and where. */
export function SetupFields({ form, task }: { form: TaskForm; task: TaskView | null }) {
  const t = useT();
  const engines = useEngines().data ?? [];
  const allTasks = useTasks().data ?? [];
  const { fields, set, agent, agents, workspaces, outside } = form;
  // Its copy is of this workspace's repository, so neither can change under it.
  const fixed = Boolean(task?.copy);
  const live = Boolean(task?.lastRun?.live);
  const blockedBy = fields.blockedBy ?? [];
  const availableDeps = allTasks.filter(
    (other) =>
      other.id !== task?.id &&
      !blockedBy.includes(other.id) &&
      (!task || !wouldCreateTaskCycle(task.id, other.id, allTasks)),
  );
  return (
    <div className="setup-fields">
      <Field label={t("tasks.agent")}>
        <Select value={fields.agentId} onChange={(event) => form.pickAgent(event.target.value)}>
          <option value="">{t("tasks.noAgentYet")}</option>
          {agents.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t("tasks.workspace")} hint={outside && agent ? t("tasks.outsideHint", { agent: agent.name }) : undefined}>
        <Select value={fields.workspaceId} disabled={fixed} onChange={(event) => set({ workspaceId: event.target.value })}>
          <option value="">{t("tasks.noWorkspaceYet")}</option>
          {workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field hint={t("tasks.isolatedHint")}>
        <Toggle checked={fields.isolated} disabled={fixed} onChange={(isolated) => set({ isolated })} label={t("tasks.isolated")} />
      </Field>
      {!fields.isolated && (
        <Field hint={t("turns.takeTurnsHint")}>
          <Toggle checked={!fields.shareCheckout} onChange={(on) => set({ shareCheckout: !on })} label={t("turns.takeTurns")} />
        </Field>
      )}
      {allTasks.length > (task ? 1 : 0) && (
        <Field label={t("tasks.deps")} hint={t("tasks.depsHint")}>
          <div className="vstack" style={{ gap: 6 }}>
            {blockedBy.length > 0 && (
              <div className="vstack" style={{ gap: 4 }}>
                {blockedBy.map((depId) => {
                  const dep = allTasks.find((item) => item.id === depId);
                  return (
                    <div key={depId} className="task-dep-row hstack">
                      <span className={`dot ${dep?.status === "done" ? "exited" : dep?.status === "running" ? "running" : ""}`} />
                      <Link2 size={12} className="faint" />
                      <span className="truncate grow">{dep ? shownTitle(dep.title) : depId}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={X}
                        title={t("common.remove")}
                        disabled={live}
                        onClick={() => set({ blockedBy: blockedBy.filter((id) => id !== depId) })}
                      />
                    </div>
                  );
                })}
              </div>
            )}
            {availableDeps.length > 0 && (
              <Select
                aria-label={t("tasks.addDep")}
                value=""
                disabled={live}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId && !blockedBy.includes(nextId)) set({ blockedBy: [...blockedBy, nextId] });
                }}
              >
                <option value="">{t("tasks.addDep")}</option>
                {availableDeps.map((item) => (
                  <option key={item.id} value={item.id}>
                    {shownTitle(item.title)} ({t(`tasks.col.${item.status}`)})
                  </option>
                ))}
              </Select>
            )}
          </div>
        </Field>
      )}
      {engines.length > 0 && (
        <LaunchOptionsFields
          engines={engines}
          baseEngineId={agent?.engine}
          allowEngineOverride
          collapsible
          disabled={live}
          value={{
            engine: fields.engine,
            model: fields.model,
            effort: fields.effort,
            cliMode: fields.cliMode,
            agyOrchestrator: fields.agyOrchestrator,
          }}
          onChange={(patch) => set(patch)}
          testId="task-launch-opts"
        />
      )}
    </div>
  );
}
