import { Globe, Play, Plus, RotateCw, Send, Server, Square, TerminalSquare, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { LiveSession, PlaybookService, Workspace, WorkspaceServiceConfig } from "../../../shared/api.js";
import { extractLocalUrls } from "../../../shared/playbooks.js";
import { call } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input, Menu, Popover, type MenuEntry } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useAction, useConfirm, useNav, useToast } from "../../state.js";
import { isCodingCli } from "./useWorkspacePanes.js";

/**
 * Workspace Playbooks & Companion Services popover: lists saved services, `.vibeforge/playbook.yaml`,
 * and read-only auto-discovered commands (`package.json`, `Makefile`, `Cargo.toml`, `pyproject.toml`,
 * `docker-compose.yml`). Never auto-runs on workspace open; high-risk commands prompt before starting.
 */
export function ServicesPopover({
  workspace,
  live,
  anchor,
  onClose,
  onOpenUrl,
}: {
  workspace: Workspace;
  live: LiveSession[];
  anchor: HTMLElement;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
}) {
  const t = useT();
  const confirm = useConfirm();
  const { go } = useNav();
  const { push, fail } = useToast();
  const [services, setServices] = useState<PlaybookService[]>([]);
  const [loading, setLoading] = useState(true);
  const [detectedUrls, setDetectedUrls] = useState<Record<string, string[]>>({});
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newCommand, setNewCommand] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [sendMenu, setSendMenu] = useState<{ ptyId: string; serviceName: string; anchor: HTMLElement } | null>(null);

  const loadPlaybook = useCallback(() => {
    setLoading(true);
    void call("workspaces.playbook", workspace.id)
      .then((list) => {
        setServices(list);
        setLoading(false);
      })
      .catch((error) => {
        setLoading(false);
        fail(error);
      });
  }, [workspace.id, fail]);

  useEffect(() => {
    loadPlaybook();
  }, [loadPlaybook, workspace.services]);

  const runningByService = useMemo(() => {
    const map = new Map<string, LiveSession>();
    for (const session of live) {
      if (session.workspaceId === workspace.id && session.serviceId) {
        map.set(session.serviceId, session);
      }
    }
    return map;
  }, [live, workspace.id]);

  // Scan snapshots of running services for live localhost URLs so the user can open them in one click.
  useEffect(() => {
    const activeSessions = [...runningByService.values()];
    if (!activeSessions.length) return;
    let alive = true;
    const scan = async () => {
      const next: Record<string, string[]> = {};
      await Promise.all(
        activeSessions.map(async (session) => {
          try {
            const snap = await call("pty.snapshot", session.ptyId);
            const urls = extractLocalUrls(snap.plain.slice(-8000));
            if (urls.length) next[session.ptyId] = urls;
          } catch {
            /* service may have exited */
          }
        }),
      );
      if (alive) setDetectedUrls(next);
    };
    void scan();
    const timer = window.setInterval(() => void scan(), 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [runningByService]);

  const cliTargets = useMemo(
    () =>
      live
        .filter((item) => isCodingCli(item))
        .sort((a, b) => Number(b.workspaceId === workspace.id) - Number(a.workspaceId === workspace.id)),
    [live, workspace.id],
  );

  const [startService] = useAction(async (service: PlaybookService) => {
    if (service.risk === "confirm" && service.source !== "workspace") {
      const ok = await confirm({
        title: t("services.confirmTitle", { name: service.name }),
        body: t("services.confirmBody", { command: service.command }),
        confirm: t("services.start"),
      });
      if (!ok) return;
    }
    await call("workspaces.runService", workspace.id, {
      id: service.id,
      name: service.name,
      command: service.command,
      ...(service.cwd ? { cwd: service.cwd } : {}),
      ...(service.url ? { url: service.url } : {}),
    });
    push("success", t("services.started", { name: service.name }));
  }, t("services.startFailed"));

  const [stopService] = useAction(async (ptyId: string, name: string) => {
    await call("pty.kill", ptyId);
    push("info", t("services.stopped", { name }));
  }, t("services.stopFailed"));

  const [restartService] = useAction(async (service: PlaybookService, ptyId: string) => {
    await call("pty.kill", ptyId);
    await call("workspaces.runService", workspace.id, {
      id: service.id,
      name: service.name,
      command: service.command,
      ...(service.cwd ? { cwd: service.cwd } : {}),
      ...(service.url ? { url: service.url } : {}),
    });
    push("success", t("services.started", { name: service.name }));
  }, t("services.startFailed"));

  const [saveCustomService] = useAction(async () => {
    const name = newName.trim();
    const command = newCommand.trim();
    if (!name || !command) return;
    const nextItem: WorkspaceServiceConfig = {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "service",
      name,
      command,
      ...(newUrl.trim() ? { url: newUrl.trim() } : {}),
    };
    const merged = [...(workspace.services ?? []), nextItem];
    await call("workspaces.update", workspace.id, { services: merged });
    setNewName("");
    setNewCommand("");
    setNewUrl("");
    setAdding(false);
    loadPlaybook();
  }, t("common.saveFailed"));

  const [removeCustomService] = useAction(async (serviceId: string) => {
    const next = (workspace.services ?? []).filter((item) => item.id !== serviceId);
    await call("workspaces.update", workspace.id, { services: next });
    loadPlaybook();
  }, t("common.saveFailed"));

  const [sendOutputToCli] = useAction(async (servicePtyId: string, serviceName: string, targetPtyId: string) => {
    const snap = await call("pty.snapshot", servicePtyId);
    const lines = snap.plain
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .slice(-60);
    if (!lines.length) {
      push("info", t("services.noOutput"));
      return;
    }
    const payload = `Recent output from service "${serviceName}":\n\`\`\`\n${lines.join("\n")}\n\`\`\``;
    const res = await call("talk.sendDraft", null, targetPtyId, "selection", payload);
    if (res.sent) {
      push("success", t("services.sentOutput"));
      onClose();
    }
  }, t("services.sendFailed"));

  const sendMenuItems: MenuEntry[] = sendMenu
    ? [
        { heading: t("services.sendToCli") },
        ...(cliTargets.length
          ? cliTargets.map((target) => ({
              label: target.program || target.title.split(" · ")[0] || target.title,
              onSelect: () => void sendOutputToCli(sendMenu.ptyId, sendMenu.serviceName, target.ptyId),
            }))
          : [{ label: t("services.noCliRunning"), disabled: true, onSelect: () => undefined }]),
      ]
    : [];

  return (
    <Popover anchor={anchor} onClose={onClose} align="end" wide>
      <div className="services-pop" data-testid="services-popover">
        <div className="services-head">
          <span className="hstack" style={{ gap: 6 }}>
            <Server size={14} className="accent-text" />
            <strong>{t("services.title")}</strong>
          </span>
          <span className="grow" />
          <Button size="sm" variant="ghost" icon={Plus} onClick={() => setAdding((v) => !v)}>
            {t("services.add")}
          </Button>
        </div>

        {adding && (
          <form
            className="services-add-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveCustomService();
            }}
          >
            <Input
              value={newName}
              placeholder={t("services.namePlaceholder")}
              aria-label={t("services.namePlaceholder")}
              onChange={(event) => setNewName(event.target.value)}
            />
            <Input
              className="mono"
              value={newCommand}
              placeholder={t("services.commandPlaceholder")}
              aria-label={t("services.commandPlaceholder")}
              onChange={(event) => setNewCommand(event.target.value)}
            />
            <Input
              className="mono"
              value={newUrl}
              placeholder={t("services.urlPlaceholder")}
              aria-label={t("services.urlPlaceholder")}
              onChange={(event) => setNewUrl(event.target.value)}
            />
            <div className="hstack" style={{ gap: 6, justifyContent: "flex-end" }}>
              <Button size="sm" variant="ghost" type="button" onClick={() => setAdding(false)}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" variant="primary" type="submit" disabled={!newName.trim() || !newCommand.trim()}>
                {t("common.save")}
              </Button>
            </div>
          </form>
        )}

        <div className="services-list">
          {loading ? (
            <div className="faint" style={{ padding: 12, fontSize: "var(--fs-sm)" }}>
              {t("common.loading")}
            </div>
          ) : services.length === 0 ? (
            <div className="faint" style={{ padding: 12, fontSize: "var(--fs-sm)" }}>
              {t("services.empty")}
            </div>
          ) : (
            services.map((service) => {
              const running = runningByService.get(service.id);
              const urls = running ? (detectedUrls[running.ptyId] ?? (service.url ? [service.url] : [])) : service.url ? [service.url] : [];
              const primaryUrl = urls[0] ?? null;
              return (
                <div key={service.id} className={`services-row${running ? " is-running" : ""}`} data-testid={`service-row-${service.id}`}>
                  <div className="services-row-main">
                    <div className="hstack" style={{ gap: 6, minWidth: 0 }}>
                      <span className={`dot${running ? " running" : ""}`} aria-hidden />
                      <strong className="truncate">{service.name}</strong>
                      <span className="chip">{service.source}</span>
                    </div>
                    <div className="faint mono truncate" style={{ fontSize: "var(--fs-xs)" }} {...tipProps(service.command)}>
                      {service.command}
                    </div>
                    {primaryUrl && (
                      <div className="hstack wrap" style={{ gap: 4, marginTop: 2 }}>
                        <button
                          type="button"
                          className="chip accent mono"
                          onClick={() => {
                            onOpenUrl(primaryUrl);
                            onClose();
                          }}
                          {...tipProps(t("services.openUrl"))}
                        >
                          <Globe size={10} /> {primaryUrl.replace(/^https?:\/\//i, "")}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="hstack" style={{ gap: 2, flex: "none" }}>
                    {running ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={TerminalSquare}
                          tip={t("services.openTerminal")}
                          onClick={() => {
                            go({ view: "code", workspaceId: workspace.id, ptyId: running.ptyId });
                            onClose();
                          }}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Send}
                          tip={t("services.sendToCli")}
                          onClick={(event) => setSendMenu({ ptyId: running.ptyId, serviceName: service.name, anchor: event.currentTarget })}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={RotateCw}
                          tip={t("common.restart")}
                          onClick={() => void restartService(service, running.ptyId)}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Square}
                          tip={t("common.stop")}
                          onClick={() => void stopService(running.ptyId, service.name)}
                        />
                      </>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Play}
                          tip={t("services.start")}
                          onClick={() => void startService(service)}
                        />
                        {service.source === "workspace" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Trash2}
                            tip={t("common.delete")}
                            onClick={() => void removeCustomService(service.id)}
                          />
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="services-foot faint">{t("services.hint")}</div>
      </div>

      {sendMenu && (
        <Popover anchor={sendMenu.anchor} onClose={() => setSendMenu(null)}>
          <Menu onClose={() => setSendMenu(null)} items={sendMenuItems} />
        </Popover>
      )}
    </Popover>
  );
}
