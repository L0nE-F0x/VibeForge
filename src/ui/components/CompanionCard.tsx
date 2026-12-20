import { Check, Copy, ExternalLink, Eye, EyeOff, Link2, Monitor, QrCode, RefreshCw, Smartphone } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { CompanionStatus, PhoneReach, PhoneScreenSetup, Settings } from "../../shared/api.js";
import { qrCode, qrPath } from "../../shared/qr.js";

type CompanionSettings = Settings["companion"];
import { call, useSettings } from "../api.js";
import { useT } from "../i18n/index.js";
import { maskAddress, maskCode, maskSecrets, usePrivacy } from "../privacy.js";
import { useAction, useConfirm, useToast } from "../state.js";
import { useStepUp } from "../step-up.js";
import { pollWhileShown } from "../visible-poll.js";
import { Button, cx, Notice, TimeAgo, Toggle } from "./ui.js";

const TAILSCALE_DOWNLOAD = "https://tailscale.com/download";
/** Signs this computer in to Tailscale, for one that has it installed but not connected. */
const TAILSCALE_UP = "sudo tailscale up";

/** True when a paired Companion device User-Agent label belongs to a VibeForge desktop client rather than a phone or browser. */
export function isDesktopCompanionDevice(name: string | null | undefined): boolean {
  return /^VibeForge(?:\s*\(|\s+desktop\b)/i.test((name ?? "").trim());
}

function formatDeviceName(name: string | null | undefined, privacyOn: boolean): string {
  const clean = (name ?? "").trim();
  if (!clean) return "—";
  if (!privacyOn) return clean;
  if (/^VibeForge\s*\([^)]+\)$/i.test(clean)) return "VibeForge (••••)";
  return maskSecrets(clean);
}

/** One numbered step. Its number turns into a tick once the step is done. */
function Step({ n, done, title, children }: { n: number; done: boolean; title: string; children?: ReactNode }) {
  return (
    <li className={cx("step", done && "done")}>
      <span className="step-n" aria-hidden="true">
        {done ? <Check size={12} strokeWidth={3} /> : n}
      </span>
      <div className="step-body">
        <span className="step-title">{title}</span>
        {children}
      </div>
    </li>
  );
}

/** A line to paste into a terminal, with Copy beside it. */
/** "4:12": minutes and seconds left. */
export function codeTimeLeft(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * How long the pairing code has left while Pairing codes expire is on (Settings → Security &
 * privacy), counted down each second: "Expires in 4:12", then "Expired".
 */
export function PairingCodeClock({ expiresAt, now: fixedNow }: { expiresAt: number; now?: number }) {
  const t = useT();
  const [now, setNow] = useState(() => fixedNow ?? Date.now());
  const left = expiresAt - (fixedNow ?? now);
  useEffect(() => {
    if (fixedNow !== undefined || left <= 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [fixedNow, left <= 0]);
  return left > 0 ? (
    <span className="step-text" data-code-clock="running">
      {t("companion.codeExpiresIn", { time: codeTimeLeft(left) })}
    </span>
  ) : (
    <span className="step-text" style={{ color: "var(--yellow)" }} data-code-clock="expired">
      {t("companion.codeExpired")}
    </span>
  );
}

function Command({ text, onCopy, label }: { text: string; onCopy: (text: string) => void; label: string }) {
  return (
    <div className="hstack">
      <pre className="about-env selectable grow">{text}</pre>
      <Button size="sm" icon={Copy} onClick={() => onCopy(text)}>
        {label}
      </Button>
    </div>
  );
}

/** The link as a QR code: dark on white whatever the theme, so a phone's camera reads it. */
function QrImage({ text, label }: { text: string; label: string }) {
  const modules = useMemo(() => qrCode(text), [text]);
  if (!modules) return null;
  const size = modules.length + 8;
  return (
    <svg className="phone-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={qrPath(modules)} fill="#000" />
    </svg>
  );
}

/**
 * Settings → Phone, as the steps that get the page onto a phone: turn it on, connect the two with
 * Tailscale, share the page, open it. Each step ticks itself off: the app asks this computer's
 * Tailscale where things stand, so only what is left to do is spelled out.
 */
export function CompanionCard({
  initialSettings,
  initialStatus = null,
  initialReach = null,
  initialScreen = null,
}: {
  initialSettings?: Settings;
  initialStatus?: CompanionStatus | null;
  initialReach?: PhoneReach | null;
  initialScreen?: PhoneScreenSetup | null;
} = {}) {
  const t = useT();
  const { push } = useToast();
  const confirm = useConfirm();
  const { active: privacyOn } = usePrivacy();
  const { confirmStepUp } = useStepUp();
  const queriedSettings = useSettings().data;
  const settings = initialSettings ?? queriedSettings;
  const [status, setStatus] = useState<CompanionStatus | null>(initialStatus);
  const [reach, setReach] = useState<PhoneReach | null>(initialReach);
  const [screen, setScreen] = useState<PhoneScreenSetup | null>(initialScreen);
  const [shown, setShown] = useState(false);
  const [qr, setQr] = useState(false);
  const [save] = useAction(async (companion: CompanionSettings) => call("settings.save", { companion }), t("companion.saveFailed"));
  // Pair another device: five more minutes for this code, nobody signed out. Shown at once, not at the next poll.
  const [renew, renewing] = useAction(async () => {
    const codeExpiresAt = await call("companion.renewCode");
    setStatus((now) => (now ? { ...now, codeExpiresAt } : now));
  }, t("companion.renewFailed"));

  useEffect(() => {
    if (privacyOn) setShown(false);
  }, [privacyOn]);

  useEffect(() => {
    if (!settings?.companion.enabled) {
      setStatus(null);
      setReach(null);
      setScreen(null);
      return;
    }
    let gone = false;
    const load = () =>
      void call("companion.status")
        .then((next) => {
          if (!gone) setStatus(next);
        })
        .catch(() => undefined);
    // Slower than the page's own state: it runs `tailscale` and checks `wayvnc`, changing only when a step is done.
    const look = () => {
      void call("companion.reach")
        .then((next) => {
          if (!gone) setReach(next);
        })
        .catch(() => undefined);
      void call("companion.screenStatus")
        .then((next) => {
          if (!gone) setScreen(next);
        })
        .catch(() => undefined);
    };
    // Neither runs while the window is hidden: nobody is looking at the steps then.
    const stopLoad = pollWhileShown(load, 2000);
    const stopLook = pollWhileShown(look, 4000);
    return () => {
      gone = true;
      stopLoad();
      stopLook();
    };
  }, [settings?.companion.enabled, settings?.companion.port, settings?.companion.token]);

  if (!settings) return null;
  const current = settings.companion;
  const local = status?.url || `http://127.0.0.1:${current.port}`;
  const patch = (next: Partial<CompanionSettings>) => {
    void (async () => {
      // Turning the page on, or handing paired phones the whole screen, is confirmed first where Step-Up Auth is on.
      if ((next.enabled === true && !current.enabled) || (next.screen === true && !current.screen)) {
        const ok = await confirmStepUp("enable-companion");
        if (!ok) return;
      }
      await save({ ...current, ...next });
    })();
  };
  const copy = (text: string) => void call("app.copyText", text).then(() => push("success", t("companion.copied")));
  const on = current.enabled;
  // Strict Offline keeps the page from listening at all; its switch keeps its place for afterwards.
  const offline = settings.security.strictOffline;
  const connected = on && reach?.tailscale === "on";
  const address = on ? (reach?.url ?? null) : null;
  // The address with the pairing code after its `#`: a phone that opens it is paired. A browser never sends that part anywhere.
  const link = address && current.token ? `${address}/#pair=${current.token}` : null;
  // Step 4 is done once a phone has opened the page and paired: it shows up under Paired phones.
  const paired = Boolean(address) && (current.devices ?? []).length > 0;

  return (
    <div className="card vstack" style={{ gap: 12 }}>
      <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        {t("companion.lead")}
      </p>
      {settings.security.companionReadOnly && <Notice>{t("companion.readOnlyBanner")}</Notice>}
      {offline && <Notice tone="warn">{t("companion.offlineBanner")}</Notice>}
      <ol className="steps">
        <Step n={1} done={on && !offline && !status?.error} title={t("companion.step1")}>
          <div className="hstack">
            <span className="grow">
              <Toggle checked={on} onChange={(enabled) => patch({ enabled })} label={on ? t("companion.onHint") : t("companion.offHint")} />
            </span>
            {on && !offline ? (
              <Button size="sm" icon={ExternalLink} onClick={() => void call("app.openExternal", local)}>
                {t("companion.open")}
              </Button>
            ) : null}
          </div>
          {on && status?.error ? <Notice tone="bad">{t("companion.down", { error: status.error })}</Notice> : null}
        </Step>
        {on ? (
          <>
            <Step n={2} done={connected} title={t("companion.step2")}>
              {!reach ? null : reach.tailscale === "missing" ? (
                <div className="hstack">
                  <span className="step-text grow">{t("companion.tsMissing")}</span>
                  <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => void call("app.openExternal", TAILSCALE_DOWNLOAD)}>
                    {t("companion.tsGet")}
                  </Button>
                </div>
              ) : reach.tailscale === "off" ? (
                <>
                  <span className="step-text">{t("companion.tsOff")}</span>
                  <Command text={TAILSCALE_UP} onCopy={copy} label={t("companion.copy")} />
                </>
              ) : (
                <span className="step-text">{t("companion.tsOn")}</span>
              )}
            </Step>
            <Step n={3} done={Boolean(address)} title={t("companion.step3")}>
              {address ? (
                <span className="step-text">{t("companion.shareDone")}</span>
              ) : connected ? (
                <>
                  <span className="step-text">{t("companion.shareTodo")}</span>
                  <Command text={reach?.command ?? ""} onCopy={copy} label={t("companion.copy")} />
                </>
              ) : reach ? (
                <span className="step-text">{t("companion.afterStep", { step: "2" })}</span>
              ) : null}
              {reach?.funnel ? <Notice tone="warn">{t("companion.funnel")}</Notice> : null}
              {status?.unsigned ? <Notice tone="warn">{t("companion.unsigned")}</Notice> : null}
            </Step>
            <Step n={4} done={paired} title={t("companion.step4")}>
              {address ? (
                <>
                  <span className="step-text">{t("companion.openHint")}</span>
                  <div className="hstack wrap" style={{ gap: 6 }}>
                    <code className={`mono grow phone-address${privacyOn ? " privacy-masked" : " selectable"}`}>
                      {privacyOn ? maskAddress(address) : address}
                    </code>
                    {link ? (
                      <Button size="sm" variant="primary" icon={Link2} onClick={() => copy(link)}>
                        {t("companion.copyLink")}
                      </Button>
                    ) : null}
                    {link ? (
                      <Button size="sm" icon={QrCode} pressed={qr} onClick={() => setQr(!qr)}>
                        {qr ? t("companion.qrHide") : t("companion.qrShow")}
                      </Button>
                    ) : null}
                    <Button size="sm" icon={Copy} onClick={() => copy(address)}>
                      {t("companion.copy")}
                    </Button>
                  </div>
                  {qr && link ? (
                    <div className="hstack phone-qr-row">
                      {privacyOn ? (
                        <div className="privacy-qr-shield" role="status" aria-label={t("privacy.hiddenQr")}>
                          <EyeOff size={22} className="accent-text" />
                          <span>{t("privacy.hiddenQr")}</span>
                        </div>
                      ) : (
                        <QrImage text={link} label={t("companion.qrShow")} />
                      )}
                      <span className="step-text grow">{t("companion.qrHint")}</span>
                    </div>
                  ) : null}
                </>
              ) : reach ? (
                <span className="step-text">{t("companion.afterStep", { step: "3" })}</span>
              ) : null}
              {current.token ? (
                <div className="vstack" style={{ gap: 4 }}>
                  <span className="field-label">{t("companion.code")}</span>
                  <div className="hstack">
                    <code className={!privacyOn && shown ? "mono grow selectable" : `mono grow faint${privacyOn ? " privacy-masked" : ""}`}>
                      {!privacyOn && shown ? current.token : maskCode(current.token)}
                    </code>
                    <Button
                      size="sm"
                      icon={!privacyOn && shown ? EyeOff : Eye}
                      disabled={privacyOn}
                      tip={privacyOn ? t("privacy.hiddenCode") : shown ? t("companion.hide") : t("companion.show")}
                      pressed={!privacyOn && shown}
                      onClick={() => setShown(!shown)}
                    />
                    <Button size="sm" icon={Copy} onClick={() => copy(current.token)}>
                      {t("companion.copy")}
                    </Button>
                    <Button
                      size="sm"
                      icon={RefreshCw}
                      onClick={() =>
                        // A new code signs every paired phone out at once, and that can't be undone.
                        void confirm({ title: t("companion.newCodeTitle"), body: t("companion.newCodeBody"), confirm: t("companion.newCode"), danger: true }).then((ok) => ok && patch({ token: "" }))
                      }
                    >
                      {t("companion.newCode")}
                    </Button>
                  </div>
                  {typeof status?.codeExpiresAt === "number" ? (
                    <div className="hstack" style={{ gap: 8 }}>
                      <PairingCodeClock key={status.codeExpiresAt} expiresAt={status.codeExpiresAt} />
                      <Button size="sm" icon={Smartphone} disabled={renewing} tip={t("companion.renewCodeTip")} onClick={() => void renew()}>
                        {t("companion.renewCode")}
                      </Button>
                    </div>
                  ) : null}
                  <span className="step-text">{t("companion.codeHint")}</span>
                </div>
              ) : null}
              {current.token ? (
                <div className="vstack" style={{ gap: 4 }}>
                  <span className="field-label">{t("companion.devices")}</span>
                  {(current.devices ?? []).length ? (
                    (current.devices ?? []).map((device) => {
                      const desktop = isDesktopCompanionDevice(device.name);
                      const DeviceIcon = desktop ? Monitor : Smartphone;
                      return (
                        <div key={device.id} className="hstack" data-device-kind={desktop ? "desktop" : "phone"}>
                          <DeviceIcon size={14} className="faint" aria-hidden />
                          <span className="grow">
                            <span className={privacyOn ? "privacy-masked" : undefined}>{formatDeviceName(device.name, privacyOn)}</span>{" "}
                            <span className="faint">
                              · {t("companion.deviceAdded")} {device.addedAt ? <TimeAgo iso={device.addedAt} /> : null}
                            </span>
                          </span>
                          <Button size="sm" tip={t("companion.deviceRemoveTip")} onClick={() => patch({ devices: (current.devices ?? []).filter((item) => item.id !== device.id) })}>
                            {t("companion.deviceRemove")}
                          </Button>
                        </div>
                      );
                    })
                  ) : (
                    <span className="step-text">{t("companion.devicesNone")}</span>
                  )}
                </div>
              ) : null}
            </Step>
            <Step n={5} done={Boolean(screen?.available) && current.screen} title={t("companion.step5")}>
              {/* Its own switch, off until asked for: a paired phone gets the whole desktop with it. Shown while on even if wayvnc has gone, so it can be turned off. */}
              {screen?.available || current.screen ? (
                <>
                  <Toggle checked={current.screen} onChange={(on) => patch({ screen: on })} label={t("companion.screenSwitch")} />
                  <span className="step-text">{t("companion.screenGrants")}</span>
                </>
              ) : null}
              {!screen ? null : screen.available ? (
                <>
                  <span className="step-text">{t("companion.screenReady", { compositor: screen.compositor || "Wayland" })}</span>
                  {current.screen ? <span className="step-text">{t("companion.screenHow")}</span> : null}
                </>
              ) : screen.reason === "no-wayvnc" ? (
                <>
                  <span className="step-text">{t("companion.screenMissing")}</span>
                  <Command text={screen.installHint || "sudo pacman -S wayvnc"} onCopy={copy} label={t("companion.copy")} />
                  <span className="step-text">{t("companion.screenZeroConfig")}</span>
                </>
              ) : screen.reason === "unsupported-compositor" ? (
                <span className="step-text">{t("companion.screenUnsupported", { compositor: screen.compositor || "Wayland" })}</span>
              ) : (
                <span className="step-text">{t("companion.screenNoWayland")}</span>
              )}
            </Step>
          </>
        ) : null}
      </ol>
      {on ? (
        <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
          {t("companion.more")}
        </p>
      ) : null}
    </div>
  );
}
