import { Monitor, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { RemoteDeskPayload, RemoteMachine, RemoteOrchestratorPayload, SyncMachine } from "../../shared/api.js";
import { call, useRemoteMachines, useSettings, useSync } from "../api.js";
import { Notice, ShortAgo, Skeleton, cx } from "../components/ui.js";
import { Welcome, WelcomeList, WelcomeRow } from "../components/Welcome.js";
import { useT } from "../i18n/index.js";
import { Rich } from "../i18n/Rich.js";
import { usePrivacy } from "../privacy.js";
import { useDropMissing, useNav, useToast, type Route } from "../state.js";
import { pollWhileShown } from "../visible-poll.js";
import { queueVibyAttachment } from "./orchestrator/VibyComposer.js";
import { RemoteCanvas } from "./remote/RemoteCanvas.js";
import { AddMachineForm, RemoteMachineBar, remoteStateLabel, shownMachineName } from "./remote/RemoteMachineBar.js";
import { RemoteSideDrawer, type RemoteDrawerTab } from "./remote/RemoteSideDrawer.js";

const DRAWER_STORAGE_KEY = "vf.remoteDrawerOpen";

function initialDrawerOpen(): boolean {
  try {
    const saved = localStorage.getItem(DRAWER_STORAGE_KEY);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    /* ignore */
  }
  if (typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < 960) {
    return false;
  }
  return true;
}

export function RemoteView({
  route,
  initialMachines,
  initialSyncMachines,
  initialStrictOffline,
  initialDesk,
  initialOrchestrator,
}: {
  route?: Extract<Route, { view: "remote" }>;
  initialMachines?: readonly RemoteMachine[];
  initialSyncMachines?: readonly SyncMachine[];
  initialStrictOffline?: boolean;
  initialDesk?: RemoteDeskPayload | null;
  initialOrchestrator?: RemoteOrchestratorPayload | null;
}) {
  const t = useT();
  const { go, replace } = useNav();
  const { push } = useToast();
  const { active: privacyOn } = usePrivacy();

  const remoteQuery = useRemoteMachines();
  const syncData = useSync().data;
  const settings = useSettings().data;

  const machines = initialMachines ?? remoteQuery.data ?? [];
  const loaded = initialMachines !== undefined || remoteQuery.loaded;
  const syncMachines = initialSyncMachines ?? syncData?.machines ?? [];
  const strictOffline = initialStrictOffline ?? Boolean(settings?.security.strictOffline);

  const requestedId = route?.machineId;
  const matched = requestedId ? machines.find((m) => m.id === requestedId) : undefined;
  // Nothing opens by itself: a machine's screen connects once you choose it.
  const selected = matched ?? null;

  useDropMissing(loaded && machines.length > 0, Boolean(requestedId && !matched), { view: "remote" });

  const [drawerOpen, setDrawerOpen] = useState<boolean>(initialDrawerOpen);
  const [drawerTab, setDrawerTab] = useState<RemoteDrawerTab>("sessions");
  const [vibyAttachmentsByMachine, setVibyAttachmentsByMachine] = useState<Record<string, string[]>>({});
  const [repairTarget, setRepairTarget] = useState<RemoteMachine | null>(null);

  useEffect(() => {
    if (strictOffline || machines.length === 0 || typeof document === "undefined" || typeof window === "undefined" || !window.vibeforge) {
      return;
    }
    return pollWhileShown(() => {
      void call("remote.probe").catch(() => undefined);
    }, 10_000);
  }, [machines.length, strictOffline]);

  const toggleDrawer = useCallback(() => {
    setDrawerOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(DRAWER_STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const selectMachine = useCallback(
    (machineId: string) => {
      replace({ view: "remote", machineId });
    },
    [replace],
  );

  const handlePaired = useCallback(
    (machine: RemoteMachine) => {
      replace({ view: "remote", machineId: machine.id });
    },
    [replace],
  );

  const handleSnapLocal = useCallback(
    (dataUrl: string) => {
      queueVibyAttachment(dataUrl);
      push("success", t("remote.snappedLocal"));
      go({ view: "orchestrator" });
    },
    [go, push, t],
  );

  const handleSnapRemote = useCallback(
    (dataUrl: string) => {
      if (!selected) return;
      const machineId = selected.id;
      const label = shownMachineName(selected.name, privacyOn);
      setVibyAttachmentsByMachine((prev) => {
        const cur = prev[machineId] ?? [];
        if (cur.length >= 4) return prev;
        return { ...prev, [machineId]: [...cur, dataUrl] };
      });
      setDrawerOpen(true);
      setDrawerTab("viby");
      push("success", t("remote.snappedRemote", { name: label }));
    },
    [privacyOn, push, selected, t],
  );

  const selectedAttachments = selected ? (vibyAttachmentsByMachine[selected.id] ?? []) : [];
  const updateSelectedAttachments = useCallback(
    (next: string[]) => {
      if (!selected) return;
      setVibyAttachmentsByMachine((prev) => ({ ...prev, [selected.id]: next }));
    },
    [selected],
  );

  return (
    <div className="view remote-view">
      <RemoteMachineBar
        machines={machines}
        syncMachines={syncMachines}
        selectedId={selected?.id ?? null}
        strictOffline={strictOffline}
        drawerOpen={drawerOpen}
        onSelect={selectMachine}
        onToggleDrawer={toggleDrawer}
        onPaired={handlePaired}
        repairTarget={repairTarget}
        onCloseRepair={() => setRepairTarget(null)}
      />

      {strictOffline && machines.length > 0 && (
        <div className="remote-offline-banner">
          <Notice tone="warn" icon={ShieldAlert}>
            {t("remote.offlineBanner")}
          </Notice>
        </div>
      )}

      {!loaded ? (
        <div className="main">
          <Skeleton page rows={5} />
        </div>
      ) : machines.length > 0 && !selected ? (
        <RemoteWelcome machines={machines} onOpen={selectMachine} />
      ) : machines.length === 0 || !selected ? (
        <div className="remote-empty-wrap">
          <div className="remote-empty-inner vstack" style={{ gap: 20 }}>
            <div className="remote-empty-hero vstack" style={{ gap: 8 }}>
              <div className="empty-icon" style={{ margin: "0 auto" }}>
                <Monitor size={24} strokeWidth={1.8} />
              </div>
              <h2 style={{ margin: 0 }}>{t("remote.emptyTitle")}</h2>
              <p className="muted" style={{ margin: 0 }}>
                <Rich text={t("remote.emptyBody")} />
              </p>
            </div>

            <div className="card remote-empty-pair-card vstack" style={{ gap: 12 }}>
              <h3 style={{ margin: 0, fontSize: "var(--fs-md)" }}>{t("remote.addTitle")}</h3>
              <AddMachineForm
                machines={machines}
                syncMachines={syncMachines}
                strictOffline={strictOffline}
                onPaired={handlePaired}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="remote-workspace">
          <RemoteCanvas
            machine={selected}
            strictOffline={strictOffline}
            onSnapLocal={handleSnapLocal}
            onSnapRemote={handleSnapRemote}
            onRequestRepair={(m) => setRepairTarget(m)}
          />
          <RemoteSideDrawer
            machine={selected}
            open={drawerOpen}
            tab={drawerTab}
            onTabChange={setDrawerTab}
            strictOffline={strictOffline}
            vibyAttachments={selectedAttachments}
            onChangeVibyAttachments={updateSelectedAttachments}
            initialDesk={initialDesk}
            initialOrchestrator={initialOrchestrator}
          />
        </div>
      )}
    </div>
  );
}

/** Remote with no machine chosen: the paired machines, the ones with something going on first. */
function RemoteWelcome({ machines, onOpen }: { machines: readonly RemoteMachine[]; onOpen: (machineId: string) => void }) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const rank = (machine: RemoteMachine) => (machine.state === "waiting" ? 0 : machine.state === "working" ? 1 : machine.state === "offline" || machine.state === "unpaired" ? 3 : 2);
  const sorted = [...machines].sort((a, b) => rank(a) - rank(b) || (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? ""));
  return (
    <div className="main">
      <Welcome icon={Monitor} title={t("remote.welcomeTitle")} body={t("remote.welcomeBody")}>
        <WelcomeList
          title={t("remote.welcomeList")}
          items={sorted}
          limit={8}
          row={(machine) => (
            <WelcomeRow
              key={machine.id}
              icon={<span className={cx("remote-dot", machine.state)} aria-hidden />}
              title={<span className={cx(privacyOn && "privacy-masked")}>{shownMachineName(machine.name, privacyOn)}</span>}
              meta={remoteStateLabel(machine, t)}
              end={machine.lastSeenAt ? <ShortAgo iso={machine.lastSeenAt} /> : undefined}
              wants={machine.state === "waiting"}
              onClick={() => onOpen(machine.id)}
            />
          )}
        />
      </Welcome>
    </div>
  );
}
