import { AudioLines, Check, FolderPlus, Inbox, Pencil, Send, Trash2, X } from "lucide-react";
import { useState } from "react";
import type { RambleItem, RambleTargetKind } from "../../../shared/api.js";
import { formatRambleForViby } from "../../../shared/rambles.js";
import { call, useRambles, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input, Sheet } from "../../components/ui.js";
import { addToDraft } from "../../drafts.js";
import { useT } from "../../i18n/index.js";
import { useShownText } from "../../privacy.js";
import { useAction, useDeleted, useToast } from "../../state.js";

/** Compact header button in Viby and the Quick Bar showing waiting RambleVibes inbox prompts. */
export function RambleInboxButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className={`viby-chip ramble-inbox-pill${count > 0 ? " has-items" : ""}`}
      aria-label={count > 0 ? t.count("orch.ramble.count", count) : t("orch.ramble.title")}
      {...tipProps(t("orch.ramble.title"))}
      onClick={onOpen}
    >
      <Inbox size={12} />
      <span>{count > 0 ? `${t("orch.ramble.title")} · ${count}` : t("orch.ramble.title")}</span>
    </button>
  );
}

/** Slide-over sheet displaying distilled RambleVibes prompts waiting for review, edit, send, or delete. */
export function RambleInboxSheet({ onClose, onLoad }: { onClose: () => void; /** Its words went into the message box: show that. */ onLoad?: () => void }) {
  const t = useT();
  const { push, fail } = useToast();
  const deletedToast = useDeleted();
  const shownText = useShownText();
  const items = useRambles().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [draftKind, setDraftKind] = useState<RambleTargetKind>("general");
  const [draftWorkspaceId, setDraftWorkspaceId] = useState("");
  const [draftTargetName, setDraftTargetName] = useState("");

  const [sendItem, sending] = useAction(async (id: string) => {
    const result = await call("rambles.sendToViby", id);
    push("info", t("orch.ramble.sent"));
    deletedToast(t("orch.ramble.title"), result.deleted);
    onClose();
  }, t("orch.failed"));

  const [saveEdit, saving] = useAction(async (id: string) => {
    await call("rambles.update", id, {
      title: draftTitle,
      prompt: draftPrompt,
      targetKind: draftKind,
      workspaceId: draftKind === "existing" ? draftWorkspaceId || null : null,
      targetName: draftKind === "new" ? draftTargetName : "",
    });
    setEditingId(null);
  }, t("orch.failed"));

  const [clearAll, clearing] = useAction(async () => {
    const deleted = await call("rambles.clear");
    deletedToast(t("orch.ramble.title"), deleted);
  }, t("orch.failed"));

  const startEdit = (item: RambleItem) => {
    setEditingId(item.id);
    setDraftTitle(item.title);
    setDraftPrompt(item.prompt);
    setDraftKind(item.targetKind);
    setDraftWorkspaceId(item.workspaceId ?? workspaces[0]?.id ?? "");
    setDraftTargetName(item.targetKind === "new" ? item.targetName : "");
  };

  const targetBadge = (item: RambleItem) => {
    if (item.targetKind === "existing" && item.targetName) {
      return <span className="ramble-badge existing">{shownText(item.targetName)}</span>;
    }
    if (item.targetKind === "new" && item.targetName) {
      return (
        <span className="ramble-badge is-new">
          <FolderPlus size={11} />
          {t("orch.ramble.newProject", { name: shownText(item.targetName) })}
        </span>
      );
    }
    return <span className="ramble-badge">{t("orch.ramble.general")}</span>;
  };

  const formatWhen = (iso: string) => {
    const stamp = Date.parse(iso);
    if (Number.isNaN(stamp)) return "";
    return new Date(stamp).toLocaleString(t.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  };

  return (
    <Sheet onClose={onClose} width={560} label={t("orch.ramble.title")}>
      <div className="vstack ramble-sheet">
        <div className="row" style={{ gap: 8 }}>
          <Inbox size={16} className="accent" />
          <strong className="grow">{t("orch.ramble.title")}</strong>
          {items.length > 1 && (
            <Button size="sm" variant="ghost" busy={clearing} onClick={() => void clearAll()}>
              {t("orch.ramble.clearAll")}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={onClose} />
        </div>

        {items.length === 0 ? (
          <div className="ramble-empty">
            <AudioLines size={24} className="faint" />
            <strong>{t("orch.ramble.empty")}</strong>
            <p className="small faint">{t("orch.ramble.emptyHint")}</p>
          </div>
        ) : (
          <div className="vstack ramble-list">
            {items.map((item) => {
              const editing = editingId === item.id;
              const byParts = [item.distilledBy.engineLabel, item.distilledBy.model, item.distilledBy.effort].filter(Boolean).join(" · ");
              return (
                <article key={item.id} className="ramble-card">
                  {editing ? (
                    <div className="vstack" style={{ gap: 8 }}>
                      <Input
                        value={draftTitle}
                        onChange={(event) => setDraftTitle(event.target.value)}
                        aria-label={t("orch.ramble.edit")}
                      />
                      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                        <select
                          className="input ramble-select"
                          aria-label={t("orch.ramble.targetWorkspace")}
                          value={draftKind}
                          onChange={(event) => setDraftKind(event.target.value as RambleTargetKind)}
                        >
                          <option value="existing">{t("orch.ramble.targetWorkspace")}</option>
                          <option value="new">{t("orch.ramble.targetNewName")}</option>
                          <option value="general">{t("orch.ramble.general")}</option>
                        </select>
                        {draftKind === "existing" && (
                          <select
                            className="input ramble-select grow"
                            aria-label={t("orch.workspace")}
                            value={draftWorkspaceId}
                            onChange={(event) => setDraftWorkspaceId(event.target.value)}
                          >
                            {workspaces.map((ws) => (
                              <option key={ws.id} value={ws.id}>
                                {ws.name}
                              </option>
                            ))}
                          </select>
                        )}
                        {draftKind === "new" && (
                          <Input
                            className="grow"
                            value={draftTargetName}
                            placeholder={t("orch.ramble.targetNewName")}
                            onChange={(event) => setDraftTargetName(event.target.value)}
                          />
                        )}
                      </div>
                      <textarea
                        className="input mono ramble-edit-area"
                        value={draftPrompt}
                        onChange={(event) => setDraftPrompt(event.target.value)}
                        rows={6}
                      />
                      <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                        <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>
                          {t("common.cancel")}
                        </Button>
                        <Button size="sm" variant="primary" icon={Check} busy={saving} onClick={() => void saveEdit(item.id)}>
                          {t("common.save")}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="ramble-card-head">
                        <strong className="ramble-card-title">{shownText(item.title)}</strong>
                        {targetBadge(item)}
                      </div>
                      <div className="small faint ramble-card-meta">
                        <span>{formatWhen(item.recordedAt || item.createdAt)}</span>
                        {byParts && <span>{t("orch.ramble.distilledBy", { by: byParts })}</span>}
                      </div>
                      <p className="ramble-card-prompt">{shownText(item.prompt)}</p>
                      <details className="ramble-transcript">
                        <summary className="small faint">{t("orch.ramble.transcript")}</summary>
                        <p className="small muted">{shownText(item.transcript)}</p>
                      </details>
                      <div className="row ramble-card-actions">
                        <Button size="sm" variant="primary" icon={Send} busy={sending} onClick={() => void sendItem(item.id)}>
                          {t("orch.ramble.sendToViby")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            addToDraft("orchestrator", formatRambleForViby(item));
                            onLoad?.();
                            onClose();
                          }}
                        >
                          {t("orch.ramble.loadInBox")}
                        </Button>
                        <span className="grow" />
                        <Button size="sm" variant="ghost" icon={Pencil} tip={t("orch.ramble.edit")} onClick={() => startEdit(item)} />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Trash2}
                          tip={t("common.delete")}
                          onClick={() => {
                            void call("rambles.delete", item.id)
                              .then((deleted) => deletedToast(item.title, deleted))
                              .catch((error: unknown) => fail(error, t("orch.failed")));
                          }}
                        />
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </Sheet>
  );
}
