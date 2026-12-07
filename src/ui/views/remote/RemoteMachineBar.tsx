import { Check, Laptop, Monitor, MoreHorizontal, PanelRight, Pencil, Plus, RefreshCw, ShieldAlert, Trash2, X } from "lucide-react";
import { type ClipboardEvent, type FormEvent, useMemo, useRef, useState } from "react";
import { normalizeRemoteUrl, parseRemotePairInput, type RemoteMachine, type SyncMachine } from "../../../shared/api.js";
import { call } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Chip, cx, Field, Input, Menu, Modal, Notice, Popover } from "../../components/ui.js";
import { useT, type Translator } from "../../i18n/index.js";
import { Rich } from "../../i18n/Rich.js";
import { maskAddress, PrivacyPill, usePrivacy } from "../../privacy.js";
import { useAction, useDeleted, useToast } from "../../state.js";

/** Masks a remote machine's custom name or hostname when Privacy / Streamer Mode is active. */
export function maskMachineName(name: string | null | undefined): string {
  if (!name || !name.trim()) return "—";
  return "••••••";
}

export function shownMachineName(name: string | null | undefined, privacyOn: boolean): string {
  const clean = (name ?? "").trim();
  if (!clean) return "—";
  return privacyOn ? maskMachineName(clean) : clean;
}

/** Synced peers advertising a Tailscale Serve `remoteUrl` that are not yet paired in Remote. */
export function unpairedSyncSuggestions(
  syncMachines: readonly SyncMachine[],
  pairedMachines: readonly RemoteMachine[],
): SyncMachine[] {
  return syncMachines.filter((sm) => {
    if (!sm.remoteUrl) return false;
    const normSync = normalizeRemoteUrl(sm.remoteUrl);
    if (!normSync) return false;
    return !pairedMachines.some(
      (pm) => (pm.syncDeviceId && pm.syncDeviceId === sm.id) || normalizeRemoteUrl(pm.url) === normSync,
    );
  });
}

export function remoteStateLabel(machine: RemoteMachine, t: Translator): string {
  switch (machine.state) {
    case "working":
      return t("remote.state.working", { count: Math.max(1, machine.workingCount) });
    case "waiting":
      return t("remote.state.waiting", { count: Math.max(1, machine.waitingCount) });
    case "idle":
      return t("remote.state.idle");
    case "locked":
      return t("remote.state.locked");
    case "unpaired":
      return t("remote.state.unpaired");
    default:
      return t("remote.state.offline");
  }
}

export function AddMachineForm({
  machines,
  syncMachines,
  strictOffline,
  initialAddress = "",
  initialName = "",
  onPaired,
  onCancel,
}: {
  machines: readonly RemoteMachine[];
  syncMachines: readonly SyncMachine[];
  strictOffline: boolean;
  initialAddress?: string;
  initialName?: string;
  onPaired: (machine: RemoteMachine) => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const { fail } = useToast();
  const codeInputRef = useRef<HTMLInputElement>(null);

  const [address, setAddress] = useState(initialAddress);
  const [code, setCode] = useState("");
  const [name, setName] = useState(initialName);
  const [syncDeviceId, setSyncDeviceId] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const suggestions = useMemo(() => unpairedSyncSuggestions(syncMachines, machines), [syncMachines, machines]);
  const embeddedPair = useMemo(() => parseRemotePairInput(address, ""), [address]);

  const handleAddressPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
    if (!text || (!text.includes("#pair=") && !text.includes("?pair="))) return;
    const parsed = parseRemotePairInput(text);
    if (!parsed) return;
    event.preventDefault();
    setAddress(parsed.url);
    setCode(parsed.code);
    setFieldError(null);
  };

  const handleUseSuggestion = (sm: SyncMachine) => {
    if (!sm.remoteUrl) return;
    setAddress(sm.remoteUrl);
    if (!name.trim()) setName(sm.name);
    setSyncDeviceId(sm.id);
    setFieldError(null);
    codeInputRef.current?.focus();
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (strictOffline || busy) return;
    const parsed = parseRemotePairInput(address, code);
    if (!parsed) {
      setFieldError(t("remote.invalidInput"));
      return;
    }
    const duplicate = machines.find(
      (m) => normalizeRemoteUrl(m.url) === parsed.url && m.state !== "unpaired",
    );
    if (duplicate) {
      setFieldError(t("remote.alreadyPaired"));
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      const paired = await call("remote.pair", {
        address,
        ...(code.trim() ? { code: code.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(syncDeviceId ? { syncDeviceId } : {}),
      });
      onPaired(paired);
    } catch (error) {
      fail(error, t("remote.pairFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="remote-pair-form vstack" style={{ gap: 14 }} onSubmit={(e) => void handleSubmit(e)}>
      {strictOffline && (
        <Notice tone="warn" icon={ShieldAlert}>
          {t("remote.offlineBanner")}
        </Notice>
      )}
      <p className="muted" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        <Rich text={t("remote.addLead")} />
      </p>

      {suggestions.length > 0 && (
        <div className="remote-suggested vstack" style={{ gap: 8 }}>
          <div className="vstack" style={{ gap: 2 }}>
            <strong style={{ fontSize: "var(--fs-sm)" }}>{t("remote.suggestedTitle")}</strong>
            <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
              {t("remote.suggestedHint")}
            </span>
          </div>
          <div className="vstack" style={{ gap: 6 }}>
            {suggestions.map((sm) => (
              <div key={sm.id} className="remote-suggested-row hstack" style={{ gap: 8 }}>
                <Laptop size={14} className="accent-text" aria-hidden />
                <div className="vstack grow" style={{ gap: 1, minWidth: 0 }}>
                  <span className={cx("truncate", privacyOn && "privacy-masked")} style={{ fontWeight: 600 }}>
                    {shownMachineName(sm.name, privacyOn)}
                  </span>
                  <span className={cx("mono faint truncate", privacyOn && "privacy-masked")} style={{ fontSize: "var(--fs-xs)" }}>
                    {privacyOn ? maskAddress(sm.remoteUrl ?? "") : sm.remoteUrl}
                  </span>
                </div>
                <Button size="sm" onClick={() => handleUseSuggestion(sm)}>
                  {t("remote.useMachine")}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      <Field label={t("remote.addressLabel")} error={fieldError ?? undefined}>
        <Input
          value={address}
          onChange={(e) => {
            const next = e.target.value;
            setAddress(next);
            if (fieldError) setFieldError(null);
            if (syncDeviceId) {
              const matched = syncMachines.find((sm) => sm.id === syncDeviceId);
              if (matched?.remoteUrl && normalizeRemoteUrl(next) !== normalizeRemoteUrl(matched.remoteUrl)) {
                setSyncDeviceId(null);
              }
            }
          }}
          onPaste={handleAddressPaste}
          placeholder={t("remote.addressPlaceholder")}
          invalid={Boolean(fieldError)}
          disabled={strictOffline || busy}
          autoFocus={!initialAddress}
          className={cx("mono", privacyOn && address.trim() !== "" && "privacy-masked")}
        />
      </Field>

      <div className="remote-pair-grid">
        <Field label={t("remote.codeLabel")}>
          <Input
            ref={codeInputRef}
            type={privacyOn ? "password" : "text"}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              if (fieldError) setFieldError(null);
            }}
            placeholder={embeddedPair ? "✓ #pair=…" : t("remote.codePlaceholder")}
            disabled={strictOffline || busy}
            autoFocus={Boolean(initialAddress)}
            className="mono"
          />
        </Field>
        <Field label={t("remote.nameLabel")}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={strictOffline || busy}
          />
        </Field>
      </div>

      <div className="hstack" style={{ gap: 8, justifyContent: "flex-end" }}>
        {onCancel && (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </Button>
        )}
        <Button type="submit" variant="primary" busy={busy} disabled={strictOffline}>
          {t("remote.pairAction")}
        </Button>
      </div>
    </form>
  );
}

export function RemoteMachineBar({
  machines,
  syncMachines,
  selectedId,
  strictOffline,
  drawerOpen,
  onSelect,
  onToggleDrawer,
  onPaired,
  onRemoved,
  repairTarget,
  onCloseRepair,
}: {
  machines: readonly RemoteMachine[];
  syncMachines: readonly SyncMachine[];
  selectedId: string | null;
  strictOffline: boolean;
  drawerOpen: boolean;
  onSelect: (machineId: string) => void;
  onToggleDrawer: () => void;
  onPaired: (machine: RemoteMachine) => void;
  onRemoved?: (machineId: string) => void;
  repairTarget?: RemoteMachine | null;
  onCloseRepair?: () => void;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const deletedToast = useDeleted();
  const [addOpen, setAddOpen] = useState(false);
  const [menuTarget, setMenuTarget] = useState<{ machine: RemoteMachine; anchor: HTMLElement } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const [renameMachine, renaming] = useAction(
    async (id: string, nextName: string) => {
      const clean = nextName.trim();
      setRenamingId(null);
      if (!clean) return;
      await call("remote.rename", id, clean);
    },
    t("remote.renameFailed"),
  );

  const [removeMachine] = useAction(
    async (machine: RemoteMachine) => {
      const label = shownMachineName(machine.name, privacyOn);
      const deleted = await call("remote.remove", machine.id);
      deletedToast(t("remote.removed", { name: label }), deleted);
      onRemoved?.(machine.id);
    },
    t("remote.removeFailed"),
  );

  const [probeOne] = useAction(
    async (machineId: string) => {
      await call("remote.probe", machineId);
    },
    t("common.failed"),
  );

  const selected = machines.find((m) => m.id === selectedId) ?? null;
  const activeSessionCount = selected ? selected.workingCount + selected.waitingCount : 0;
  const modalMachine = repairTarget ?? null;
  const showModal = addOpen || Boolean(modalMachine);

  const closeModal = () => {
    setAddOpen(false);
    onCloseRepair?.();
  };

  return (
    <header className="remote-bar">
      {machines.length === 0 ? (
        <div className="remote-bar-title hstack" style={{ gap: 8 }}>
          <Monitor size={16} className="accent-text" aria-hidden />
          <strong>{t("remote.title")}</strong>
        </div>
      ) : (
        <div className="remote-tabs" role="tablist" aria-label={t("remote.title")}>
          {machines.map((machine) => {
            const active = machine.id === selectedId;
            const displayName = shownMachineName(machine.name, privacyOn);
            const displayUrl = privacyOn ? maskAddress(machine.url) : machine.url;
            const stateLabel = remoteStateLabel(machine, t);

            if (renamingId === machine.id) {
              return (
                <div key={machine.id} className="remote-tab-edit hstack" style={{ gap: 4 }}>
                  <Input
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    autoFocus
                    disabled={renaming}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") void renameMachine(machine.id, renameDraft);
                      else if (e.key === "Escape") setRenamingId(null);
                    }}
                  />
                  <Button size="sm" variant="ghost" icon={Check} tip={t("common.save")} onClick={() => void renameMachine(machine.id, renameDraft)} />
                  <Button size="sm" variant="ghost" icon={X} tip={t("common.cancel")} onClick={() => setRenamingId(null)} />
                </div>
              );
            }

            return (
              <div key={machine.id} className={cx("remote-tab", active && "active")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="remote-tab-btn"
                  {...tipProps(`${displayName} · ${displayUrl} · ${stateLabel}`)}
                  onClick={() => onSelect(machine.id)}
                  onDoubleClick={() => {
                    if (privacyOn) return;
                    setRenameDraft(machine.name);
                    setRenamingId(machine.id);
                  }}
                >
                  <span className={cx("remote-dot", machine.state)} aria-label={stateLabel} />
                  <span className={cx("remote-tab-name truncate", privacyOn && "privacy-masked")}>{displayName}</span>
                  <span className="remote-tab-state faint">{stateLabel}</span>
                  {machine.readOnly && <Chip tone="warn">{t("remote.readOnlyBadge")}</Chip>}
                </button>
                <button
                  type="button"
                  className="remote-tab-more"
                  aria-label={t("common.edit")}
                  {...tipProps(displayUrl)}
                  onClick={(e) => setMenuTarget(menuTarget?.machine.id === machine.id ? null : { machine, anchor: e.currentTarget })}
                >
                  <MoreHorizontal size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <span className="grow" />

      <div className="remote-bar-actions hstack" style={{ gap: 6 }}>
        <PrivacyPill />
        {machines.length > 0 && (
          <Button size="sm" icon={Plus} disabled={strictOffline} onClick={() => setAddOpen(true)}>
            {t("remote.addMachine")}
          </Button>
        )}
        {machines.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            icon={PanelRight}
            pressed={drawerOpen}
            tip={t("remote.toggleDrawer")}
            onClick={onToggleDrawer}
          >
            {activeSessionCount > 0 ? String(activeSessionCount) : undefined}
          </Button>
        )}
      </div>

      {menuTarget && (
        <Popover anchor={menuTarget.anchor} align="end" onClose={() => setMenuTarget(null)}>
          <Menu
            onClose={() => setMenuTarget(null)}
            items={[
              {
                label: t("common.rename"),
                icon: Pencil,
                disabled: privacyOn,
                onSelect: () => {
                  setRenameDraft(menuTarget.machine.name);
                  setRenamingId(menuTarget.machine.id);
                },
              },
              {
                label: t("common.refresh"),
                icon: RefreshCw,
                disabled: strictOffline,
                onSelect: () => void probeOne(menuTarget.machine.id),
              },
              "sep",
              {
                label: t("common.remove"),
                icon: Trash2,
                danger: true,
                onSelect: () => void removeMachine(menuTarget.machine),
              },
            ]}
          />
        </Popover>
      )}

      {showModal && (
        <Modal title={t("remote.addTitle")} icon={Monitor} onClose={closeModal}>
          <AddMachineForm
            machines={machines}
            syncMachines={syncMachines}
            strictOffline={strictOffline}
            initialAddress={modalMachine?.url ?? ""}
            initialName={modalMachine?.name ?? ""}
            onCancel={closeModal}
            onPaired={(machine) => {
              closeModal();
              onPaired(machine);
            }}
          />
        </Modal>
      )}
    </header>
  );
}
