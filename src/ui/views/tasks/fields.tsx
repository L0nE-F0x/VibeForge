import { useLayoutEffect, useRef } from "react";
import type { TaskView } from "../../../shared/api.js";
import { useEngines } from "../../api.js";
import { LaunchOptionsFields } from "../../components/LaunchOptionsFields.js";
import { useT } from "../../i18n/index.js";
import { Field, Input, Select, TextArea, Toggle } from "../../components/ui.js";
import type { TaskForm } from "./task-form.js";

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
  const { fields, set, agent, agents, workspaces, outside } = form;
  // Its copy is of this workspace's repository, so neither can change under it.
  const fixed = Boolean(task?.copy);
  const live = Boolean(task?.lastRun?.live);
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
