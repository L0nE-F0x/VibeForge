import { FolderPlus, Play, Plus } from "lucide-react";
import { useRef } from "react";
import type { TaskView } from "../../../shared/api.js";
import { call, useSettings } from "../../api.js";
import { estimateTermSize } from "../../components/Terminal.js";
import { Button, Notice } from "../../components/ui.js";
import { forgetDraft } from "../../drafts.js";
import { useT } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { useAction, useNav, useToast } from "../../state.js";
import { useSaveShortcut } from "../Agents.js";
import { BriefFields, SetupFields } from "./fields.js";
import { useAllowFolder } from "./task-actions.js";
import { useNewTaskForm } from "./task-form.js";
import { PAGE_TOP } from "./TaskPage.js";

/** A blank task. Create keeps it under To do; Create and execute starts it too. What is typed is kept until one of them. */
export function NewTask({ onCreated }: { onCreated: (task: TaskView) => void }) {
  const t = useT();
  const { go } = useNav();
  const { push, fail } = useToast();
  const form = useNewTaskForm();
  const { fields, agent, workspace, outside } = form;
  const fontSize = useSettings().data?.terminalFontSize ?? 13;
  const page = useRef<HTMLDivElement>(null);
  const [allow, allowing] = useAllowFolder(form);
  // Not before it is known whether it gets a copy of its own: started a moment sooner, it would work in the folder itself.
  const ready = Boolean(fields.title.trim()) && form.settled;
  const [create, creating] = useAction(async (start: boolean) => {
    const size = estimateTermSize(page.current, fontSize, PAGE_TOP);
    const saved = await call("tasks.save", form.input());
    forgetDraft("task:new");
    onCreated(saved);
    if (!start) return;
    // The task is there either way: an Execute that fails says why, and can be tried again on its page.
    try {
      const result = await call("tasks.execute", saved.id, size);
      if ("queued" in result) push("info", t("turns.queued", { names: result.behind.join(", ") }), t("turns.queuedBody"));
    } catch (error) {
      fail(error, t("tasks.executeFailed"));
    }
  }, t("tasks.saveFailed"));
  useSaveShortcut(() => void create(false), ready && !creating);

  return (
    <div className="main task-page" ref={page}>
      <div className="page-head">
        <h1 className="grow truncate">{t("tasks.new")}</h1>
        <Button variant="ghost" onClick={() => go({ view: "tasks" })}>
          {t("common.cancel")}
        </Button>
        <Button icon={Plus} busy={creating} disabled={!ready} kbd={shortcutKeys("form.save")} tip={t("tasks.createTip")} onClick={() => void create(false)}>
          {t("tasks.create")}
        </Button>
        <Button variant="primary" icon={Play} busy={creating} disabled={!ready || !agent || !workspace || outside} tip={t("tasks.createRunTip")} onClick={() => void create(true)}>
          {t("tasks.createRun")}
        </Button>
      </div>
      {outside && agent && workspace && (
        <div className="task-notes">
          <Notice tone="warn">
            <div className="hstack wrap">
              <span className="grow">{t("tasks.blockerNote", { blocker: t("tasks.blocker.outside-places") })}</span>
              <Button size="sm" icon={FolderPlus} busy={allowing} onClick={() => void allow()}>
                {t("tasks.allow", { agent: agent.name, workspace: workspace.name })}
              </Button>
            </div>
          </Notice>
        </div>
      )}
      <div className="page-body">
        <div className="task-columns">
          <div className="task-main">
            <BriefFields form={form} autoFocus />
          </div>
          <aside className="task-aside">
            <section className="task-section">
              <div className="task-section-head">
                <h2>{t("tasks.setup")}</h2>
              </div>
              <SetupFields form={form} task={null} />
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
