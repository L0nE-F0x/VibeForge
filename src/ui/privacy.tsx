import { EyeOff } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { scrubSecrets } from "../shared/secret-scrub.js";
import { tildify } from "../shared/text.js";
import { call, useAppInfo, useSettings } from "./api.js";
import { tipProps } from "./components/Tooltip.js";
import { useT } from "./i18n/index.js";
import { shortcutKeys } from "./shortcuts.js";
import { useToast } from "./state.js";
import { useStepUp } from "./step-up.js";

// ------------------------------------------------------------------ pure masking helpers

const TAILSCALE_HOST = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
const HOME_DIR_SEGMENT = /(\/(?:home|Users)\/)([^/\s'"`:,;)}\]]+)/g;
// RFC1918 + Tailscale CGNAT (100.64.0.0/10), deliberately sparing 127.0.0.1 loopback.
const PRIVATE_IPV4 = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;

/** Mask a filesystem path for stream/recording safety without leaking usernames or project folders. */
export function maskPath(value: string, home = ""): string {
  if (!value) return "";
  const shown = home ? tildify(value, home) : value;
  const normalized = shown.replace(/\\/g, "/");
  if (normalized === "~" || normalized === "~/") return "~/••••";
  if (normalized.startsWith("~/")) {
    const parts = normalized.slice(2).split("/").filter(Boolean);
    return parts.length <= 1 ? "~/••••" : "~/••••/••••";
  }
  if (normalized.startsWith("/")) {
    const parts = normalized.slice(1).split("/").filter(Boolean);
    return parts.length <= 1 ? "/••••" : "/••••/••••";
  }
  return normalized.includes("/") ? "••••/••••" : "••••";
}

/** Mask a git branch name cleanly while Privacy / Streamer Mode is active. */
export function maskBranch(branch: string | null | undefined): string {
  if (!branch) return "";
  return "••••••";
}

/** Mask a Tailscale or network URL while preserving loopback addresses (`localhost` / `127.0.0.1`). */
export function maskAddress(address: string): string {
  if (!address) return "";
  try {
    const url = new URL(address);
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return address;
    }
    const port = url.port ? `:${url.port}` : "";
    if (host.endsWith(".ts.net")) return `${url.protocol}//••••••••.ts.net${port}`;
    return `${url.protocol}//••••••••${port}`;
  } catch {
    if (address.toLowerCase().includes(".ts.net")) return "••••••••.ts.net";
    return "••••••••";
  }
}

/** Mask a pairing token, Sync code, or machine ID. */
export function maskCode(value: string): string {
  if (!value) return "";
  if (value.startsWith("vf_")) return `vf_${"•".repeat(16)}`;
  return "••••-••••-••••";
}

/** Mask secret-like strings, Tailscale hostnames, private LAN IPs, and OS home usernames. */
export function maskSecrets(text: string): string {
  if (!text) return text;
  let out = scrubSecrets(text);
  out = out.replace(TAILSCALE_HOST, "••••••••.ts.net");
  out = out.replace(HOME_DIR_SEGMENT, "$1••••");
  out = out.replace(PRIVATE_IPV4, "•••.•••.•••.•••");
  return out;
}

/**
 * How to show a path on screen: under the home folder as `~/…`, or masked while Privacy / Streamer Mode is on.
 * Use it for every path that names a project, a copy or a folder an agent works in.
 */
export function useShownPath(): (value: string) => string {
  const { active } = usePrivacy();
  const home = useAppInfo().data?.home ?? "";
  return useCallback((value: string) => (active ? maskPath(value, home) : tildify(value, home)), [active, home]);
}

/** How to show a git branch on screen: as it is, or masked while Privacy / Streamer Mode is on. */
export function useShownBranch(): (branch: string | null | undefined) => string {
  const { active } = usePrivacy();
  return useCallback((branch: string | null | undefined) => (active ? maskBranch(branch) : (branch ?? "")), [active]);
}

/**
 * How to show text a CLI, Viby or a person wrote (an answer, a brief, a message, a command line):
 * as it is, or with secrets, home folders and private addresses masked while Privacy / Streamer Mode is on.
 */
export function useShownText(): (text: string) => string {
  const { active } = usePrivacy();
  return useCallback((text: string) => (active ? maskSecrets(text) : text), [active]);
}

// ------------------------------------------------------------------ context & provider

interface PrivacyContextValue {
  active: boolean;
  setActive: (next: boolean) => Promise<void>;
  toggle: () => Promise<void>;
}

const DEFAULT_PRIVACY: PrivacyContextValue = {
  active: false,
  setActive: async () => undefined,
  toggle: async () => undefined,
};

const PrivacyContext = createContext<PrivacyContextValue>(DEFAULT_PRIVACY);

/**
 * Provides Privacy / Streamer Mode state backed by `settings.security.privacyMode`
 * and mirrors `data-privacy="on" | "off"` on `<html>` for CSS styling.
 * Never reveals masked items on hover to prevent accidental leaks during screen sharing.
 */
export function PrivacyProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const { push, fail } = useToast();
  const { confirmStepUp } = useStepUp();
  const active = useSettings().data?.security.privacyMode ?? false;

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.privacy = active ? "on" : "off";
    return () => {
      document.documentElement.dataset.privacy = "off";
    };
  }, [active]);

  const setActive = useCallback(
    async (next: boolean) => {
      // Off shows what it masks: confirmed first where Step-Up Auth is on, as every loosening is.
      if (!next && !(await confirmStepUp("loosen-security"))) return;
      try {
        await call("settings.save", { security: { privacyMode: next } });
        if (next) push("info", t("privacy.enabledToast"), t("privacy.enabledBody"));
        else push("info", t("privacy.disabledToast"));
      } catch (error) {
        fail(error, t("settings.saveFailed"));
      }
    },
    [push, fail, t, confirmStepUp],
  );

  const toggle = useCallback(() => setActive(!active), [active, setActive]);

  const value = useMemo(() => ({ active, setActive, toggle }), [active, setActive, toggle]);
  return <PrivacyContext.Provider value={value}>{children}</PrivacyContext.Provider>;
}

export function usePrivacy(): PrivacyContextValue {
  return useContext(PrivacyContext);
}

/** Optional wrapper used in unit tests to render components directly under a fixed privacy flag. */
export function StaticPrivacyProvider({ active, children }: { active: boolean; children: ReactNode }) {
  const value = useMemo<PrivacyContextValue>(
    () => ({ active, setActive: async () => undefined, toggle: async () => undefined }),
    [active],
  );
  return <PrivacyContext.Provider value={value}>{children}</PrivacyContext.Provider>;
}

/** Crisp non-intrusive status pill shown in toolbars/headers while Privacy / Streamer Mode is active. */
export function PrivacyPill() {
  const t = useT();
  const { active, toggle } = usePrivacy();
  if (!active) return null;
  return (
    <button
      type="button"
      className="privacy-pill"
      onClick={() => void toggle()}
      {...tipProps(t("privacy.pillTip"), { kbd: shortcutKeys("app.privacy") })}
    >
      <span className="privacy-pill-dot" aria-hidden />
      <EyeOff size={12} strokeWidth={2.2} />
      <span>{t("privacy.pill")}</span>
    </button>
  );
}
